import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  T3_PROJECT_FILE_NAME,
  ThreadId,
  WS_METHODS,
  type ModelSelection,
  type ProjectId,
  type ServerConfig,
  type VcsRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  type PendingThreadCreationOutcome,
} from "../../state/pending-thread-creation";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { enqueueThreadOutboxMessage, type QueuedThreadMessage } from "../../state/thread-outbox";
import { stickyComposerModelSelectionAtom } from "../../state/use-composer-drafts";
import type { CarPlayProject } from "./carPlayThreads";

// Adapted from pingdotgg/t3code#18275 (voice dispatch), which resolves defaults like an
// untouched new-task draft.

/** How long a driver waits to hear "started" before hearing "queued". */
const DELIVERY_WAIT_MS = 12_000;

const listRefsOnce = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "carplay:list-refs",
  tag: WS_METHODS.vcsListRefs,
});
const readFileOnce = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "carplay:read-project-file",
  tag: WS_METHODS.projectsReadFile,
});

/**
 * Starts a thread with the project's defaults (model, runtime mode, local or worktree, base
 * branch, t3.json) through the thread outbox, so an offline environment receives it on reconnect.
 * Rejects with a sentence the driver can hear.
 */
export async function startCarPlayThread(
  target: CarPlayProject,
  text: string,
): Promise<"started" | "queued"> {
  const project = appAtomRegistry.get(environmentProjects.projectAtom(target));
  if (!project) throw new Error(m(msg("That project isn't available right now.")));
  if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) {
    throw new Error(m(msg`This connection can't start threads in ${{ project: project.title }}.`));
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(target.environmentId));
  const [projectFile, refs] = await Promise.all([
    readProjectFile(target, project.workspaceRoot),
    listRefs(target, project.workspaceRoot),
  ]);
  const settings = resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project.id,
    project,
    projectFile,
  ).settings;
  const modelSelection = defaultModelSelection(config, settings.defaultModelSelection, project.id);
  if (!modelSelection) {
    throw new Error(m(msg`${{ project: project.title }} has no model available.`));
  }
  const workspaceMode = settings.defaultThreadEnvMode;
  const branch = pickBranch(refs, workspaceMode);
  if (workspaceMode === "worktree" && branch === null) {
    throw new Error(m(msg`No branch to start from in ${{ project: project.title }}.`));
  }

  const metadata = makeTurnCommandMetadata();
  const message: QueuedThreadMessage = {
    environmentId: target.environmentId,
    threadId: ThreadId.make(metadata.threadId),
    messageId: MessageId.make(metadata.messageId),
    commandId: CommandId.make(metadata.commandId),
    text,
    attachments: [],
    modelSelection,
    runtimeMode: settings.defaultRuntimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    creation: {
      projectId: project.id,
      projectTitle: project.title,
      projectCwd: project.workspaceRoot,
      workspaceMode,
      branch,
      worktreePath: null,
      ...(workspaceMode === "worktree" && settings.newWorktreesStartFromOrigin
        ? { startFromOrigin: true }
        : {}),
    },
    createdAt: metadata.createdAt,
  };
  await enqueueThreadOutboxMessage(message);

  const outcome = await waitForCreationOutcome(
    scopedThreadKey(message.environmentId, message.threadId),
  );
  if (outcome?.kind === "failed") throw new Error(outcome.reason);
  return outcome?.kind === "delivered" ? "started" : "queued";
}

/** Project default, then the last model picked anywhere, then the provider default. */
function defaultModelSelection(
  config: ServerConfig | null,
  projectDefault: ModelSelection | null,
  projectId: ProjectId,
) {
  const projectDefaultSelection =
    resolveDefaultableModelSelection(config, projectDefault, projectId) ??
    resolveDefaultableModelSelection(
      config,
      (config?.settings ?? DEFAULT_SERVER_SETTINGS).defaultModelSelection,
      projectId,
    );
  const stickySelection = resolveDefaultableModelSelection(
    config,
    appAtomRegistry.get(stickyComposerModelSelectionAtom),
    projectId,
  );
  return resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection ?? stickySelection,
      undefined,
      projectId,
    ),
  });
}

async function readProjectFile(target: CarPlayProject, cwd: string) {
  const result = await runAtomCommand(
    appAtomRegistry,
    readFileOnce,
    { environmentId: target.environmentId, input: { cwd, relativePath: T3_PROJECT_FILE_NAME } },
    { reportFailure: false },
  );
  return result._tag === "Success" && !result.value.truncated
    ? parseT3ProjectFile(result.value.contents)
    : null;
}

async function listRefs(target: CarPlayProject, cwd: string) {
  const result = await runAtomCommand(
    appAtomRegistry,
    listRefsOnce,
    { environmentId: target.environmentId, input: { cwd } },
    { reportFailure: false },
  );
  return result._tag === "Success" ? result.value.refs : [];
}

/** A worktree starts from the default branch, else the checked-out one; local records the current. */
function pickBranch(refs: ReadonlyArray<VcsRef>, workspaceMode: "local" | "worktree") {
  const current = refs.find((ref) => ref.current && !ref.isRemote)?.name ?? null;
  if (workspaceMode === "local") return current;
  return refs.find((ref) => ref.isDefault)?.name ?? current;
}

function waitForCreationOutcome(threadKey: string): Promise<PendingThreadCreationOutcome | null> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      unsubscribe?.();
      resolve(null);
    }, DELIVERY_WAIT_MS);
    const check = (outcomes: Readonly<Record<string, PendingThreadCreationOutcome>>) => {
      const outcome = outcomes[threadKey];
      if (!outcome) return;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(outcome);
    };
    unsubscribe = appAtomRegistry.subscribe(pendingThreadCreationOutcomesAtom, check);
    check(appAtomRegistry.get(pendingThreadCreationOutcomesAtom));
  });
}
