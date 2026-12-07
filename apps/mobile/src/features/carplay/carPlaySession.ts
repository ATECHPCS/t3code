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
  canDecideFromCar,
  carPlayThreadDetail,
  parseSpokenYesNo,
  speakableText,
  spokenApproval,
  spokenQuestion,
  spokenThreadSummary,
  spokenUserInputAnswers,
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
  get reply() {
    return button("reply", m(msg({ context: "verb, replies to a thread" })`Reply`), "mic.fill");
  },
  get back() {
    return button("back", m(msg({ context: "go back" })`Back`), "chevron.backward");
  },
  get send() {
    return button("send", m(msg({ context: "verb, sends the message" })`Send`), "paperplane.fill");
  },
  get cancel() {
    return button("cancel", m(msg("Cancel")), "xmark");
  },
};

const ANSWER_LISTEN = { endSilenceMs: 1200, startTimeoutMs: 7000, maxDurationMs: 10_000 };
const DICTATION_LISTEN = { endSilenceMs: 2000, startTimeoutMs: 8000, maxDurationMs: 90_000 };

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
>;

export interface CarPlaySessionDependencies {
  readonly native: CarPlayNative;
  readonly threads: () => ReadonlyArray<CarPlayThread>;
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
}

/** Thrown once the screen goes away; the loop recognizes it by its signal. */
const aborted = () => new Error("The CarPlay screen went away.");

const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : m(msg("Something went wrong."));

/**
 * One CarPlay connection. The home screen reads a summary and offers the
 * thread list; a thread reads its approval, question or latest agent message
 * and takes the answer by voice or by the screen's buttons.
 */
