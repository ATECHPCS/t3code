import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "../../state/thread-outbox";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  environmentThreads,
  threadEnvironment,
} from "../../state/threads";
import {
  canDecideByVoice,
  selectWaitingThreads,
  spokenApprovalConfirmation,
  spokenUserInputAnswers,
  type WaitingThread,
} from "./waitingThreads";
import type { AnswerTarget } from "./quickAnswerPayload";

// Answers given outside the app's screens (Siri, notification actions, the Live Activity),
// through the same approval, question and outbox paths the thread screen uses.

/** A background launch reads cached rows within moments; a live thread may take longer. */
const LOAD_WAIT_MS = 8_000;
/** Keeps a thread subscribed while the user confirms. */
const THREAD_HOLD_MS = 60_000;
/** A background launch gets about 30 s; a reply waits this long to leave the outbox. */
const DELIVERY_WAIT_MS = 15_000;

// Child threads included: a child waiting on the user is named itself.
export const answerableShellsAtom = environmentThreadShells.visibleThreadShellsAtom;

export type { AnswerTarget } from "./quickAnswerPayload";

export function readWaitingThreads(): ReadonlyArray<WaitingThread> {
  const projectTitles = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  return selectWaitingThreads(appAtomRegistry.get(answerableShellsAtom), projectTitles);
}

export function waitFor<A>(
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
  ms: number,
): Promise<A> {
  const current = appAtomRegistry.get(atom);
  if (done(current)) return Promise.resolve(current);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      unsubscribe();
      resolve(appAtomRegistry.get(atom));
    };
    const timeout = setTimeout(finish, ms);
    const unsubscribe = appAtomRegistry.subscribe(atom, (value) => {
      if (done(value)) finish();
    });
  });
}

/** A thread named by explicit ids (notifications), or by Siri's cache key. */
export async function resolveTarget(input: {
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly threadKey?: string;
}): Promise<AnswerTarget> {
  if (input.environmentId && input.threadId) {
    return {
      environmentId: EnvironmentId.make(input.environmentId),
      threadId: ThreadId.make(input.threadId),
    };
  }
  const matches = (shell: { environmentId: string; id: string }) =>
    `${shell.environmentId}/${shell.id}` === input.threadKey;
  const shells = await waitFor(answerableShellsAtom, (rows) => rows.some(matches), LOAD_WAIT_MS);
  const shell = shells.find(matches);
  if (!shell) throw new Error(m(msg("That thread isn't available right now.")));
  return { environmentId: shell.environmentId, threadId: shell.id };
}

export function threadTitle(target: AnswerTarget): string {
  return (
    appAtomRegistry
      .get(answerableShellsAtom)
      .find((shell) => shell.environmentId === target.environmentId && shell.id === target.threadId)
      ?.title.trim() ?? ""
  );
}

interface PendingApproval extends AnswerTarget {
  readonly approval: ThreadPendingApproval;
}

async function loadRequests(target: AnswerTarget) {
  const releaseState = appAtomRegistry.mount(
    environmentThreads.stateAtom(target.environmentId, target.threadId),
  );
  const releaseChildren = appAtomRegistry.mount(childThreadApprovalsAtom(target));
  setTimeout(() => {
    releaseState();
    releaseChildren();
  }, THREAD_HOLD_MS);
  const state = await waitFor(
    environmentThreadDetails.stateAtom(target),
    (value) => value.status === "live" || value.status === "deleted",
    LOAD_WAIT_MS,
  );
  if (Option.isNone(state.data)) throw new Error(m(msg("That thread isn't reachable right now.")));
  const requests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(target));
  const approvals: PendingApproval[] = (requests?.approvals ?? []).map((approval) => ({
    ...target,
    approval,
  }));
  // A child thread's approval arrives with the child's own state.
  const children = await waitFor(
    childThreadApprovalsAtom(target),
    (value) => value.length > 0 || approvals.length > 0,
    approvals.length > 0 ? 0 : LOAD_WAIT_MS,
  );
  for (const child of children) approvals.push({ ...child.thread, approval: child.approval });
  return { approvals, userInput: requests?.userInputs[0] ?? null };
}

