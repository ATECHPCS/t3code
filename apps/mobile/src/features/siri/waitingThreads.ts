import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m } from "../../i18n/messages";

/** Siri reads a short list. */
export const SIRI_THREAD_LIMIT = 5;
/** Longest text read aloud, in characters. */
const SPOKEN_TEXT_LIMIT = 300;

export type WaitingThreadState = "approval" | "input";

export interface WaitingThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly project: string | null;
  readonly state: WaitingThreadState;
  readonly waitingSince: string;
}

const STATE_LABEL = {
  approval: msg("Needs approval"),
  input: msg("Has a question"),
} satisfies Record<WaitingThreadState, unknown>;

const ownState = (shell: EnvironmentThreadShell): WaitingThreadState | null =>
  shell.hasPendingApprovals ? "approval" : shell.hasPendingUserInput ? "input" : null;

const delegatedState = (shell: EnvironmentThreadShell): WaitingThreadState | null =>
  shell.pendingSubagentRequest === "approval"
    ? "approval"
    : shell.pendingSubagentRequest === "user_input"
      ? "input"
      : null;

/**
 * Threads waiting on the user, newest first. Siri and CarPlay both read this list. A child thread that waits is
 * listed itself; its parent is listed only when the waiting child has no row
 * of its own (a provider's native subagent).
 */
export function selectWaitingThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectTitles: ReadonlyMap<string, string>,
  limit = Number.POSITIVE_INFINITY,
): ReadonlyArray<WaitingThread> {
  const live = shells.filter((shell) => shell.archivedAt === null && shell.deletedAt === null);
  const parentsOfWaitingChildren = new Set(
    live
      .filter((shell) => ownState(shell) !== null && shell.lineage.parentThreadId !== null)
      .map((shell) => `${shell.environmentId}/${shell.lineage.parentThreadId}`),
  );
  const threads: WaitingThread[] = [];
  for (const shell of live) {
    const key = `${shell.environmentId}/${shell.id}`;
    const state =
      ownState(shell) ?? (parentsOfWaitingChildren.has(key) ? null : delegatedState(shell));
    if (state === null) continue;
    threads.push({
      key,
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim() || m(msg("Untitled thread")),
      project: projectTitles.get(`${shell.environmentId}/${shell.projectId}`) ?? null,
      state,
      waitingSince: shell.pendingUserInputAt ?? shell.updatedAt,
    });
  }
  threads.sort((a, b) => b.waitingSince.localeCompare(a.waitingSince));
  return threads.slice(0, limit);
}

export function waitingThreadDetail(thread: WaitingThread): string {
  const state = m(STATE_LABEL[thread.state]);
  return thread.project ? `${state} · ${thread.project}` : state;
}

/** What Siri says for "What's waiting": a count, then each thread and what it needs. */
export function spokenWaitingSummary(threads: ReadonlyArray<WaitingThread>): string {
  if (threads.length === 0) return m(msg("Nothing is waiting on you."));
  const count = m(
    msg`${plural(
      { count: threads.length },
      {
        one: part`${{ count: threads.length }} thread needs you.`,
        other: part`${{ count: threads.length }} threads need you.`,
      },
    )}`,
  );
  const rows = threads
    .slice(0, SIRI_THREAD_LIMIT)
    .map((thread) => `${thread.title}: ${waitingThreadDetail(thread)}.`);
  return [count, ...rows].join(" ");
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

/** What approving will let the agent do, read back before the second confirm. */
export function spokenApprovalConfirmation(approval: ThreadPendingApproval): string {
  // Command text is read as written; markdown stripping would drop pipes and globs.
  const detail = (approval.detail ?? approval.reason ?? "").replace(/\s+/g, " ").trim();
  const what = detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
  return what ? m(msg`Approving lets the agent do this: ${{ what }}.`) : spokenApproval(approval);
}

/** Whether a plain accept or decline answers it; anything else stays in the app. */
export function canDecideByVoice(approval: ThreadPendingApproval): boolean {
  if (approval.responseCapability !== "live") return false;
  const options = approval.options;
  return (
    options === undefined ||
    (options.some((option) => option.decision === "accept") &&
      options.some((option) => option.decision === "decline"))
  );
}

/** Lowercased words of a transcript, punctuation dropped. */
export const spokenWords = (transcript: string) =>
  transcript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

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
  const heard = spokenWords(transcript).join(" ");
  const option = question.options.find((candidate) => {
    const label = spokenWords(candidate.label).join(" ");
    return label.length > 0 && (heard === label || heard.includes(label));
  });
  return buildPendingUserInputAnswers(questions, {
    [question.id]: option
      ? { selectedOptionValues: [option.value ?? option.label] }
      : { customAnswer: transcript.trim() },
  });
}