export class CarPlaySession {
  private abort: AbortController | null = null;
  private listeningFinishIds: ReadonlySet<string> | null = null;
  private buttonWaiter: ((buttonId: string) => void) | null = null;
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
    }
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.buttonWaiter?.("");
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
    try {
      while (!signal.aborted) {
        const threads = this.deps.threads();
        const summary = spokenThreadSummary(threads);
        const buttons = threads.length > 0 ? [BUTTON.threads, BUTTON.next] : [BUTTON.threads];
        this.prompt(summary, buttons);
        await this.say(summary, signal);
        await this.release();
        const tapped = this.takePendingButton() ?? (await this.waitForButton(signal));
        const current = this.deps.threads();
        const thread =
          tapped === BUTTON.next.id ? (current[0] ?? null) : await this.chooseThread(current);
        if (thread) await this.openThread(thread, signal);
      }
    } catch (error) {
      if (!signal.aborted) {
        this.prompt(m(msg("CarPlay isn't available")), []);
        await this.deps.native.speak(message(error)).catch(() => {});
      }
    } finally {
      await this.release();
    }
  }

  private async chooseThread(threads: ReadonlyArray<CarPlayThread>) {
    if (threads.length === 0) return null;
    const key = await this.deps.native.choose(
      m(msg("Threads")),
      threads.map((thread) => ({
        key: thread.key,
        title: thread.title,
        detail: carPlayThreadDetail(thread),
      })),
    );
    return threads.find((thread) => thread.key === key) ?? null;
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

  private async decideApproval(
    thread: CarPlayThread,
    approval: CarPlayApproval,
    signal: AbortSignal,
  ) {
    const ask = spokenApproval(approval.approval);
    if (!canDecideFromCar(approval.approval)) {
      await this.say(`${thread.title}. ${ask} ${m(msg("Answer it on your phone."))}`, signal);
      return;
    }
    this.prompt(thread.title, [BUTTON.approve, BUTTON.deny]);
    await this.say(`${thread.title}. ${ask} ${m(msg("Approve or deny?"))}`, signal);
    const answer = await this.listenFor(ANSWER_LISTEN, [], signal);
    const decision =
      answer.type === "button"
        ? answer.buttonId === BUTTON.approve.id
          ? "yes"
          : answer.buttonId === BUTTON.deny.id
            ? "no"
            : null
        : answer.type === "speech"
          ? parseSpokenYesNo(answer.transcript)
          : null;
    if (decision === null) {
      await this.say(m(msg("No answer. The approval is still waiting.")), signal);
      return;
    }
    await this.act(
      () => this.deps.respondToApproval(approval, decision === "yes" ? "accept" : "decline"),
      m(decision === "yes" ? msg("Approved.") : msg("Denied.")),
      signal,
    );
  }

  private async answerQuestion(
    thread: CarPlayThread,
    request: ThreadPendingUserInput,
    signal: AbortSignal,
  ) {
    const question = spokenQuestion(request.questions);
    if (request.questions.length !== 1 || request.responseCapability !== "live") {
      await this.say(`${thread.title}. ${question} ${m(msg("Answer it on your phone."))}`, signal);
      return;
    }
    this.prompt(thread.title, [BUTTON.back]);
    await this.say(m(msg`${{ title: thread.title }} asks: ${{ question }}`), signal);
    const heard = await this.listenFor(DICTATION_LISTEN, [], signal);
    if (heard.type !== "speech") return;
    const answers = spokenUserInputAnswers(request.questions, heard.transcript);
    if (answers === null) {
      await this.say(m(msg("That doesn't answer it. Answer it on your phone.")), signal);
      return;
    }
    if (
      !(await this.confirm(
        m(msg`Answer: ${{ answer: heard.transcript }}. Send it?`),
        thread.title,
        signal,
      ))
    )
      return;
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
    this.prompt(thread.title, [BUTTON.reply, BUTTON.back]);
    const body = detail.latestMessage
      ? speakableText(detail.latestMessage)
      : m(msg("No agent reply yet."));
    const question = detail.userInput ? ` ${spokenQuestion(detail.userInput.questions)}` : "";
    await this.say(`${thread.title}. ${body}${question}`, signal);
    await this.release();
    const tapped = this.takePendingButton() ?? (await this.waitForButton(signal));
    if (tapped !== BUTTON.reply.id) return;

    this.prompt(m(msg("Listening…")), [BUTTON.send, BUTTON.cancel]);
    const heard = await this.listenFor(DICTATION_LISTEN, [BUTTON.send.id], signal);
    if (heard.type !== "speech") return;
    if (
      !(await this.confirm(
        m(msg`You said: ${{ reply: heard.transcript }}. Send it?`),
        thread.title,
        signal,
      ))
    )
      return;
    await this.act(() => this.deps.sendMessage(thread, heard.transcript), m(msg("Sent.")), signal);
  }

  private async confirm(question: string, title: string, signal: AbortSignal) {
    this.prompt(title, [BUTTON.send, BUTTON.cancel]);
    await this.say(question, signal);
    const answer = await this.listenFor(ANSWER_LISTEN, [], signal);
    const confirmed =
      answer.type === "button"
        ? answer.buttonId === BUTTON.send.id
        : answer.type === "speech" && parseSpokenYesNo(answer.transcript) === "yes";
    if (!confirmed) await this.say(m(msg("Cancelled.")), signal);
    return confirmed;
  }

  private async act(run: () => Promise<void>, done: string, signal: AbortSignal) {
    try {
      await run();
      await this.say(done, signal);
    } catch (error) {
      await this.say(message(error), signal);
    }
  }

  private prompt(title: string, buttons: ReadonlyArray<CarPlayPromptButton>, listening = false) {
    this.shown = { title, buttons };
    void this.deps.native.showPrompt({ title, listening, buttons });
  }

  private async say(text: string, signal: AbortSignal) {
    if (signal.aborted) throw aborted();
    if (this.pendingButton !== null) return;
    this.speaking = true;
    try {
      await this.deps.native.speak(text);
    } finally {
      this.speaking = false;
    }
    if (signal.aborted) throw aborted();
  }

  private async listenFor(
    timing: typeof ANSWER_LISTEN,
    finishButtonIds: ReadonlyArray<string>,
    signal: AbortSignal,
  ): Promise<CarPlayListenOutcome> {
    const tapped = this.takePendingButton();
    if (tapped !== null) return { type: "button", buttonId: tapped };
    if (signal.aborted) throw aborted();
    this.listeningFinishIds = new Set(finishButtonIds);
    this.prompt(this.shown.title, this.shown.buttons, true);
    let outcome: CarPlayListenOutcome;
    try {
      outcome = await this.deps.native.listen({ ...timing, hints: [] });
    } finally {
      this.listeningFinishIds = null;
      this.prompt(this.shown.title, this.shown.buttons);
    }
    if (signal.aborted) throw aborted();
    return outcome;
  }

  private takePendingButton() {
    const tapped = this.pendingButton;
    this.pendingButton = null;
    return tapped;
  }

  /** Idle screens hold no audio session, as CarPlay asks of voice apps. */
  private release() {
    return this.deps.native.endConversation().catch(() => {});
  }

  private waitForButton(signal: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      this.buttonWaiter = (buttonId) => {
        this.buttonWaiter = null;
        if (signal.aborted) reject(aborted());
        else resolve(buttonId);
      };
    });
  }
}
