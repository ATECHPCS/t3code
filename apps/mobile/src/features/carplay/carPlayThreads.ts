import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, OrchestrationV2ThreadProjection, ProjectId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m } from "../../i18n/messages";
import { compareTimestamps, relativeTime } from "../../lib/time";
import {
  selectWaitingThreads,
  waitingThreadDetail,
  speakableText,
  spokenWords,
  type WaitingThread,
} from "../siri/waitingThreads";

// The waiting list and the speech helpers are shared with Siri.
export {
  canDecideByVoice,
  speakableText,
  spokenApproval,
  spokenUserInputAnswers,
} from "../siri/waitingThreads";

/** Lists stay short while driving. */
export const CARPLAY_THREAD_LIMIT = 12;
export const CARPLAY_PROJECT_LIMIT = 5;
export const CARPLAY_HISTORY_LIMIT = 10;
/** Longest agent message read aloud, in characters. */
export const CARPLAY_SPOKEN_TEXT_LIMIT = 600;

export const DEFAULT_QUICK_REPLIES: ReadonlyArray<string> = [
  "continue",
  "looks good, merge to staging",
  "stop",
];

/** The saved quick replies, or the defaults when none were ever saved. */
export function quickReplies(saved: ReadonlyArray<string> | undefined): ReadonlyArray<string> {
  return (saved ?? DEFAULT_QUICK_REPLIES).map((reply) => reply.trim()).filter(Boolean);
}

/**
 * Waiting threads carry what they need; the others say whether an agent is
 * working, finished a run the driver hasn't seen yet (done), or is quiet (idle).
 */
export interface CarPlayThread extends Omit<WaitingThread, "state"> {
  readonly state: WaitingThread["state"] | "working" | "done" | "idle";
  readonly updatedAt: string;
}

/** The status dot each list row carries, in the colors of the app's thread list. */
export type CarPlayThreadDot = "attention" | "working" | "done" | null;

export function carPlayThreadDot(thread: CarPlayThread): CarPlayThreadDot {
  if (isWaiting(thread)) return "attention";
  if (thread.state === "working") return "working";
  if (thread.state === "done") return "done";
  return null;
}

const OTHER_STATE_ORDER = { working: 0, done: 1, idle: 2 } as const;

export const isWaiting = (thread: CarPlayThread) =>
  thread.state === "approval" || thread.state === "input";

/**
 * Threads waiting on the driver first, then working ones, then ones that
 * finished since the driver last looked, then the most recently active rest.
 * Child threads appear only while they wait, so the list stays short.
 */
export function selectCarPlayThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectTitles: ReadonlyMap<string, string>,
  limit = CARPLAY_THREAD_LIMIT,
): ReadonlyArray<CarPlayThread> {
  const byKey = new Map(shells.map((shell) => [`${shell.environmentId}/${shell.id}`, shell]));
  const waiting: CarPlayThread[] = selectWaitingThreads(shells, projectTitles, limit).map(
    (thread) => ({ ...thread, updatedAt: byKey.get(thread.key)?.updatedAt ?? thread.waitingSince }),
  );
  const waitingKeys = new Set(waiting.map((thread) => thread.key));
  const recent: CarPlayThread[] = shells
    .filter(
      (shell) =>
        shell.archivedAt === null &&
        shell.deletedAt === null &&
        shell.lineage.parentThreadId === null &&
        !waitingKeys.has(`${shell.environmentId}/${shell.id}`),
    )
    .map((shell): CarPlayThread & { readonly state: keyof typeof OTHER_STATE_ORDER } => ({
      key: `${shell.environmentId}/${shell.id}`,
      environmentId: shell.environmentId,
      threadId: shell.id,
      title: shell.title.trim() || m(msg("Untitled thread")),
      project: projectTitles.get(`${shell.environmentId}/${shell.projectId}`) ?? null,
      state: threadRuntimeIsActive(shell.runtime)
        ? "working"
        : hasUnseenCompletion(shell)
          ? "done"
          : "idle",
      waitingSince: shell.updatedAt,
      updatedAt: shell.updatedAt,
    }))
    .sort(
      (a, b) =>
        OTHER_STATE_ORDER[a.state] - OTHER_STATE_ORDER[b.state] ||
        compareTimestamps(b.updatedAt, a.updatedAt),
    )
    .slice(0, Math.max(0, limit - waiting.length));
  return [...waiting, ...recent];
}