async function run<W, A, E>(command: AtomCommand<W, A, E>, input: W) {
  const result = await runAtomCommand(appAtomRegistry, command, input, { label: "quick-answer" });
  if (result._tag === "Success") return;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(m(msg("The server didn't accept it.")));
}

const respond = (pending: PendingApproval, decision: "accept" | "decline") =>
  run(threadEnvironment.respondToApproval, {
    environmentId: pending.environmentId,
    input: { threadId: pending.threadId, requestId: pending.approval.requestId, decision },
  });

/** The read-back shown or spoken before the confirm that approves. */
export async function describeApproval(
  target: AnswerTarget,
  requestId?: string,
): Promise<
  { readonly requestId: string; readonly readBack: string } | { readonly refusal: string }
> {
  const { approvals } = await loadRequests(target);
  const pending = requestId
    ? approvals.find((entry) => entry.approval.requestId === requestId)
    : approvals[0];
  if (!pending) {
    return {
      refusal: requestId
        ? m(msg("That approval was already answered."))
        : m(msg("That thread isn't waiting for an approval.")),
    };
  }
  if (!canDecideByVoice(pending.approval)) {
    return { refusal: m(msg("That approval needs the thread screen to answer.")) };
  }
  return {
    requestId: pending.approval.requestId,
    readBack: spokenApprovalConfirmation(pending.approval),
  };
}

/** Approves only the request whose read-back the user confirmed. */
export async function approve(target: AnswerTarget, requestId: string): Promise<string> {
  const { approvals } = await loadRequests(target);
  const pending = approvals.find(
    (entry) => entry.approval.requestId === RuntimeRequestId.make(requestId),
  );
  if (!pending) throw new Error(m(msg("That approval was already answered.")));
  await respond(pending, "accept");
  return m(msg("Approved."));
}

/** Declines the named request, or the thread's first one. */
export async function deny(target: AnswerTarget, requestId?: string): Promise<string> {
  const { approvals } = await loadRequests(target);
  const pending = requestId
    ? approvals.find((entry) => entry.approval.requestId === requestId)
    : approvals[0];
  if (!pending) {
    throw new Error(
      requestId
        ? m(msg("That approval was already answered."))
        : m(msg("That thread isn't waiting for an approval.")),
    );
  }
  await respond(pending, "decline");
  return m(msg("Denied."));
}

/**
 * Answers the thread's pending question when the text fits it (`requestId` names the question a
 * notification asked); otherwise queues the text as a message, which never steers a running turn.
 */
export async function reply(
  target: AnswerTarget,
  text: string,
  requestId?: string,
): Promise<string> {
  const { userInput } = await loadRequests(target);
  if (
    userInput &&
    userInput.responseMode !== "message" &&
    userInput.responseCapability === "live" &&
    (!requestId || userInput.requestId === requestId)
  ) {
    const answers = spokenUserInputAnswers(userInput.questions, text);
    if (answers === null) {
      throw new Error(m(msg("That question needs the thread screen to answer.")));
    }
    await run(threadEnvironment.respondToUserInput, {
      environmentId: target.environmentId,
      input: { threadId: target.threadId, requestId: userInput.requestId, answers },
    });
    return m(msg("Answered."));
  }
  const messageId = MessageId.make(uuidv4());
  await enqueueThreadOutboxMessage({
    environmentId: target.environmentId,
    threadId: target.threadId,
    messageId,
    commandId: CommandId.make(uuidv4()),
    text,
    attachments: [],
    dispatchMode: "queue",
    createdAt: new Date().toISOString(),
  });
  // A background launch may be suspended soon; tell the user whether it got out.
  const queued = await waitFor(
    threadOutboxManager.queuedMessagesByThreadKeyAtom,
    (byThread) =>
      !Object.values(byThread).some((messages) =>
        messages.some((message) => message.messageId === messageId),
      ),
    DELIVERY_WAIT_MS,
  );
  const delivered = !Object.values(queued).some((messages) =>
    messages.some((message) => message.messageId === messageId),
  );
  return delivered ? m(msg("Sent.")) : m(msg("Queued. It sends when T3 Code reconnects."));
}
