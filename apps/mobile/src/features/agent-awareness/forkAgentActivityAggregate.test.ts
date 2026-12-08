import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";

import { makeThreadShellFixture } from "../../test-fixtures";
import { forkAgentActivityAggregate } from "./forkAgentActivityAggregate";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const projectTitles = new Map([[`${environmentId}/${projectId}`, "t3code"]]);
const now = Date.parse("2026-12-07T12:00:00.000Z");
const running = {
  status: "running" as const,
  activeRunId: RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-12-07T11:59:00.000Z",
};

function shell(
  id: string,
  updatedAt: string,
  overrides: Parameters<typeof makeThreadShellFixture>[0] = {},
) {
  return makeThreadShellFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    updatedAt,
    ...overrides,
  });
}

describe("forkAgentActivityAggregate", () => {
  it("leads with threads that need the user, then running ones, and leaves idle ones out", () => {
    const aggregate = forkAgentActivityAggregate({
      shells: [
        shell("idle", "2026-12-07T11:58:00.000Z"),
        shell("working", "2026-12-07T11:59:00.000Z", { runtime: running }),
        shell("approval", "2026-12-07T11:00:00.000Z", { hasPendingApprovals: true }),
      ],
      projectTitles,
      nowMs: now,
    });
    expect(aggregate?.activeCount).toBe(2);
    expect(aggregate?.subtitle).toBe("Agent work in progress");
    expect(
      aggregate?.activities.map((row) => [row.threadId, row.phase, row.status, row.projectTitle]),
    ).toEqual([
      ["approval", "waiting_for_approval", "Approval", "t3code"],
      ["working", "running", "Working", "t3code"],
    ]);
    expect(aggregate?.activities[0]?.deepLink).toBe("/threads/env-1/approval");
  });

  it("is empty when nothing is active or newly finished", () => {
    expect(
      forkAgentActivityAggregate({
        shells: [shell("idle", "2026-12-07T11:58:00.000Z")],
        projectTitles,
        nowMs: now,
      }),
    ).toBeNull();
  });
});
