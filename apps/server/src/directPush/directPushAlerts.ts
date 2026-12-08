// Mirrors the hosted relay's alert rules (infra/relay/src/agentActivity/agentActivityAlerts.ts)
// for one thread, so a direct-push device buzzes when a relay-linked one would.
import type { DirectPushPreferences } from "@t3tools/contracts";
import type { RelayAgentActivityState, RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";

const TERMINAL_ALERT_FRESHNESS_MS = 2 * 60 * 1_000;

export type DirectPushAlertPhase =
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed";
type AlertPhase = DirectPushAlertPhase;

export interface DirectPushAlert {
  readonly phase: AlertPhase;
  readonly title: string;
  readonly body: string;
}

const isAttention = (phase: RelayAgentAwarenessPhase | null | undefined) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";

const isTerminal = (phase: RelayAgentAwarenessPhase | null | undefined) =>
  phase === "completed" || phase === "failed";

const STATUS: Record<AlertPhase, string> = {
  waiting_for_approval: "Approval",
  waiting_for_input: "Input",
  completed: "Done",
  failed: "Failed",
};

/**
 * `previousPhase` is `undefined` before the thread's first observation since startup (no
 * baseline: never alert) and `null` when it was observed with no projected state.
 */
export function directPushAlertFor(input: {
  readonly previousPhase: RelayAgentAwarenessPhase | null | undefined;
  readonly state: RelayAgentActivityState | null;
  readonly nowMs: number;
}): DirectPushAlert | null {
  const { previousPhase, state } = input;
  if (previousPhase === undefined || state === null) return null;
  const alert = (phase: AlertPhase): DirectPushAlert => ({
    phase,
    title: state.threadTitle,
    body: `${STATUS[phase]}: ${state.projectTitle}`,
  });
  switch (state.phase) {
    case "waiting_for_approval":
    case "waiting_for_input":
      return isAttention(previousPhase) ? null : alert(state.phase);
    case "completed":
    case "failed":
      // The relay only alerts a terminal row it saw before as a live, non-terminal row.
      if (previousPhase === null || isTerminal(previousPhase)) return null;
      return input.nowMs - Date.parse(state.updatedAt) <= TERMINAL_ALERT_FRESHNESS_MS
        ? alert(state.phase)
        : null;
    default:
      return null;
  }
}

export function deviceWantsAlert(preferences: DirectPushPreferences, phase: AlertPhase): boolean {
  if (!preferences.notificationsEnabled) return false;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
  }
}
