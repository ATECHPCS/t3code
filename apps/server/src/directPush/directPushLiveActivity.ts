// Fork-only (ATECHPCS): ports the hosted relay's Live Activity aggregate and update rules
// (infra/relay/src/agentActivity/agentActivityAggregate.ts, agentActivityPayloads.ts,
// ApnsDeliveries.ts, ApnsClient.ts) to one server's own threads.
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import type { ThreadId } from "@t3tools/contracts";

import type { DirectPushRequest } from "./directPushRequests.ts";

/** The app's `createLiveActivity("AgentActivity", …)` name; ActivityKit content-state is `{ name, props }`. */
const LIVE_ACTIVITY_NAME = "AgentActivity";
const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
// Without final content the card freezes at its last state; dismiss it promptly.
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;
const MIN_UPDATE_INTERVAL_MS = 15_000;
/** Repaint an unchanged card well inside its stale date, or iOS marks a steady run "Out of date". */
export const LIVE_ACTIVITY_KEEPALIVE_MS = 4 * 60 * 1_000;
const TERMINAL_DISPLAY_TTL_MS = 15 * 60 * 1_000;
// Threads whose server died never report a terminal state; expire them so the count cannot stick.
const RUNNING_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
// Banners render five rows; the expanded Dynamic Island shows the top three.
const MAX_ACTIVITY_ROWS = 5;
const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
// APNs rejects a Live Activity payload over 4 KB; the props travel as an escaped JSON string.
const MAX_ENCODED_PROPS_BYTES = 3_200;

/** Fork additions are optional so older app builds, which ignore unknown props, keep working. */
export type LiveActivityRow = RelayAgentActivityAggregateRow & {
  readonly approvalRequestId?: string;
  /** The thread that owns the request; a waiting subagent's own thread, not the row's. */
  readonly approvalThreadId?: string;
  readonly approvalSummary?: string;
};
export type LiveActivityAggregate = Omit<RelayAgentActivityAggregateState, "activities"> & {
  readonly activities: ReadonlyArray<LiveActivityRow>;
};

const isTerminal = (state: RelayAgentActivityState) =>
  state.phase === "completed" || state.phase === "failed";

