import { AppState } from "react-native";

import { m } from "../../i18n/messages";
import { loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells } from "../../state/threads";
import { agentActivityText } from "../../widgets/agentActivityWidgetTimeline";
import { getAgentLiveActivities, startAgentLiveActivity } from "./agentLiveActivity";
import { isDirectPushBuild, syncDirectPushRegistration } from "./directPush";
import { forkAgentActivityAggregate } from "./forkAgentActivityAggregate";

// Fork builds have no relay snapshot to prime the Agent card from, so the app starts it from its
// own thread rows while in the foreground (ActivityKit only starts cards there), then hands the
// card's update token to every connected server, which keeps it current and ends it.

const STALE_AFTER_MS = 10 * 60_000;
/** Rows tick while agents stream; priming waits for them to settle. */
const PRIME_DEBOUNCE_MS = 1_500;

const shellsAtom = environmentThreadShells.navigationThreadShellsAtom;

function readAggregate() {
  const projectTitles = new Map(
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  return forkAgentActivityAggregate({
    shells: appAtomRegistry.get(shellsAtom),
    projectTitles,
    nowMs: Date.now(),
  });
}

const activeKeys = (aggregate: ReturnType<typeof readAggregate>) =>
  new Set(
    (aggregate?.activities ?? [])
      .filter((row) => row.phase !== "completed" && row.phase !== "failed")
      .map((row) => `${row.environmentId}/${row.threadId}`),
  );

let priming = false;

/** Starts the Agent card when agents are at work and none is showing; never a second one. */
async function primeLiveActivity(): Promise<void> {
  if (priming || AppState.currentState !== "active") return;
  priming = true;
  try {
    if (getAgentLiveActivities().length > 0) return;
    const preferences = await loadPreferences().catch(() => null);
    if (preferences?.liveActivitiesEnabled === false) return;
    const aggregate = readAggregate();
    if (!aggregate || aggregate.activeCount === 0) return;
    // The preference read yields; a send from the composer may have armed a card meanwhile.
    if (getAgentLiveActivities().length > 0 || AppState.currentState !== "active") return;
    const activity = startAgentLiveActivity(
      {
        text: agentActivityText(Math.max(aggregate.activeCount, aggregate.activities.length), m),
        title: aggregate.title,
        subtitle: aggregate.subtitle,
        activeCount: aggregate.activeCount,
        updatedAt: aggregate.updatedAt,
        activities: aggregate.activities,
      },
      new Date(Date.now() + STALE_AFTER_MS),
    );
    // Registers the new card's update token (and observes its rotations) with every server.
    if (activity) void syncDirectPushRegistration();
  } catch (error) {
    console.warn("[live-activity] priming failed", error);
  } finally {
    priming = false;
  }
}

/**
 * Fork builds only. Primes on launch and each return to the foreground, and while foregrounded
 * when a thread newly becomes active, so a card the user dismissed comes back only for new work.
 */
export function installForkLiveActivityPriming(): () => void {
  if (!isDirectPushBuild()) return () => {};
  let known = activeKeys(readAggregate());
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onRows = () => {
    timer = null;
    const current = activeKeys(readAggregate());
    const started = [...current].some((key) => !known.has(key));
    known = current;
    if (started) void primeLiveActivity();
  };
  void primeLiveActivity();
  const unsubscribe = appAtomRegistry.subscribe(shellsAtom, () => {
    timer ??= setTimeout(onRows, PRIME_DEBOUNCE_MS);
  });
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    known = activeKeys(readAggregate());
    void primeLiveActivity();
  });
  return () => {
    if (timer) clearTimeout(timer);
    unsubscribe();
    appStateSubscription.remove();
  };
}
