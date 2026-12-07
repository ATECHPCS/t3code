import {
  hasUnseenCompletion,
  resolveThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentId, OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m } from "../../i18n/messages";

/** Lists stay short while driving. */
export const CARPLAY_THREAD_LIMIT = 12;
/** Longest agent message read aloud, in characters. */
const SPOKEN_TEXT_LIMIT = 600;

export type CarPlayThreadState = "approval" | "input" | "working" | "finished";

export interface CarPlayThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly project: string | null;
  readonly state: CarPlayThreadState;
  readonly updatedAt: string;
}

const STATE_LABEL = {
  approval: msg("Needs approval"),
  input: msg("Has a question"),
  working: msg({ context: "agent work status" })`Working`,
  finished: msg({ context: "agent work status" })`Finished`,
} satisfies Record<CarPlayThreadState, unknown>;

function carPlayState(shell: EnvironmentThreadShell): CarPlayThreadState | null {
  switch (resolveThreadListStatus(shell)) {
    case "approval":
      return "approval";
    case "input":
      return "input";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    case "ready":
      return hasUnseenCompletion(shell) ? "finished" : null;
    default:
      return null;
  }
}

const needsYou = (state: CarPlayThreadState) => state === "approval" || state === "input";

/** Threads worth a driver's attention: the ones that need them first, then newest first. */
export function selectCarPlayThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectTitles: ReadonlyMap<string, string>,
  limit = CARPLAY_THREAD_LIMIT,
): ReadonlyArray<CarPlayThread> {
  const threads: CarPlayThread[] = [];
  for (const shell of shells) {
    if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
    const state = carPlayState(shell);
    if (state === null) continue;
    threads.push({
      key: `${shell.environmentId}/${shell.id}`,
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim() || m(msg("Untitled thread")),
      project: projectTitles.get(`${shell.environmentId}/${shell.projectId}`) ?? null,
      state,
      updatedAt: shell.updatedAt,
    });
  }
  threads.sort(
    (a, b) =>
      Number(needsYou(b.state)) - Number(needsYou(a.state)) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
  return threads.slice(0, limit);
}

export function carPlayThreadDetail(thread: CarPlayThread): string {
  const state = m(STATE_LABEL[thread.state]);
  return thread.project ? `${state} · ${thread.project}` : state;
}

export function spokenThreadSummary(threads: ReadonlyArray<CarPlayThread>): string {
  if (threads.length === 0) return m(msg("No active threads."));
  const waiting = threads.filter((thread) => needsYou(thread.state)).length;
  const working = threads.filter((thread) => thread.state === "working").length;
  const finished = threads.filter((thread) => thread.state === "finished").length;
  return [
    waiting > 0
      ? m(
          msg`${plural(
            { count: waiting },
            {
              one: part`${{ count: waiting }} thread needs you.`,
              other: part`${{ count: waiting }} threads need you.`,
            },
          )}`,
        )
      : null,
    working > 0
      ? m(
          msg`${plural(
            { count: working },
            {
              one: part`${{ count: working }} is working.`,
              other: part`${{ count: working }} are working.`,
            },
          )}`,
        )
      : null,
    finished > 0
      ? m(
          msg`${plural(
            { count: finished },
            {
              one: part`${{ count: finished }} has finished.`,
              other: part`${{ count: finished }} have finished.`,
            },
          )}`,
        )
      : null,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");
}

/** The newest agent message, for reading aloud. */
export function latestAgentMessage(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems" | "messages">,
): string | null {
  for (let index = projection.turnItems.length - 1; index >= 0; index -= 1) {
    const item = projection.turnItems[index]!;
    if (item.type !== "assistant_message") continue;
    // A settled message's body can be deduplicated into its conversation message.
    const text = item.textOmitted
      ? (projection.messages.find((message) => message.id === item.messageId)?.text ?? "")
      : item.text;
    if (text.trim()) return text;
  }
  return null;
}

/** Markdown read aloud: code is skipped, markup dropped, long text cut at a sentence. */
export function speakableText(text: string, limit = SPOKEN_TEXT_LIMIT): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ` ${m(msg("(code omitted)"))} `)
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= limit) return plain;
  const clipped = plain.slice(0, limit);
  const sentenceEnd = Math.max(
    clipped.lastIndexOf(". "),
    clipped.lastIndexOf("? "),
    clipped.lastIndexOf("! "),
  );
  return `${sentenceEnd > limit / 2 ? clipped.slice(0, sentenceEnd + 1) : clipped}…`;
}