/** The list row's second line: what it needs, or whether it is working and when it last moved. */
export function carPlayThreadDetail(thread: CarPlayThread, nowMs = Date.now()): string {
  if (thread.state === "approval" || thread.state === "input") {
    return waitingThreadDetail({ ...thread, state: thread.state });
  }
  const parts = [
    thread.state === "working"
      ? m(msg("Working"))
      : thread.state === "done"
        ? m(msg`Done ${{ when: relativeTime(thread.updatedAt, nowMs) }}`)
        : relativeTime(thread.updatedAt, nowMs),
    thread.project,
  ];
  return parts.filter(Boolean).join(" · ");
}

export interface CarPlayHistoryEntry {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** The newest user and agent messages, newest first, for the History list. */
export function conversationHistory(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems" | "messages">,
  limit = CARPLAY_HISTORY_LIMIT,
): ReadonlyArray<CarPlayHistoryEntry> {
  const entries: CarPlayHistoryEntry[] = [];
  for (let index = projection.turnItems.length - 1; index >= 0; index -= 1) {
    if (entries.length >= limit) break;
    const item = projection.turnItems[index]!;
    if (item.type !== "assistant_message" && item.type !== "user_message") continue;
    const text = item.textOmitted
      ? (projection.messages.find((message) => message.id === item.messageId)?.text ?? "")
      : item.text;
    if (!text.trim()) continue;
    entries.push({ role: item.type === "user_message" ? "user" : "assistant", text });
  }
  return entries;
}

export interface CarPlayHomeSummary {
  /** Shown on the voice screen: a colored dot per group, like the app's thread list. */
  readonly title: string;
  /** Read aloud; the dots are left out. */
  readonly spoken: string;
}

/** Home's title and first words: who needs the driver, what is working, what just finished. */
export function carPlayHomeSummary(all: ReadonlyArray<CarPlayThread>): CarPlayHomeSummary {
  const waiting = all.filter(isWaiting).length;
  const working = all.filter((thread) => thread.state === "working").length;
  const done = all.filter((thread) => thread.state === "done").length;
  if (waiting + working + done === 0) {
    const quiet = m(msg("No agents are working."));
    return { title: quiet, spoken: quiet };
  }
  const needsYou = m(
    msg`${plural(
      { count: waiting },
      {
        one: part`${{ count: waiting }} thread needs you.`,
        other: part`${{ count: waiting }} threads need you.`,
      },
    )}`,
  );
  const workingLabel = m(
    msg({ context: "number of agent threads still running" })`${{ count: working }} working`,
  );
  const doneLabel = m(
    msg({ context: "number of agent threads that finished" })`${{ count: done }} done`,
  );
  const titleParts: string[] = [];
  const spokenParts: string[] = [];
  if (waiting > 0) {
    titleParts.push(`🟠 ${needsYou.replace(/\.$/, "")}`);
    spokenParts.push(needsYou);
  }
  if (working > 0) {
    titleParts.push(`🔵 ${workingLabel}`);
    spokenParts.push(`${workingLabel}.`);
  }
  if (done > 0) {
    titleParts.push(`🟢 ${doneLabel}`);
    spokenParts.push(`${doneLabel}.`);
  }
  return { title: titleParts.join("   "), spoken: spokenParts.join(" ") };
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

/** What approving will let the agent do, read back before the second confirm. */
export function spokenApprovalConfirmation(approval: ThreadPendingApproval): string {
  // Command text is read as written; markdown stripping would drop pipes and globs.
  const detail = (approval.detail ?? approval.reason ?? "").replace(/\s+/g, " ").trim();
  const what = detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
  return what
    ? m(msg`Approving lets the agent do this: ${{ what }}. Say approve again, or tap Confirm.`)
    : m(msg("Say approve again, or tap Confirm."));
}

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
  const heard = spokenWords(transcript);
  const yes = heard.some((word) => APPROVE_WORDS.has(word) || word === "send");
  const no = heard.some((word) => DENY_WORDS.has(word));
  if (yes === no) return null;
  return yes ? "yes" : "no";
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
