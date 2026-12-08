import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import { isDirectPushBuild } from "./directPush";
import { forkAgentActivityAggregate } from "./forkAgentActivityAggregate";

/** Shell rows change with every streamed tick; the widget only needs settled state. */
const PUBLISH_DEBOUNCE_MS = 2_000;

function readAggregate() {
  const projectTitles = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  return forkAgentActivityAggregate({
    shells: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
    projectTitles,
    nowMs: Date.now(),
  });
}

/** Fork builds only: keeps the AgentActivity widget current while the app runs. */
export function installForkAgentActivityWidget(): () => void {
  if (!isDirectPushBuild()) return () => {};
  let published = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const publish = () => {
    timer = null;
    const aggregate = readAggregate();
    // updatedAt moves on every tick; only a visible change repaints the widget.
    const visible = JSON.stringify(aggregate?.activities.map(({ updatedAt: _, ...row }) => row));
    if (visible === published) return;
    published = visible;
    publishAgentActivityWidget({ kind: "snapshot", aggregate }).catch((error: unknown) => {
      console.warn("[agent-widget] publish failed", error);
    });
  };
  const schedule = () => {
    timer ??= setTimeout(publish, PUBLISH_DEBOUNCE_MS);
  };
  publish();
  const unsubscribers = [
    appAtomRegistry.subscribe(environmentThreadShells.navigationThreadShellsAtom, schedule),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, schedule),
  ];
  return () => {
    if (timer) clearTimeout(timer);
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