const APPROVAL_ASK = {
  command: msg("The agent wants to run a command."),
  "file-read": msg("The agent wants to read files."),
  "file-change": msg("The agent wants to change files."),
  "mcp-elicitation": msg("The agent wants to use a tool."),
  permission: msg("The agent wants a permission."),
} satisfies Record<ThreadPendingApproval["requestKind"], unknown>;

export function spokenApproval(approval: ThreadPendingApproval): string {
  const detail = approval.detail ?? approval.reason;
  const ask = m(APPROVAL_ASK[approval.requestKind] ?? msg("The agent wants to continue."));
  return detail ? `${ask} ${speakableText(detail, 300)}` : ask;
}

/** Whether a plain accept or decline answers it; anything else needs the phone. */
export function canDecideFromCar(approval: ThreadPendingApproval): boolean {
  if (approval.responseCapability !== "live") return false;
  const options = approval.options;
  return (
    options === undefined ||
    (options.some((option) => option.decision === "accept") &&
      options.some((option) => option.decision === "decline"))
  );
}

const words = (transcript: string) =>
  transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

const APPROVE_WORDS = new Set([
  "approve",
  "approved",
  "allow",
  "accept",
  "yes",
  "yeah",
  "yep",
  "sure",
  "ok",
  "okay",
]);
const DENY_WORDS = new Set([
  "deny",
  "denied",
  "decline",
  "reject",
  "no",
  "nope",
  "don't",
  "dont",
  "stop",
  "cancel",
]);

/** "yes" / "no" from speech; null when it is unclear or says both. */
export function parseSpokenYesNo(transcript: string): "yes" | "no" | null {
  const heard = words(transcript);
  const yes = heard.some((word) => APPROVE_WORDS.has(word) || word === "send");
  const no = heard.some((word) => DENY_WORDS.has(word));
  if (yes === no) return null;
  return yes ? "yes" : "no";
}

/**
 * A spoken answer to a single question: an option whose label it names, or
 * the words themselves where the question takes free text. Null when neither fits.
 */
export function spokenUserInputAnswers(
  questions: ReadonlyArray<ThreadUserInputQuestion>,
  transcript: string,
): Record<string, PendingUserInputAnswer> | null {
  if (questions.length !== 1) return null;
  const question = questions[0]!;
  const heard = words(transcript).join(" ");
  const option = question.options.find((candidate) => {
    const label = words(candidate.label).join(" ");
    return label.length > 0 && (heard === label || heard.includes(label));
  });
  return buildPendingUserInputAnswers(questions, {
    [question.id]: option
      ? { selectedOptionValues: [option.value ?? option.label] }
      : { customAnswer: transcript.trim() },
  });
}

export function spokenQuestion(questions: ReadonlyArray<ThreadUserInputQuestion>): string {
  const question = questions[0];
  if (!question) return m(msg("The agent has a question."));
  const sentences = [speakableText(question.question, 300)];
  if (question.options.length > 0) {
    const options = question.options.map((option) => option.label).join(", ");
    sentences.push(m(msg`Options: ${{ options }}.`));
  }
  const more = questions.length - 1;
  if (more > 0) {
    sentences.push(
      m(
        msg`${plural(
          { count: more },
          {
            one: part`${{ count: more }} more question is on your phone.`,
            other: part`${{ count: more }} more questions are on your phone.`,
          },
        )}`,
      ),
    );
  }
  return sentences.join(" ");
}
