import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { CommandId, MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import Constants from "expo-constants";
import type { Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";
import { Platform } from "react-native";

import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { getSiriModule, type SiriNativeEvents, type SiriNativeModule } from "../../native/siri";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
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
  spokenWaitingSummary,
  waitingThreadDetail,
  type WaitingThread,
} from "./waitingThreads";

/** A background launch reads cached rows within moments; a live thread may take longer. */
const LOAD_WAIT_MS = 8_000;
/** Keeps a thread Siri opened subscribed while Siri asks for confirmation. */
const THREAD_HOLD_MS = 60_000;

// Child threads included: a child waiting on the user is named itself.
const shellsAtom = environmentThreadShells.visibleThreadShellsAtom;

function isSiriBuild(): boolean {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.siri === true;
}

function readWaitingThreads(): ReadonlyArray<WaitingThread> {
  const projectTitles = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  return selectWaitingThreads(appAtomRegistry.get(shellsAtom), projectTitles);
}

let published = "";

function publish(native: SiriNativeModule) {
  const threads = readWaitingThreads().map((thread) => ({
    key: thread.key,
    title: thread.title,
    state: thread.state,
    detail: waitingThreadDetail(thread),
  }));
  const serialized = JSON.stringify(threads);
  if (serialized === published) return;
  published = serialized;
  void native.setWaitingThreads(threads);
}

function waitFor<A>(atom: Atom.Atom<A>, done: (value: A) => boolean, ms: number): Promise<A> {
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

/** Any thread, waiting or not, so a request about one that just moved on still resolves. */
function findThread(key: string) {
  const shell = appAtomRegistry
    .get(shellsAtom)
    .find((candidate) => `${candidate.environmentId}/${candidate.id}` === key);
  if (!shell) throw new Error(m(msg("That thread isn't available right now.")));
  return { environmentId: shell.environmentId, threadId: shell.id, title: shell.title };
}

interface PendingApproval {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly approval: ThreadPendingApproval;
}

async function loadRequests(ref: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const releaseState = appAtomRegistry.mount(
    environmentThreads.stateAtom(ref.environmentId, ref.threadId),
  );
  const releaseChildren = appAtomRegistry.mount(childThreadApprovalsAtom(ref));
  setTimeout(() => {
    releaseState();
    releaseChildren();
  }, THREAD_HOLD_MS);
  const state = await waitFor(
    environmentThreadDetails.stateAtom(ref),
    (value) => value.status === "live" || value.status === "deleted",
    LOAD_WAIT_MS,
  );
  if (Option.isNone(state.data)) throw new Error(m(msg("That thread isn't reachable right now.")));
  const requests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
  const approvals: PendingApproval[] = (requests?.approvals ?? []).map((approval) => ({
    ...ref,
    approval,
  }));
  // A child thread's approval arrives with the child's own state.
  const children = await waitFor(
    childThreadApprovalsAtom(ref),
    (value) => value.length > 0 || approvals.length > 0,
    approvals.length > 0 ? 0 : LOAD_WAIT_MS,
  );
  for (const child of children) approvals.push({ ...child.thread, approval: child.approval });
  return { approvals, userInput: requests?.userInputs[0] ?? null };
}

async function run<W, A, E>(command: AtomCommand<W, A, E>, input: W) {
  const result = await runAtomCommand(appAtomRegistry, command, input, { label: "siri" });
  if (result._tag === "Success") return;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(m(msg("The server didn't accept it.")));
}

const respond = (approval: PendingApproval, decision: "accept" | "decline") =>
  run(threadEnvironment.respondToApproval, {
    environmentId: approval.environmentId,
    input: {
      threadId: approval.threadId,
      requestId: approval.approval.requestId,
      decision,
    },
  });

export async function answerSiriRequest(
  request: SiriNativeEvents["onSiriRequest"],
): Promise<Readonly<Record<string, string>>> {
  if (request.kind === "summary") {
    // A background launch shows cached rows first; give the connections a moment.
    await waitFor(shellsAtom, (shells) => shells.length > 0, 3_000);
    return { spoken: spokenWaitingSummary(readWaitingThreads()) };
  }
  const thread = findThread(request.threadKey);
  const { approvals, userInput } = await loadRequests(thread);
  switch (request.kind) {
    case "describeApproval": {
      const pending = approvals[0];
      if (!pending) return { spoken: m(msg("That thread isn't waiting for an approval.")) };
      if (!canDecideByVoice(pending.approval)) {
        return { spoken: m(msg("That approval can't be answered by voice.")) };
      }
      return {
        requestId: pending.approval.requestId,
        spoken: `${thread.title}. ${spokenApprovalConfirmation(pending.approval)}`,
      };
    }
    case "approve": {
      // Only the request Siri read back; a newer one needs its own read-back.
      const pending = approvals.find((entry) => entry.approval.requestId === request.requestId);
      if (!pending) throw new Error(m(msg("That approval was already answered.")));
      await respond(pending, "accept");
      return { spoken: m(msg("Approved.")) };
    }
    case "deny": {
      const pending = approvals[0];
      if (!pending) throw new Error(m(msg("That thread isn't waiting for an approval.")));
      await respond(pending, "decline");
      return { spoken: m(msg("Denied.")) };
    }
    case "reply": {
      if (
        userInput &&
        userInput.responseMode !== "message" &&
        userInput.responseCapability === "live"
      ) {
        const answers = spokenUserInputAnswers(userInput.questions, request.text);
        if (answers === null) {
          throw new Error(m(msg("That question needs the T3 Code app to answer.")));
        }
        await run(threadEnvironment.respondToUserInput, {
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId, requestId: userInput.requestId, answers },
        });
        return { spoken: m(msg("Answered.")) };
      }
      await enqueueThreadOutboxMessage({
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text: request.text,
        attachments: [],
        // Never steer a running turn by voice; the reply waits its turn.
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      });
      return { spoken: m(msg("Sent.")) };
    }
  }
}

/** Fork builds only: keeps Siri's thread cache current and answers its intents. */
export function installSiri(): () => void {
  const native = isSiriBuild() ? getSiriModule() : null;
  if (!native) return () => {};
  publish(native);
  const unsubscribers = [
    appAtomRegistry.subscribe(shellsAtom, () => publish(native)),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => publish(native)),
  ];
  const subscription = native.addListener("onSiriRequest", (request) => {
    answerSiriRequest(request).then(
      (result) => native.resolveRequest(request.id, result, null),
      (error: unknown) =>
        native.resolveRequest(
          request.id,
          null,
          error instanceof Error && error.message ? error.message : m(msg("Something went wrong.")),
        ),
    );
  });
  void native.markReady();
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    subscription.remove();
  };
}
