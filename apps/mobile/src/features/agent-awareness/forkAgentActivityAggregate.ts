import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
} from "@t3tools/contracts/relay";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

// Fork builds have no T3 Connect, which feeds the AgentActivity home-screen widget upstream, so
// the app paints it from its own thread rows, as the server's direct-push Live Activity does.
// iOS 26 also shows this widget (systemSmall) in CarPlay's widget panel.

const MAX_ROWS = 5;
/** A finished thread stays on the widget this long, like the server's Live Activity. */
const FINISHED_ROW_MS = 30 * 60_000;

type Phase = RelayAgentActivityAggregateRow["phase"];

function phaseOf(shell: EnvironmentThreadShell, nowMs: number): Phase | null {
  switch (resolveThreadListRowStatus(shell)) {
    case "approval":
      return "waiting_for_approval";
    case "input":
      return "waiting_for_input";
    case "preparing":
      return "starting";
    case "working":
    case "waiting":
      return "running";
    case "failed":
      return "failed";
    case "ready": {
      const completedAt = Date.parse(shell.latestRun?.completedAt ?? "");
      return hasUnseenCompletion(shell) && nowMs - completedAt <= FINISHED_ROW_MS
        ? "completed"
        : null;
    }
    default:
      return null;
  }
}

const priority = (phase: Phase) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input"
    ? 0
    : phase === "failed"
      ? 1
      : phase === "starting" || phase === "running"
        ? 2
        : 3;

const isTerminal = (phase: Phase) => phase === "completed" || phase === "failed";

/** The widget's snapshot for these threads, or null when nothing is worth showing. */
export function forkAgentActivityAggregate(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly nowMs: number;
  readonly resolve?: MessageResolver;
}): RelayAgentActivityAggregateState | null {
  const resolve = input.resolve ?? m;
  const status: Record<Phase, string> = {
    waiting_for_approval: resolve(msg({ context: "agent waits for an approval" })`Approval`),
    waiting_for_input: resolve(msg({ context: "agent waits for user input" })`Input`),
    completed: resolve(msg({ context: "agent work status" })`Done`),
    failed: resolve(msg({ context: "agent work status" })`Failed`),
    starting: resolve(msg({ context: "agent work status" })`Starting`),
    running: resolve(msg({ context: "agent work status" })`Working`),
    stale: resolve(msg("Out of date")),
  };
  const rows: RelayAgentActivityAggregateRow[] = [];
  for (const shell of input.shells) {
    if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
    const phase = phaseOf(shell, input.nowMs);
    if (phase === null) continue;
    rows.push({
      environmentId: shell.environmentId,
      threadId: shell.id,
      projectTitle:
        input.projectTitles.get(`${shell.environmentId}/${shell.projectId}`) ?? "T3 Code",
      threadTitle: shell.title.trim() || resolve(msg("Untitled thread")),
      modelTitle: shell.modelSelection.model,
      phase,
      status: status[phase],
      updatedAt: shell.updatedAt,
      deepLink: `/threads/${encodeURIComponent(shell.environmentId)}/${encodeURIComponent(shell.id)}`,
    });
  }
  if (rows.length === 0) return null;
  const activeCount = rows.filter((row) => !isTerminal(row.phase)).length;
  // Hermes ships no Array.prototype.toSorted.
  const ordered = [...rows].sort(
    (a, b) => priority(a.phase) - priority(b.phase) || b.updatedAt.localeCompare(a.updatedAt),
  );
  return {
    title: "T3 Code",
    subtitle:
      activeCount > 0
        ? resolve(msg("Agent work in progress"))
        : ordered.some((row) => row.phase === "failed")
          ? resolve(msg("Agent work failed"))
          : resolve(msg("Agent work completed")),
    activeCount,
    updatedAt: rows.reduce(
      (newest, row) => (row.updatedAt > newest ? row.updatedAt : newest),
      rows[0]!.updatedAt,
    ),
    activities: ordered.slice(0, MAX_ROWS),
  };
}
