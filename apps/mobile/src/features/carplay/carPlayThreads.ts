import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, OrchestrationV2ThreadProjection, ProjectId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import { m } from "../../i18n/messages";
import {
  selectWaitingThreads,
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
  waitingThreadDetail,
} from "../siri/waitingThreads";

/** Lists stay short while driving. */
export const CARPLAY_THREAD_LIMIT = 12;
export const CARPLAY_PROJECT_LIMIT = 5;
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

export type CarPlayThread = WaitingThread;

export function selectCarPlayThreads(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectTitles: ReadonlyMap<string, string>,
  limit = CARPLAY_THREAD_LIMIT,
): ReadonlyArray<CarPlayThread> {
  return selectWaitingThreads(shells, projectTitles, limit);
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