function statusForPhase(phase: RelayAgentActivityState["phase"]): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function phasePriority(phase: RelayAgentActivityState["phase"]): number {
  if (phase === "waiting_for_approval" || phase === "waiting_for_input") return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

function isExpired(state: RelayAgentActivityState, nowMs: number): boolean {
  const updatedAtMs = Date.parse(state.updatedAt);
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_ROW_TTL_MS
      : WAITING_ROW_TTL_MS;
  return !Number.isFinite(updatedAtMs) || nowMs > updatedAtMs + ttlMs;
}

function isRecentTerminal(state: RelayAgentActivityState, nowMs: number): boolean {
  const updatedAtMs = Date.parse(state.updatedAt);
  return (
    isTerminal(state) &&
    Number.isFinite(updatedAtMs) &&
    nowMs - updatedAtMs <= TERMINAL_DISPLAY_TTL_MS
  );
}

function truncate(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : `${trimmed.slice(0, maxLength - 3).trimEnd()}...`;
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return truncate(trimmed, MAX_DEEP_LINK_LENGTH);
}

function aggregateRow(
  state: RelayAgentActivityState,
  request: DirectPushRequest | undefined,
): LiveActivityRow {
  const approval =
    state.phase === "waiting_for_approval" && request?.kind === "approval" ? request : null;
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: truncate(state.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncate(state.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncate(state.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    phase: state.phase,
    status: truncate(statusForPhase(state.phase), MAX_STATUS_TEXT_LENGTH),
    updatedAt: state.updatedAt,
    deepLink: sanitizeDeepLink(state.deepLink),
    ...(approval
      ? {
          approvalRequestId: approval.approvalRequestId,
          approvalThreadId: approval.threadId,
          approvalSummary: truncate(approval.approvalSummary, MAX_SUMMARY_TEXT_LENGTH),
        }
      : {}),
  };
}

const encodedPropsBytes = (aggregate: LiveActivityAggregate) =>
  new TextEncoder().encode(JSON.stringify(JSON.stringify(aggregate))).length;

// Summaries go first when the card would not fit; the ids still let a button answer.
function withinPayloadBudget(aggregate: LiveActivityAggregate): LiveActivityAggregate {
  if (encodedPropsBytes(aggregate) <= MAX_ENCODED_PROPS_BYTES) return aggregate;
  return {
    ...aggregate,
    activities: aggregate.activities.map(({ approvalSummary: _dropped, ...row }) => row),
  };
}

const newestFirst = (a: RelayAgentActivityState, b: RelayAgentActivityState) =>
  b.updatedAt.localeCompare(a.updatedAt);

/** The card's content for this server's threads, or null when nothing is worth showing. */
export function makeLiveActivityAggregate(input: {
  readonly states: ReadonlyArray<RelayAgentActivityState>;
  readonly requests?: ReadonlyMap<ThreadId, DirectPushRequest>;
  readonly nowMs: number;
}): LiveActivityAggregate | null {
  const row = (state: RelayAgentActivityState) =>
    aggregateRow(state, input.requests?.get(state.threadId));
  const active = input.states.filter(
    (state) => !isTerminal(state) && !isExpired(state, input.nowMs),
  );
  const recentTerminal = input.states
    .filter((state) => isRecentTerminal(state, input.nowMs))
    .toSorted(newestFirst);
  if (active.length === 0) {
    const newest = recentTerminal[0];
    if (!newest) return null;
    return {
      title: "T3 Code",
      subtitle: newest.phase === "failed" ? "Agent work failed" : "Agent work completed",
      activeCount: 0,
      updatedAt: newest.updatedAt,
      activities: recentTerminal.slice(0, MAX_ACTIVITY_ROWS).map(row),
    };
  }
  const displayed = [
    ...active.toSorted((a, b) => phasePriority(a.phase) - phasePriority(b.phase)),
    ...recentTerminal,
  ].slice(0, MAX_ACTIVITY_ROWS);
  return withinPayloadBudget({
    title: "T3 Code",
    subtitle: "Agent work in progress",
    activeCount: active.length,
    updatedAt: [...active, ...recentTerminal].toSorted(newestFirst)[0]!.updatedAt,
    activities: displayed.map(row),
  });
}

const needsAttention = (aggregate: LiveActivityAggregate) =>
  aggregate.activities.some(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  );

const rowPhases = (aggregate: LiveActivityAggregate) =>
  aggregate.activities.map((row) => `${row.environmentId}/${row.threadId}:${row.phase}`).join("\n");

/** What this server last painted on the device's current activity token. */
export interface LiveActivityDelivered {
  readonly aggregate: LiveActivityAggregate;
  readonly deliveredAtMs: number;
}

export type LiveActivityDecision =
  | { readonly kind: "start"; readonly aggregate: LiveActivityAggregate }
  | { readonly kind: "update"; readonly aggregate: LiveActivityAggregate; readonly urgent: boolean }
  | { readonly kind: "end"; readonly aggregate: LiveActivityAggregate | null };

/**
 * One device's next Live Activity push, or null for none. A server only updates a card with
 * active work and only ends a card it painted, so a second connected server with nothing to show
 * leaves another server's card alone.
 */
export function chooseLiveActivityDelivery(input: {
  readonly enabled: boolean;
  readonly aggregate: LiveActivityAggregate | null;
  readonly delivered: LiveActivityDelivered | null;
  readonly nowMs: number;
}): LiveActivityDecision | null {
  const { aggregate, delivered } = input;
  if (!input.enabled) return { kind: "end", aggregate: null };
  if (aggregate === null) return delivered ? { kind: "end", aggregate: null } : null;
  if (aggregate.activeCount === 0) return delivered ? { kind: "end", aggregate } : null;
  if (delivered === null) return { kind: "update", aggregate, urgent: true };
  const previous = delivered.aggregate;
  if (JSON.stringify(previous) === JSON.stringify(aggregate)) {
    return input.nowMs - delivered.deliveredAtMs >= LIVE_ACTIVITY_KEEPALIVE_MS
      ? { kind: "update", aggregate, urgent: false }
      : null;
  }
  // Count and phase changes may be the last update until the next transition; never throttle them.
  const transition =
    previous.activeCount !== aggregate.activeCount || rowPhases(previous) !== rowPhases(aggregate);
  if (transition || needsAttention(aggregate)) {
    return { kind: "update", aggregate, urgent: transition };
  }
  return input.nowMs - delivered.deliveredAtMs >= MIN_UPDATE_INTERVAL_MS
    ? { kind: "update", aggregate, urgent: false }
    : null;
}

const MIN_START_INTERVAL_MS = 10 * 60 * 1_000;

/**
 * Whether to start a card on a device with no update token. One start per stretch of active
 * work, at most one per ten minutes: until the app hands over the new card's update token the
 * server cannot see or end it, so a flapping thread must not stack cards.
 */
export function shouldPushToStart(input: {
  readonly enabled: boolean;
  readonly aggregate: LiveActivityAggregate | null;
  /** False after a start, until the device's work has stopped. */
  readonly armed: boolean;
  readonly lastStartAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  return (
    input.enabled &&
    input.armed &&
    input.aggregate !== null &&
    input.aggregate.activeCount > 0 &&
    (input.lastStartAtMs === null || input.nowMs - input.lastStartAtMs >= MIN_START_INTERVAL_MS)
  );
}

/** The `liveactivity` APNs body; content-state matches expo-widgets' `ContentState(name, props)`. */
export function liveActivityPayload(input: {
  readonly decision: LiveActivityDecision;
  readonly nowSeconds: number;
}) {
  const timestamp = input.nowSeconds;
  const contentState = (aggregate: LiveActivityAggregate) => ({
    name: LIVE_ACTIVITY_NAME,
    props: JSON.stringify(aggregate),
  });
  const { decision } = input;
  if (decision.kind === "start") {
    return {
      aps: {
        timestamp,
        event: "start",
        "content-state": contentState(decision.aggregate),
        "stale-date": timestamp + STALE_AFTER_SECONDS,
        // expo-widgets' ActivityAttributes struct; its only field, `url`, is optional.
        "attributes-type": "LiveActivityAttributes",
        attributes: {},
        // iOS requires an alert to start a card; no sound, so it lights the screen quietly.
        alert: { title: "T3 Code", body: "Agent work started" },
      },
    };
  }
  if (decision.kind === "end") {
    return {
      aps: {
        timestamp,
        event: "end",
        ...(decision.aggregate ? { "content-state": contentState(decision.aggregate) } : {}),
        "dismissal-date":
          timestamp +
          (decision.aggregate ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
      },
    };
  }
  return {
    aps: {
      timestamp,
      event: "update",
      "content-state": contentState(decision.aggregate),
      "stale-date": timestamp + STALE_AFTER_SECONDS,
    },
  };
}

export const liveActivityPriority = (decision: LiveActivityDecision): "5" | "10" =>
  decision.kind !== "update" || decision.urgent ? "10" : "5";
