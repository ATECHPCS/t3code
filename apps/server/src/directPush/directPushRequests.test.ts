import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { directPushRequestFrom } from "./directPushRequests.ts";

const THREAD = ThreadId.make("child");
const REQUEST_ID = RuntimeRequestId.make("req-1");
const NOW = DateTime.makeUnsafe("2026-12-07T12:00:00.000Z");

function request(
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest {
  return {
    id: REQUEST_ID,
    nodeId: NodeId.make("node"),
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
    createdAt: NOW,
    resolvedAt: null,
    ...overrides,
  };
}

const itemBase = {
  id: TurnItemId.make("item"),
  threadId: THREAD,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "waiting",
  title: null,
  startedAt: NOW,
  completedAt: null,
  updatedAt: NOW,
} as const;

const approvalItem = (prompt?: string): OrchestrationV2TurnItem => ({
  ...itemBase,
  type: "approval_request",
  requestId: REQUEST_ID,
  requestKind: "command",
  ...(prompt === undefined ? {} : { prompt }),
});

const question = (text: string, labels: ReadonlyArray<string>, multiSelect?: boolean) => ({
  id: text,
  header: "Pick",
  question: text,
  options: labels.map((label) => ({ label, description: `${label} option` })),
  ...(multiSelect === undefined ? {} : { multiSelect }),
});

const inputItem = (
  questions: ReadonlyArray<ReturnType<typeof question>>,
): OrchestrationV2TurnItem => ({
  ...itemBase,
  type: "user_input_request",
  requestId: REQUEST_ID,
  questions,
});

describe("directPushRequestFrom", () => {
  it("summarizes an approval from its card's prompt on one line", () => {
    assert.deepStrictEqual(
      directPushRequestFrom({
        threadId: THREAD,
        request: request(),
        item: approvalItem("pnpm   test\n--run"),
      }),
      {
        kind: "approval",
        threadId: THREAD,
        approvalRequestId: REQUEST_ID,
        approvalSummary: "pnpm test --run",
      },
    );
  });

  it("falls back to the request kind and caps the summary at 200 characters", () => {
    const fallback = directPushRequestFrom({
      threadId: THREAD,
      request: request(),
      item: undefined,
    });
    assert.equal(fallback?.kind === "approval" ? fallback.approvalSummary : null, "Run a command");
    const long = directPushRequestFrom({
      threadId: THREAD,
      request: request(),
      item: approvalItem("x".repeat(500)),
    });
    assert.equal(long?.kind === "approval" ? long.approvalSummary.length : null, 200);
  });

  it("gives a single question's option labels", () => {
    assert.deepStrictEqual(
      directPushRequestFrom({
        threadId: THREAD,
        request: request({ kind: "user_input" }),
        item: inputItem([question("Which database?", ["Postgres", "SQLite"])]),
      }),
      {
        kind: "input",
        threadId: THREAD,
        requestId: REQUEST_ID,
        question: "Which database?",
        options: ["Postgres", "SQLite"],
      },
    );
  });

  it("offers no one-tap options for several or multi-select questions", () => {
    const several = directPushRequestFrom({
      threadId: THREAD,
      request: request({ kind: "user_input" }),
      item: inputItem([question("First?", ["A"]), question("Second?", ["B"])]),
    });
    assert.deepStrictEqual(several?.kind === "input" ? [several.question, several.options] : null, [
      "First? (+1 more)",
      [],
    ]);
    const multi = directPushRequestFrom({
      threadId: THREAD,
      request: request({ kind: "user_input" }),
      item: inputItem([question("Which?", ["A", "B"], true)]),
    });
    assert.deepStrictEqual(multi?.kind === "input" ? multi.options : null, []);
  });

  it("skips requests a button cannot answer", () => {
    assert.isNull(
      directPushRequestFrom({
        threadId: THREAD,
        request: request({ status: "resolved" }),
        item: undefined,
      }),
    );
    assert.isNull(
      directPushRequestFrom({
        threadId: THREAD,
        request: request({ responseCapability: { type: "message" } }),
        item: undefined,
      }),
    );
    assert.isNull(
      directPushRequestFrom({
        threadId: THREAD,
        request: request({ kind: "user_input" }),
        item: undefined,
      }),
    );
    assert.isNull(directPushRequestFrom({ threadId: THREAD, request: undefined, item: undefined }));
  });
});
