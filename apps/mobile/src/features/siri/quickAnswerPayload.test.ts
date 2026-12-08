import { describe, expect, it } from "vite-plus/test";
import type * as Notifications from "expo-notifications";

import { approvalReviewFromResponse, approvalReviewFromUrl } from "./quickAnswerPayload";

function response(actionIdentifier: string, data: Record<string, unknown>) {
  return {
    actionIdentifier,
    notification: { request: { identifier: "n1", content: { data } } },
  } as unknown as Notifications.NotificationResponse;
}

describe("approvalReviewFromResponse", () => {
  it("reads the thread that owns the approval from Review and approve", () => {
    expect(
      approvalReviewFromResponse(
        response("t3.approve", {
          environmentId: "env 1",
          threadId: "thread/child",
          approvalRequestId: "req-1",
        }),
      ),
    ).toEqual({
      target: { environmentId: "env 1", threadId: "thread/child" },
      requestId: "req-1",
    });
  });

  it("ignores other actions and payloads without a thread", () => {
    expect(
      approvalReviewFromResponse(response("t3.deny", { environmentId: "e", threadId: "t" })),
    ).toBeNull();
    expect(approvalReviewFromResponse(response("t3.approve", { environmentId: "e" }))).toBeNull();
  });
});

describe("approvalReviewFromUrl", () => {
  it("reads the Live Activity's Approve link", () => {
    expect(approvalReviewFromUrl("t3code://threads/env%201/thread%2F1?t3approve=req%3A1")).toEqual({
      target: { environmentId: "env 1", threadId: "thread/1" },
      requestId: "req:1",
    });
  });

  it("targets the thread that owns the approval, not the row's top-level thread", () => {
    expect(
      approvalReviewFromUrl(
        "t3code://threads/env/parent?t3approve=req-1&t3approveThread=child%2F1",
      ),
    ).toEqual({ target: { environmentId: "env", threadId: "child/1" }, requestId: "req-1" });
  });

  it("ignores thread links without an approval", () => {
    expect(approvalReviewFromUrl("t3code://threads/env/thread")).toBeNull();
    expect(approvalReviewFromUrl("t3code://threads/env/thread?prompt=hi")).toBeNull();
  });
});
