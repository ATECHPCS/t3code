import type {
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import type {
  CarPlayListenOutcome,
  CarPlayNativeModule,
  CarPlayPromptButton,
} from "../../native/carPlay";
import {
  CARPLAY_SPOKEN_TEXT_LIMIT,
  canDecideByVoice,
  carPlayHomeSummary,
  carPlayThreadDot,
  carPlayThreadDetail,
  isWaiting,
  parseSpokenYesNo,
  speakableText,
  spokenApproval,
  spokenApprovalConfirmation,
  spokenQuestion,
  spokenUserInputAnswers,
  type CarPlayHistoryEntry,
  type CarPlayProject,
  type CarPlayThread,
} from "./carPlayThreads";

const button = (id: string, title: string, systemImage: string): CarPlayPromptButton => ({
  id,
  title,
  systemImage,
});

/** Read when shown, so a language switch reaches the next screen. */
const BUTTON = {
  get threads() {
    return button("threads", m(msg("Threads")), "list.bullet");
  },
  get next() {
    return button("next", m(msg({ context: "go to the next thread" })`Next`), "forward.fill");
  },
  get approve() {
    return button("approve", m(msg({ context: "verb, approves a request" })`Approve`), "checkmark");
  },
  get deny() {
    return button("deny", m(msg({ context: "verb, denies a request" })`Deny`), "xmark");
  },
  get confirm() {
    return button(
      "confirm",
      m(msg({ context: "verb, confirms an approval" })`Confirm`),
      "checkmark.seal",
    );
  },
  get reply() {
    return button("reply", m(msg({ context: "verb, replies to a thread" })`Reply`), "mic.fill");
  },
  get history() {
    return button("history", m(msg("History")), "clock.arrow.circlepath");
  },
  get full() {
    return button("full", m(msg({ context: "reads the whole message" })`Full`), "text.alignleft");
  },
  get quick() {
    return button("quick", m(msg("Quick reply")), "text.bubble");
  },
  get send() {
    return button("send", m(msg({ context: "verb, sends the message" })`Send`), "paperplane.fill");
  },
  get cancel() {
    return button("cancel", m(msg("Cancel")), "xmark");
  },
};

export const NEW_THREAD_KEY = "new-thread";

const ANSWER_LISTEN = { endSilenceMs: 1200, startTimeoutMs: 7000, maxDurationMs: 10_000 };
const DICTATION_LISTEN = { endSilenceMs: 2000, startTimeoutMs: 8000, maxDurationMs: 90_000 };
/** A thread screen nobody answers goes back home; the voice root has no back button. */
const THREAD_IDLE_MS = 60_000;
/** Replies shorter than this are read as written. */
const SUMMARY_MIN_CHARS = 280;
/** The on-device model usually answers in 1-2 s; past this the reply is read as written. */
const SUMMARY_TIMEOUT_MS = 6000;
/** Full reads more than the default read-out, still bounded for the car. */
const FULL_TEXT_LIMIT = 2500;

/** An approval is answered on the thread that asked, which may be a child of the listed one. */
export interface CarPlayApproval {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly approval: ThreadPendingApproval;
}

export interface CarPlayThreadDetail {
  readonly approval: CarPlayApproval | null;
  readonly userInput: ThreadPendingUserInput | null;
  readonly latestMessage: string | null;
  /** Newest first. */
  readonly history: ReadonlyArray<CarPlayHistoryEntry>;
}

type CarPlayNative = Pick<
  CarPlayNativeModule,
  | "showPrompt"
  | "speak"
  | "stopSpeaking"
  | "listen"
  | "stopListening"
  | "choose"
  | "endConversation"
  | "summarize"
>;

export interface CarPlaySessionDependencies {
  readonly native: CarPlayNative;
  /** Waiting threads first, then recent ones. */
  readonly threads: () => ReadonlyArray<CarPlayThread>;
  /** Calls back when the threads may have changed; returns an unsubscribe. */
  readonly watchThreads: (changed: () => void) => () => void;
  readonly recentProjects: () => ReadonlyArray<CarPlayProject>;
  readonly quickReplies: () => ReadonlyArray<string>;
  /** Rejects when the thread can't be loaded in time. */
  readonly loadThread: (thread: CarPlayThread) => Promise<CarPlayThreadDetail>;
  readonly respondToApproval: (
    approval: CarPlayApproval,
    decision: "accept" | "decline",
  ) => Promise<void>;
  readonly answerUserInput: (
    thread: CarPlayThread,
    request: ThreadPendingUserInput,
    answers: Record<string, PendingUserInputAnswer>,
  ) => Promise<void>;
  readonly sendMessage: (thread: CarPlayThread, text: string) => Promise<void>;
  /** "queued" means it waits for its environment to reconnect. */
  readonly startThread: (project: CarPlayProject, text: string) => Promise<"started" | "queued">;
}

/** Thrown once a flow is cancelled; flows recognize it by their signal. */
const cancelled = () => new Error("The CarPlay flow was cancelled.");

const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : m(msg("Something went wrong."));

/**
 * One CarPlay connection, voice first. Home shows and speaks how many threads
 * need the driver, are working and are done, and offers Threads and Next (the
 * newest waiting thread). A thread reads its request or latest reply aloud and
 * takes the answer from the screen's buttons or by voice.
 */
export class CarPlaySession {
  private abort: AbortController | null = null;
  private listeningFinishIds: ReadonlySet<string> | null = null;
  private buttonWaiter: ((buttonId: string | null) => void) | null = null;
  private pendingButton: string | null = null;
  private speaking = false;
  private shown: { title: string; buttons: ReadonlyArray<CarPlayPromptButton> } = {
    title: "",
    buttons: [],
  };

  constructor(private readonly deps: CarPlaySessionDependencies) {}

  /** Runs until stop(); the screen launches into voice, as the category asks. */
  async start(): Promise<void> {
    if (this.abort) return;
    const abort = new AbortController();
    this.abort = abort;
    try {
      await this.loop(abort.signal);
    } finally {
      if (this.abort === abort) this.abort = null;
      await this.release();
    }
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.buttonWaiter?.(null);
    if (this.listeningFinishIds !== null) void this.deps.native.stopListening("", false);
    if (this.speaking) void this.deps.native.stopSpeaking();
  }

  handleButton(buttonId: string): void {
    if (this.listeningFinishIds !== null) {
      void this.deps.native.stopListening(buttonId, this.listeningFinishIds.has(buttonId));
    } else if (this.buttonWaiter) {
      this.buttonWaiter(buttonId);
    } else if (this.speaking) {
      // Tapped while something is read: skip the rest and answer with the tap.
      this.pendingButton = buttonId;
      void this.deps.native.stopSpeaking();
    }
  }

  private async loop(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.home(signal);
      } catch (error) {
        if (signal.aborted) return;
        await this.deps.native.speak(message(error)).catch(() => {});
      }
    }
  }

  private async home(signal: AbortSignal) {
    const showHome = () => {
      const threads = this.deps.threads();
      const summary = carPlayHomeSummary(threads);
      this.prompt(
        summary.title,
        threads.some(isWaiting) ? [BUTTON.threads, BUTTON.next] : [BUTTON.threads],
      );
      return summary.spoken;
    };
    await this.say(showHome(), signal);
    await this.release();
    // While home waits for a tap, its summary follows the threads without speaking.
    const unwatch = this.deps.watchThreads(() => {
      if (this.buttonWaiter) showHome();
    });
    let tapped: string | null;
    try {
      tapped = this.takePendingButton() ?? (await this.waitForButton(signal));
    } finally {
      unwatch();
    }
    const threads = this.deps.threads();
    if (tapped === BUTTON.next.id) {
      const next = threads.find(isWaiting);
      if (next) await this.openThread(next, signal);
      return;
    }
    if (tapped !== BUTTON.threads.id) return;
    const key = await this.deps.native.choose(m(msg("Threads")), [
      { key: NEW_THREAD_KEY, title: m(msg("New thread")), detail: null, dot: null },
      ...threads.map((thread) => ({
        key: thread.key,
        title: thread.title,
        detail: carPlayThreadDetail(thread),
        dot: carPlayThreadDot(thread),
      })),
    ]);
    if (signal.aborted) throw cancelled();
    if (key === NEW_THREAD_KEY) return this.newThread(signal);
    const thread = threads.find((candidate) => candidate.key === key);
    if (thread) await this.openThread(thread, signal);
  }

  private async openThread(thread: CarPlayThread, signal: AbortSignal) {
    this.prompt(thread.title, []);
    let detail: CarPlayThreadDetail;
    try {
      detail = await this.deps.loadThread(thread);
    } catch (error) {
      await this.say(
        `${m(msg`Couldn't load ${{ title: thread.title }}.`)} ${message(error)}`,
        signal,
      );
      return;
    }
    if (detail.approval) return this.decideApproval(thread, detail.approval, signal);
    if (detail.userInput && detail.userInput.responseMode !== "message") {
      return this.answerQuestion(thread, detail.userInput, signal);
    }
    return this.readAndReply(thread, detail, signal);
  }

  /** Deny takes one answer; approve reads back what will run and needs a second one. */
  private async decideApproval(
    thread: CarPlayThread,
    approval: CarPlayApproval,
    signal: AbortSignal,
  ) {
    const ask = spokenApproval(approval.approval);
    if (!canDecideByVoice(approval.approval)) {
      await this.say(
        `${thread.title}. ${ask} ${m(msg("This request can't be answered from CarPlay."))}`,
        signal,
      );
      return;
    }
    this.prompt(thread.title, [BUTTON.approve, BUTTON.deny]);
    await this.say(`${thread.title}. ${ask} ${m(msg("Approve or deny?"))}`, signal);
    const first = this.decision(
      await this.listenFor(ANSWER_LISTEN, [], signal),
      BUTTON.approve.id,
      BUTTON.deny.id,
    );
    if (first === null) {
      await this.say(m(msg("No answer. The approval is still waiting.")), signal);
      return;
    }
    if (first === "no") {
      await this.act(
        () => this.deps.respondToApproval(approval, "decline"),
        m(msg("Denied.")),
        signal,
      );
      return;
    }
    this.prompt(thread.title, [BUTTON.confirm, BUTTON.cancel]);
    await this.say(spokenApprovalConfirmation(approval.approval), signal);
    const second = this.decision(
      await this.listenFor(ANSWER_LISTEN, [], signal),
      BUTTON.confirm.id,
      BUTTON.cancel.id,
    );
    if (second !== "yes") {
      await this.say(m(msg("Not approved. The approval is still waiting.")), signal);
      return;
    }
    await this.act(
      () => this.deps.respondToApproval(approval, "accept"),
      m(msg("Approved.")),
      signal,
    );
  }

  private decision(outcome: CarPlayListenOutcome, yesId: string, noId: string) {
    if (outcome.type === "button") {
      return outcome.buttonId === yesId ? "yes" : outcome.buttonId === noId ? "no" : null;
    }
    return outcome.type === "speech" ? parseSpokenYesNo(outcome.transcript) : null;
  }

  private async answerQuestion(
    thread: CarPlayThread,
    request: ThreadPendingUserInput,
    signal: AbortSignal,
  ) {
    const question = spokenQuestion(request.questions);
    if (request.questions.length !== 1 || request.responseCapability !== "live") {
      await this.say(
        `${thread.title}. ${question} ${m(msg("This request can't be answered from CarPlay."))}`,
        signal,
      );
      return;
    }
    this.prompt(thread.title, [BUTTON.reply, BUTTON.quick]);
    await this.say(m(msg`${{ title: thread.title }} asks: ${{ question }}`), signal);
    const options = request.questions[0]!.options.map((option) => option.label);
    const answer = await this.takeReply(thread.title, options, signal);
    if (answer === null) return;
    const answers = spokenUserInputAnswers(request.questions, answer.text);
    if (answers === null) {
      await this.say(m(msg("That doesn't answer the question.")), signal);
      return;
    }
    if (
      answer.dictated &&
      !(await this.confirm(
        m(msg`Answer: ${{ answer: answer.text }}. Send it?`),
        thread.title,
        signal,
      ))
    ) {
      return;
    }
    await this.act(
      () => this.deps.answerUserInput(thread, request, answers),
      m(msg("Answered.")),
      signal,
    );
  }

  private async readAndReply(
    thread: CarPlayThread,
    detail: CarPlayThreadDetail,
    signal: AbortSignal,
  ) {
    const full = detail.latestMessage ? speakableText(detail.latestMessage, FULL_TEXT_LIMIT) : null;
    this.prompt(thread.title, []);
    const summary =
      full !== null && full.length >= SUMMARY_MIN_CHARS
        ? await this.summarize(detail.latestMessage!)
        : null;
    if (signal.aborted) throw cancelled();
    const buttons = [BUTTON.reply, BUTTON.quick];
    if (summary !== null) buttons.push(BUTTON.full);
    if (detail.history.length > 0) buttons.push(BUTTON.history);
    this.prompt(thread.title, buttons);
    const body =
      summary ??
      (detail.latestMessage
        ? speakableText(detail.latestMessage, CARPLAY_SPOKEN_TEXT_LIMIT)
        : m(msg("No agent reply yet.")));
    const question = detail.userInput ? ` ${spokenQuestion(detail.userInput.questions)}` : "";
    await this.say(`${thread.title}. ${body}${question}`, signal);
    const reply = await this.takeReply(thread.title, [], signal, {
      [BUTTON.history.id]: () => this.readHistory(detail.history, signal),
      [BUTTON.full.id]: () => this.say(full ?? "", signal),
    });
    if (reply === null) return;
    if (
      reply.dictated &&
      !(await this.confirm(
        m(msg`You said: ${{ reply: reply.text }}. Send it?`),
        thread.title,
        signal,
      ))
    ) {
      return;
    }
    await this.act(() => this.deps.sendMessage(thread, reply.text), m(msg("Sent.")), signal);
  }

  /** Null when the on-device model is missing, fails or is slow. */
  private async summarize(text: string): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SUMMARY_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.deps.native.summarize(text).catch(() => null), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits for Reply (dictation) or Quick reply (a list); null when the driver backs out. */
  private async takeReply(
    title: string,
    options: ReadonlyArray<string>,
    signal: AbortSignal,
    /** Buttons that read something, then wait for the next tap. */
    extras: Readonly<Record<string, () => Promise<void>>> = {},
  ): Promise<{ readonly text: string; readonly dictated: boolean } | null> {
    const buttons = this.shown.buttons;
    await this.release();
    let tapped = this.takePendingButton() ?? (await this.waitForButton(signal, THREAD_IDLE_MS));
    for (;;) {
      const extra = tapped === null ? undefined : extras[tapped];
      if (!extra) break;
      await extra();
      this.prompt(title, buttons);
      await this.release();
      tapped = this.takePendingButton() ?? (await this.waitForButton(signal, THREAD_IDLE_MS));
    }
    if (tapped === BUTTON.quick.id) {
      const choices = [...options, ...this.deps.quickReplies()];
      const key = await this.deps.native.choose(
        m(msg("Quick reply")),
        choices.map((text, index) => ({
          key: String(index),
          title: text,
          detail: null,
          dot: null,
        })),
      );
      if (signal.aborted) throw cancelled();
      const text = key === null ? undefined : choices[Number(key)];
      return text === undefined ? null : { text, dictated: false };
    }
    if (tapped !== BUTTON.reply.id) return null;
    this.prompt(m(msg("Listening…")), [BUTTON.send, BUTTON.cancel]);
    const heard = await this.listenFor(DICTATION_LISTEN, [BUTTON.send.id], signal);
    this.prompt(title, []);
    return heard.type === "speech" ? { text: heard.transcript, dictated: true } : null;
  }

  /** Lists the recent messages; a tapped one is read aloud. */
  private async readHistory(history: ReadonlyArray<CarPlayHistoryEntry>, signal: AbortSignal) {
    const you = m(msg({ context: "the driver, as the sender of a message" })`You`);
    const agent = m(msg({ context: "the coding agent, as the sender of a message" })`Agent`);
    const key = await this.deps.native.choose(
      m(msg("History")),
      history.map((entry, index) => ({
        key: String(index),
        title: entry.role === "user" ? you : agent,
        detail: speakableText(entry.text, 120),
        dot: null,
      })),
    );
    if (signal.aborted) throw cancelled();
    const entry = key === null ? undefined : history[Number(key)];
    if (entry) {
      await this.say(
        `${entry.role === "user" ? you : agent}: ${speakableText(entry.text, CARPLAY_SPOKEN_TEXT_LIMIT)}`,
        signal,
      );
    }
  }

  private async newThread(signal: AbortSignal) {
    const projects = this.deps.recentProjects();
    if (projects.length === 0) {
      this.prompt(m(msg("New thread")), []);
      await this.say(m(msg("No projects are connected.")), signal);
      return;
    }
    const key = await this.deps.native.choose(
      m(msg("New thread")),
      projects.map((project) => ({
        key: project.key,
        title: project.title,
        detail: null,
        dot: null,
      })),
    );
    if (signal.aborted) throw cancelled();
    const project = projects.find((candidate) => candidate.key === key);
    if (!project) return;
    this.prompt(project.title, [BUTTON.send, BUTTON.cancel]);
    await this.say(m(msg`What should the agent do in ${{ project: project.title }}?`), signal);
    const heard = await this.listenFor(DICTATION_LISTEN, [BUTTON.send.id], signal);
    if (heard.type !== "speech") return;
    const question = m(
      msg`Start a thread in ${{ project: project.title }}: ${{ task: heard.transcript }}. Send it?`,
    );
    if (!(await this.confirm(question, project.title, signal))) return;
    let outcome: "started" | "queued";
    try {
      outcome = await this.deps.startThread(project, heard.transcript);
    } catch (error) {
      await this.say(message(error), signal);
      return;
    }
    await this.say(
      outcome === "started"
        ? m(msg("Started."))
        : m(msg`Queued. It starts when ${{ project: project.title }} reconnects.`),
      signal,
    );
  }

  private async confirm(question: string, title: string, signal: AbortSignal) {
    this.prompt(title, [BUTTON.send, BUTTON.cancel]);
    await this.say(question, signal);
    const confirmed =
      this.decision(
        await this.listenFor(ANSWER_LISTEN, [], signal),
        BUTTON.send.id,
        BUTTON.cancel.id,
      ) === "yes";
    if (!confirmed) await this.say(m(msg("Cancelled.")), signal);
    return confirmed;
  }

  private async act(run: () => Promise<void>, done: string, signal: AbortSignal) {
    try {
      await run();
    } catch (error) {
      await this.say(message(error), signal);
      return;
    }
    await this.say(done, signal);
  }

  private prompt(title: string, buttons: ReadonlyArray<CarPlayPromptButton>, listening = false) {
    this.shown = { title, buttons };
    void this.deps.native.showPrompt({ title, listening, buttons });
  }

  private async say(text: string, signal: AbortSignal) {
    if (signal.aborted) throw cancelled();
    if (this.pendingButton !== null) return;
    this.speaking = true;
    try {
      await this.deps.native.speak(text);
    } finally {
      this.speaking = false;
    }
    if (signal.aborted) throw cancelled();
  }

  private async listenFor(
    timing: typeof ANSWER_LISTEN,
    finishButtonIds: ReadonlyArray<string>,
    signal: AbortSignal,
  ): Promise<CarPlayListenOutcome> {
    const tapped = this.takePendingButton();
    if (tapped !== null) return { type: "button", buttonId: tapped };
    if (signal.aborted) throw cancelled();
    this.listeningFinishIds = new Set(finishButtonIds);
    this.prompt(this.shown.title, this.shown.buttons, true);
    let outcome: CarPlayListenOutcome;
    try {
      outcome = await this.deps.native.listen({ ...timing, hints: [] });
    } finally {
      this.listeningFinishIds = null;
      if (!signal.aborted) this.prompt(this.shown.title, this.shown.buttons);
    }
    if (signal.aborted) throw cancelled();
    return outcome;
  }

  private takePendingButton() {
    const tapped = this.pendingButton;
    this.pendingButton = null;
    return tapped;
  }

  /** A screen waiting for a tap holds no audio session, as CarPlay asks of voice apps. */
  private release() {
    return this.deps.native.endConversation().catch(() => {});
  }

  /** Resolves null when `timeoutMs` passes without a tap. */
  private waitForButton(signal: AbortSignal, timeoutMs?: number) {
    return new Promise<string | null>((resolve, reject) => {
      const timeout =
        timeoutMs === undefined ? undefined : setTimeout(() => this.buttonWaiter?.(""), timeoutMs);
      this.buttonWaiter = (buttonId) => {
        this.buttonWaiter = null;
        clearTimeout(timeout);
        if (buttonId === null || signal.aborted) reject(cancelled());
        else resolve(buttonId || null);
      };
    });
  }
}
