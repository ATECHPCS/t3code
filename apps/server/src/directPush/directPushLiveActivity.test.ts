import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";

import {
  chooseLiveActivityDelivery,
  type LiveActivityAggregate,
  liveActivityPayload,
  liveActivityPriority,
  makeLiveActivityAggregate,
  shouldPushToStart,
} from "./directPushLiveActivity.ts";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");

function state(
  thread: string,
  phase: RelayAgentActivityState["phase"],
  updatedAt = "2026-12-07T11:59:30.000Z",
): RelayAgentActivityState {
  return {
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make(thread),
    projectTitle: "Project",
    threadTitle: `Thread ${thread}`,
    phase,
    headline: "headline",
    modelTitle: "model",
    updatedAt,
    deepLink: `/threads/env/${thread}`,
  };
}

const aggregateOf = (...states: Array<RelayAgentActivityState>) =>
  makeLiveActivityAggregate({ states, nowMs: NOW_MS });

describe("makeLiveActivityAggregate", () => {
  it("is null with nothing to show", () => {
    assert.isNull(aggregateOf());
    // Terminal rows older than 15 minutes are gone.
    assert.isNull(aggregateOf(state("a", "completed", "2026-12-07T11:44:00.000Z")));
  });

  it("counts active work and puts threads needing attention first", () => {
    const aggregate = aggregateOf(
      state("a", "running", "2026-12-07T11:59:00.000Z"),
      state("b", "waiting_for_approval", "2026-12-07T11:58:00.000Z"),
      state("c", "completed", "2026-12-07T11:59:50.000Z"),
    );
    assert.deepStrictEqual(
      aggregate && {
        subtitle: aggregate.subtitle,
        activeCount: aggregate.activeCount,
        updatedAt: aggregate.updatedAt,
        rows: aggregate.activities.map((row) => [row.threadId, row.status]),
      },
      {
        subtitle: "Agent work in progress",
        activeCount: 2,
        updatedAt: "2026-12-07T11:59:50.000Z",
        rows: [
          ["b", "Approval"],
          ["a", "Working"],
          ["c", "Done"],
        ],
      },
    );
  });

  it("summarizes finished work when nothing is active", () => {
    const aggregate = aggregateOf(
      state("a", "completed", "2026-12-07T11:58:00.000Z"),
      state("b", "failed", "2026-12-07T11:59:00.000Z"),
    );
    assert.equal(aggregate?.activeCount, 0);
    assert.equal(aggregate?.subtitle, "Agent work failed");
    assert.deepStrictEqual(
      aggregate?.activities.map((row) => row.threadId),
      ["b", "a"],
    );
  });

  it("expires running rows after two hours", () => {
    assert.isNull(aggregateOf(state("a", "running", "2026-12-07T09:59:00.000Z")));
  });
});

describe("Live Activity approval rows", () => {
  const approval = {
    kind: "approval" as const,
    threadId: ThreadId.make("child"),
    approvalRequestId: RuntimeRequestId.make("req-1"),
    approvalSummary: "pnpm test",
  };

  it("adds the approval to a row waiting for it", () => {
    const aggregate = makeLiveActivityAggregate({
      states: [state("a", "waiting_for_approval"), state("b", "running")],
      requests: new Map([
        [ThreadId.make("a"), approval],
        [ThreadId.make("b"), approval],
      ]),
      nowMs: NOW_MS,
    });
    const [waiting, running] = aggregate?.activities ?? [];
    assert.equal(waiting?.approvalRequestId, "req-1");
    assert.equal(waiting?.approvalThreadId, "child");
    assert.equal(waiting?.approvalSummary, "pnpm test");
    assert.isUndefined(running?.approvalRequestId);
  });

  it("drops summaries before the payload outgrows APNs' limit", () => {
    const states = ["a", "b", "c", "d", "e"].map((thread) => state(thread, "waiting_for_approval"));
    const aggregate = makeLiveActivityAggregate({
      states: states.map((entry) => ({
        ...entry,
        threadTitle: "t".repeat(120),
        projectTitle: "p".repeat(120),
      })),
      requests: new Map(
        states.map((entry) => [entry.threadId, { ...approval, approvalSummary: "s".repeat(200) }]),
      ),
      nowMs: NOW_MS,
    })!;
    assert.isTrue(aggregate.activities.every((row) => row.approvalSummary === undefined));
    assert.isTrue(aggregate.activities.every((row) => row.approvalRequestId === "req-1"));
    const payload = liveActivityPayload({
      decision: { kind: "update", aggregate, urgent: true },
      nowSeconds: NOW_MS / 1_000,
    });
    assert.isBelow(new TextEncoder().encode(JSON.stringify(payload)).length, 4_096);
  });
});

