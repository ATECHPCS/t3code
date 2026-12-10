import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  carPlayHomeSummary,
  carPlayThreadDot,
  DEFAULT_QUICK_REPLIES,
  latestAgentMessage,
  parseSpokenYesNo,
  quickReplies,
  recentCarPlayProjects,
  selectCarPlayThreads,
  spokenApprovalConfirmation,
} from "./carPlayThreads";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");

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
    updatedAt,
    ...overrides,
  });
}

describe("selectCarPlayThreads", () => {
  const projects = new Map([[`${environmentId}/${projectId}`, "t3code"]]);

  it("keeps the list short", () => {
    const shells = Array.from({ length: 20 }, (_, index) =>
      shell(`t${index}`, `2026-12-07T10:${String(index).padStart(2, "0")}:00.000Z`, {
        hasPendingApprovals: true,
      }),
    );
    expect(selectCarPlayThreads(shells, projects, 3).map((thread) => thread.threadId)).toEqual([
      "t19",
      "t18",
      "t17",
    ]);
  });
});

describe("selectCarPlayThreads with recent threads", () => {
  it("lists waiting threads first, then recent top-level threads newest first", () => {
    const parentId = ThreadId.make("old");
    const threads = selectCarPlayThreads(
      [
        shell("old", "2026-12-07T08:00:00.000Z"),
        shell("new", "2026-12-07T11:00:00.000Z"),
        shell("asks", "2026-12-07T09:00:00.000Z", { hasPendingUserInput: true }),
        shell("child", "2026-12-07T12:00:00.000Z", {
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        shell("gone", "2026-12-07T12:00:00.000Z", { archivedAt: "2026-12-07T12:00:00.000Z" }),
      ],
      new Map([[`${environmentId}/${projectId}`, "t3code"]]),
    );
    expect(threads.map((thread) => [thread.threadId, thread.state])).toEqual([
      ["asks", "input"],
      ["new", "idle"],
      ["old", "idle"],
    ]);
  });
});

describe("working and done threads", () => {
  const projects = new Map([[`${environmentId}/${projectId}`, "t3code"]]);
  const run = (completedAt: string) =>
    ({ status: "completed", completedAt }) as unknown as NonNullable<
      Parameters<typeof shell>[2]
    >["latestRun"];
  const threads = selectCarPlayThreads(
    [
      shell("quiet", "2026-12-07T12:00:00.000Z", {
        latestRun: run("2026-12-07T09:00:00.000Z"),
        lastVisitedAt: "2026-12-07T10:00:00.000Z",
      }),
      shell("finished", "2026-12-07T11:00:00.000Z", {
        latestRun: run("2026-12-07T11:00:00.000Z"),
        lastVisitedAt: "2026-12-07T10:00:00.000Z",
      }),
      shell("busy", "2026-12-07T08:00:00.000Z", {
        runtime: { status: "running" } as unknown as NonNullable<
          Parameters<typeof shell>[2]
        >["runtime"],
      }),
      shell("asks", "2026-12-07T07:00:00.000Z", { hasPendingApprovals: true }),
    ],
    projects,
  );

  it("lists waiting, then working, then done, then the rest", () => {
    expect(threads.map((thread) => [thread.threadId, thread.state])).toEqual([
      ["asks", "approval"],
      ["busy", "working"],
      ["finished", "done"],
      ["quiet", "idle"],
    ]);
    expect(threads.map(carPlayThreadDot)).toEqual(["attention", "working", "done", null]);
  });

  it("shows colored dots on home and reads the counts without them", () => {
    expect(carPlayHomeSummary(threads)).toEqual({
      title: "🟠 1 thread needs you   🔵 1 working   🟢 1 done",
      spoken: "1 thread needs you. 1 working. 1 done.",
    });
    expect(carPlayHomeSummary(threads.slice(3))).toEqual({
      title: "No agents are working.",
      spoken: "No agents are working.",
    });
  });
});

describe("recentCarPlayProjects", () => {
  it("orders projects by their newest thread and leaves out archived ones", () => {
    const project = (id: string, updatedAt: string, archivedAt: string | null = null) => ({
      environmentId,
      id: ProjectId.make(id),
      title: id,
      updatedAt,
      archivedAt,
    });
    const recent = recentCarPlayProjects(
      [
        project("a", "2026-12-01T00:00:00.000Z"),
        project("b", "2026-12-02T00:00:00.000Z"),
        project("c", "2026-12-03T00:00:00.000Z", "2026-12-04T00:00:00.000Z"),
        project("d", "2026-11-01T00:00:00.000Z"),
      ],
      [{ environmentId, projectId: ProjectId.make("d"), updatedAt: "2026-12-06T00:00:00.000Z" }],
      2,
    );
    expect(recent.map((entry) => entry.title)).toEqual(["d", "b"]);
  });
});

describe("quickReplies", () => {
  it("offers the defaults until replies are saved, and drops blank lines", () => {
    expect(quickReplies(undefined)).toEqual(DEFAULT_QUICK_REPLIES);
    expect(quickReplies([" ship it ", "", "stop"])).toEqual(["ship it", "stop"]);
    expect(quickReplies([])).toEqual([]);
  });
});

describe("latestAgentMessage", () => {
  it("reads the newest agent message, through a deduplicated body", () => {
    const messageId = MessageId.make("m-2");
    const projection = {
      turnItems: [
        { type: "assistant_message", messageId: MessageId.make("m-1"), text: "First" },
        { type: "assistant_message", messageId, text: "", textOmitted: true },
        { type: "reasoning", text: "thinking" },
      ],
      messages: [{ id: messageId, text: "All tests pass." }],
    } as unknown as Pick<OrchestrationV2ThreadProjection, "turnItems" | "messages">;
    expect(latestAgentMessage(projection)).toBe("All tests pass.");
  });
});

describe("speech", () => {
  it("reads back the command before the second approval", () => {
    expect(
      spokenApprovalConfirmation({
        requestId: RuntimeRequestId.make("r"),
        requestKind: "command",
        createdAt: "2026-12-07T10:00:00.000Z",
        detail: "git push origin   staging | tee log",
        responseCapability: "live",
      }),
    ).toBe(
      "Approving lets the agent do this: git push origin staging | tee log. Say approve again, or tap Confirm.",
    );
  });

  it("hears yes and no, and nothing when the answer is unclear", () => {
    expect(parseSpokenYesNo("Yes, approve it")).toBe("yes");
    expect(parseSpokenYesNo("Deny.")).toBe("no");
    expect(parseSpokenYesNo("send")).toBe("yes");
    expect(parseSpokenYesNo("yes no")).toBeNull();
    expect(parseSpokenYesNo("what was that")).toBeNull();
  });
});
