import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { CommandId, MessageId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

import { uuidv4 } from "../../lib/uuid";
import { getCarPlayModule } from "../../native/carPlay";
import { isCarPlayBuild } from "./carPlayBuild";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  environmentThreads,
  threadEnvironment,
} from "../../state/threads";
import { CarPlaySession, type CarPlayThreadDetail } from "./carPlaySession";
import {
  latestAgentMessage,
  quickReplies,
  recentCarPlayProjects,
  selectCarPlayThreads,
  type CarPlayThread,
} from "./carPlayThreads";
import { startCarPlayThread } from "./startCarPlayThread";

/** A cold launch from CarPlay reads cached rows within moments; the live thread may take longer. */
const THREAD_LOAD_WAIT_MS = 8_000;
/** Keeps the opened thread subscribed while the driver answers it. */
const THREAD_HOLD_MS = 120_000;

// Child threads included: a child waiting on the driver gets its own row.
const shellsAtom = environmentThreadShells.visibleThreadShellsAtom;

function readThreads(): ReadonlyArray<CarPlayThread> {
  const projectTitles = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  return selectCarPlayThreads(appAtomRegistry.get(shellsAtom), projectTitles);
}

function watchThreads(changed: () => void) {
  const unsubscribers = [
    appAtomRegistry.subscribe(shellsAtom, changed),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, changed),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}

function readQuickReplies() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return quickReplies(
    AsyncResult.isSuccess(preferences) ? preferences.value.carPlayQuickReplies : undefined,
  );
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

async function loadThread(thread: CarPlayThread): Promise<CarPlayThreadDetail> {
  const ref = { environmentId: thread.environmentId, threadId: thread.threadId };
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
    THREAD_LOAD_WAIT_MS,
  );
  const projection = Option.getOrNull(state.data);
  if (projection === null) throw new Error(m(msg("It isn't reachable right now.")));

  const requests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(ref));
  const own = requests?.approvals[0];
  // The row says a child thread waits for approval; its request arrives with the child's state.
  const child =
    own === undefined && thread.state === "approval"
      ? (
          await waitFor(
            childThreadApprovalsAtom(ref),
            (value) => value.length > 0,
            THREAD_LOAD_WAIT_MS,
          )
        )[0]
      : undefined;
  return {
    approval: own
      ? { ...ref, approval: own }
      : child
        ? { ...child.thread, approval: child.approval }
        : null,
    userInput: requests?.userInputs[0] ?? null,
    latestMessage: latestAgentMessage(projection),
  };
}

async function run<W, A, E>(command: AtomCommand<W, A, E>, input: W) {
  const result = await runAtomCommand(appAtomRegistry, command, input, { label: "carplay" });
  if (result._tag === "Success") return;
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(m(msg("The server didn't accept it.")));
}

/** Fork builds only: drives the CarPlay thread list and voice screen from the app's state. */
export function installCarPlay(): () => void {
  const native = isCarPlayBuild() ? getCarPlayModule() : null;
  if (!native) return () => {};
  const session = new CarPlaySession({
    native,
    threads: readThreads,
    watchThreads,
    recentProjects: () =>
      recentCarPlayProjects(
        appAtomRegistry.get(environmentProjects.projectsAtom),
        appAtomRegistry.get(shellsAtom),
      ),
    quickReplies: readQuickReplies,
    loadThread,
    respondToApproval: ({ environmentId, threadId, approval }, decision) =>
      run(threadEnvironment.respondToApproval, {
        environmentId,
        input: { threadId, requestId: approval.requestId, decision },
      }),
    answerUserInput: (thread, request, answers) =>
      run(threadEnvironment.respondToUserInput, {
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, requestId: request.requestId, answers },
      }),
    sendMessage: (thread, text) =>
      enqueueThreadOutboxMessage({
        environmentId: thread.environmentId,
        threadId: thread.threadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text,
        attachments: [],
        // Never steer a running turn from the car; the reply waits its turn.
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      }),
    startThread: startCarPlayThread,
  });
  const subscriptions = [
    native.addListener("onCarPlaySession", ({ connected }) => {
      if (connected) session.start();
      else session.stop();
    }),
    native.addListener("onListSelect", ({ key }) => void session.select(key)),
    native.addListener("onVoiceClosed", () => session.voiceClosed()),
    native.addListener("onVoiceButton", ({ buttonId }) => session.handleButton(buttonId)),
  ];
  void native.markReady();
  return () => {
    session.stop();
    for (const subscription of subscriptions) subscription.remove();
  };
}