describe("chooseLiveActivityDelivery", () => {
  const running = aggregateOf(state("a", "running"))!;
  const choose = (input: {
    readonly aggregate: LiveActivityAggregate | null;
    readonly delivered?: LiveActivityAggregate;
    readonly deliveredAtMs?: number;
    readonly enabled?: boolean;
  }) =>
    chooseLiveActivityDelivery({
      enabled: input.enabled ?? true,
      aggregate: input.aggregate,
      delivered: input.delivered
        ? { aggregate: input.delivered, deliveredAtMs: input.deliveredAtMs ?? NOW_MS }
        : null,
      nowMs: NOW_MS,
    });

  it("paints a fresh token with active work", () => {
    assert.deepStrictEqual(choose({ aggregate: running }), {
      kind: "update",
      aggregate: running,
      urgent: true,
    });
  });

  it("leaves a card it never painted alone", () => {
    assert.isNull(choose({ aggregate: null }));
    assert.isNull(choose({ aggregate: aggregateOf(state("a", "completed")) }));
  });

  it("ends a painted card when work finishes or disappears", () => {
    const done = aggregateOf(state("a", "completed"))!;
    assert.deepStrictEqual(choose({ aggregate: done, delivered: running }), {
      kind: "end",
      aggregate: done,
    });
    assert.deepStrictEqual(choose({ aggregate: null, delivered: running }), {
      kind: "end",
      aggregate: null,
    });
  });

  it("ends any card when Live Activities are turned off", () => {
    assert.deepStrictEqual(choose({ aggregate: running, enabled: false }), {
      kind: "end",
      aggregate: null,
    });
  });

  it("sends phase changes at once and throttles other changes", () => {
    const waiting = aggregateOf(state("a", "waiting_for_input"))!;
    assert.deepStrictEqual(choose({ aggregate: waiting, delivered: running }), {
      kind: "update",
      aggregate: waiting,
      urgent: true,
    });
    assert.isNull(choose({ aggregate: running, delivered: running }));
    const later = aggregateOf(state("a", "running", "2026-12-07T11:59:55.000Z"))!;
    assert.isNull(choose({ aggregate: later, delivered: running, deliveredAtMs: NOW_MS - 5_000 }));
    assert.deepStrictEqual(
      choose({ aggregate: later, delivered: running, deliveredAtMs: NOW_MS - 15_000 }),
      { kind: "update", aggregate: later, urgent: false },
    );
  });

  it("repaints an unchanged card before iOS marks it out of date", () => {
    assert.isNull(
      choose({ aggregate: running, delivered: running, deliveredAtMs: NOW_MS - 60_000 }),
    );
    assert.deepStrictEqual(
      choose({ aggregate: running, delivered: running, deliveredAtMs: NOW_MS - 4 * 60_000 }),
      { kind: "update", aggregate: running, urgent: false },
    );
  });
});

describe("liveActivityPayload", () => {
  const running = aggregateOf(state("a", "running"))!;
  const nowSeconds = NOW_MS / 1_000;

  it("updates with the app's content-state and a stale date", () => {
    const decision = { kind: "update", aggregate: running, urgent: false } as const;
    assert.deepStrictEqual(liveActivityPayload({ decision, nowSeconds }), {
      aps: {
        timestamp: nowSeconds,
        event: "update",
        "content-state": { name: "AgentActivity", props: JSON.stringify(running) },
        "stale-date": nowSeconds + 600,
      },
    });
    assert.equal(liveActivityPriority(decision), "5");
    assert.equal(liveActivityPriority({ ...decision, urgent: true }), "10");
  });

  it("ends with final content for five minutes, or without it for fifteen seconds", () => {
    assert.deepStrictEqual(
      liveActivityPayload({ decision: { kind: "end", aggregate: running }, nowSeconds }),
      {
        aps: {
          timestamp: nowSeconds,
          event: "end",
          "content-state": { name: "AgentActivity", props: JSON.stringify(running) },
          "dismissal-date": nowSeconds + 300,
        },
      },
    );
    assert.deepStrictEqual(
      liveActivityPayload({ decision: { kind: "end", aggregate: null }, nowSeconds }),
      { aps: { timestamp: nowSeconds, event: "end", "dismissal-date": nowSeconds + 15 } },
    );
  });
});

describe("push-to-start", () => {
  const running = aggregateOf(state("a", "running"))!;
  const start = (overrides: Partial<Parameters<typeof shouldPushToStart>[0]> = {}) =>
    shouldPushToStart({
      enabled: true,
      aggregate: running,
      armed: true,
      lastStartAtMs: null,
      nowMs: NOW_MS,
      ...overrides,
    });

  it("starts a card once active work appears", () => {
    assert.isTrue(start());
    assert.isTrue(start({ lastStartAtMs: NOW_MS - 10 * 60 * 1_000 }));
  });

  it("does not start without active work, when off, twice per stretch, or within ten minutes", () => {
    assert.isFalse(start({ aggregate: null }));
    assert.isFalse(start({ aggregate: aggregateOf(state("a", "completed")) }));
    assert.isFalse(start({ enabled: false }));
    assert.isFalse(start({ armed: false }));
    assert.isFalse(start({ lastStartAtMs: NOW_MS - 9 * 60 * 1_000 }));
  });

  it("sends a quiet start with the app's attributes type", () => {
    const decision = { kind: "start", aggregate: running } as const;
    const nowSeconds = NOW_MS / 1_000;
    assert.deepStrictEqual(liveActivityPayload({ decision, nowSeconds }), {
      aps: {
        timestamp: nowSeconds,
        event: "start",
        "content-state": { name: "AgentActivity", props: JSON.stringify(running) },
        "stale-date": nowSeconds + 600,
        "attributes-type": "LiveActivityAttributes",
        attributes: {},
        alert: { title: "T3 Code", body: "Agent work started" },
      },
    });
    assert.equal(liveActivityPriority(decision), "10");
  });
});
