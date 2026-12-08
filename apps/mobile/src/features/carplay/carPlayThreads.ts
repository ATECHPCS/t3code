import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m } from "../../i18n/messages";

/** Lists stay short while driving. */
export const CARPLAY_THREAD_LIMIT = 12;
export const CARPLAY_PROJECT_LIMIT = 5;
/** Longest agent message read aloud, in characters. */
const SPOKEN_TEXT_LIMIT = 600;

export const DEFAULT_QUICK_REPLIES: ReadonlyArray<string> = [
  "continue",
  "looks good, merge to staging",
  "stop",
];

/** The saved quick replies, or the defaults when none were ever saved. */
export function quickReplies(saved: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (saved ?? DEFAULT_QUICK_REPLIES).map((reply) => reply.trim()).filter(Boolean);
}

export type CarPlayThreadState = "approval" | "input";

export interface CarPlayThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly project: string | null;
  readonly state: CarPlayThreadState;
  readonly waitingSince: string;
}

const STATE_LABEL = {
  approval: msg("Needs approval"),
  input: msg("Has a question"),
} satisfies Record<CarPlayThreadState, unknown>;

const ownState = (shell: EnvironmentThreadShell): CarPlayThreadState | null =>
  shell.hasPendingApprovals ? "approval" : shell.hasPendingUserInput ? "input" : null;

const delegatedState = (shell: EnvironmentThreadShell): CarPlayThreadState | null =>
  shell.pendingSubagentRequest === "approval"
    ? "approval"
    : shell.pendingSubagentRequest === "user_input"
      ? "input"
      : null;

/**
 * Threads waiting on the driver, newest first. A child thread that waits is
 * listed itself; its parent is listed only when the waiting child has no row
 * of its own (a provider's native subagent).
 */
export function selectCarPlayThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectTitles: ReadonlyMap<string, string>,
  limit = CARPLAY_THREAD_LIMIT,
): ReadonlyArray<CarPlayThread> {
  const live = shells.filter((shell) => shell.archivedAt === null && shell.deletedAt === null);
  const parentsOfWaitingChildren = new Set(
    live
      .filter((shell) => ownState(shell) !== null && shell.lineage.parentThreadId !== null)
      .map((shell) => `${shell.environmentId}/${shell.lineage.parentThreadId}`),
  );
  const threads: CarPlayThread[] = [];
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

export function carPlayThreadDetail(thread: CarPlayThread): string {
  const state = m(STATE_LABEL[thread.state]);
  return thread.project ? `${state} · ${thread.project}` : state;
}

/** Home's title and first words. */
export function spokenThreadSummary(threads: ReadonlyArray<CarPlayThread>): string {
  if (threads.length === 0) return m(msg("Nothing is waiting on you."));
  return m(
    msg`${plural(
      { count: threads.length },
      {
        one: part`${{ count: threads.length }} thread needs you.`,
        other: part`${{ count: threads.length }} threads need you.`,
      },
    )}`,
  );
}

export interface CarPlayProject {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
}

/** The projects most recently worked in, by their newest thread, for starting a thread. */
export function recentCarPlayProjects(
  projects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly updatedAt: string;
    readonly archivedAt?: string | null | undefined;
  }>,
  shells: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "updatedAt">>,
  limit = CARPLAY_PROJECT_LIMIT,
): ReadonlyArray<CarPlayProject> {
  const lastUsed = new Map<string, string>();
  for (const shell of shells) {
    const key = `${shell.environmentId}/${shell.projectId}`;
    const previous = lastUsed.get(key);
    if (previous === undefined || shell.updatedAt > previous) lastUsed.set(key, shell.updatedAt);
  }
  return projects
    .filter((project) => !project.archivedAt)
    .map((project) => {
      const key = `${project.environmentId}/${project.id}`;
      return {
        project: {
          key,
          environmentId: project.environmentId,
          projectId: project.id,
          title: project.title,
        },
        usedAt: lastUsed.get(key) ?? project.updatedAt,
      };
    })
    .sort((a, b) => b.usedAt.localeCompare(a.usedAt))
    .slice(0, limit)
    .map(({ project }) => project);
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

/** What approving will let the agent do, read back before the second confirm. */
export function spokenApprovalConfirmation(approval: ThreadPendingApproval): string {
  // Command text is read as written; markdown stripping would drop pipes and globs.
  const detail = (approval.detail ?? approval.reason ?? "").replace(/\s+/g, " ").trim();
  const what = detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
  return what
    ? m(msg`Approving lets the agent do this: ${{ what }}. Say approve again, or tap Confirm.`)
    : m(msg("Say approve again, or tap Confirm."));
}

/** Whether a plain accept or decline answers it; anything else stays on the phone. */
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
  "confirm",
  "confirmed",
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
            one: part`It has ${{ count: more }} more question.`,
            other: part`It has ${{ count: more }} more questions.`,
          },
        )}`,
      ),
    );
  }
  return sentences.join(" ");
}
