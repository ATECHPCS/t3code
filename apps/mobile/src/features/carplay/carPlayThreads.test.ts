import { describe, expect, it } from "vite-plus/test";

import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  carPlayThreadDetail,
  DEFAULT_QUICK_REPLIES,
  latestAgentMessage,
  parseSpokenYesNo,
  quickReplies,
  recentCarPlayProjects,
  selectCarPlayThreads,
  speakableText,
  spokenApprovalConfirmation,
  spokenUserInputAnswers,
} from "./carPlayThreads";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const running = {
  status: "running" as const,
  activeRunId: RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-12-07T09:00:00.000Z",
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
    updatedAt,
    ...overrides,
  });
}

describe("selectCarPlayThreads", () => {
  const projects = new Map([[`${environmentId}/${projectId}`, "t3code"]]);

  it("lists only threads waiting on the driver, newest first", () => {
    const threads = selectCarPlayThreads(
      [
        shell("idle", "2026-12-07T10:05:00.000Z"),
        shell("working", "2026-12-07T10:03:00.000Z", { runtime: running }),
        shell("question", "2026-12-07T09:00:00.000Z", { hasPendingUserInput: true }),
        shell("approval", "2026-12-07T09:30:00.000Z", { hasPendingApprovals: true }),
        shell("archived", "2026-12-07T11:00:00.000Z", {
          hasPendingApprovals: true,
          archivedAt: "2026-12-07T11:00:00.000Z",
        }),
      ],
      projects,
    );
    expect(threads.map((thread) => [thread.threadId, thread.state, thread.project])).toEqual([
      ["approval", "approval", "t3code"],
      ["question", "input", "t3code"],
    ]);
    expect(carPlayThreadDetail(threads[0]!)).toBe("Needs approval · t3code");
  });

  it("lists a waiting child thread instead of its parent", () => {
    const parentId = ThreadId.make("parent");
    const parent = shell("parent", "2026-12-07T10:00:00.000Z", {
      pendingSubagentRequest: "approval",
    });
    const child = shell("child", "2026-12-07T10:01:00.000Z", {
      hasPendingApprovals: true,
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
    expect(selectCarPlayThreads([parent, child], projects).map((t) => t.threadId)).toEqual([
      "child",
    ]);
    // A native subagent has no row of its own, so its parent stands in for it.
    expect(selectCarPlayThreads([parent], projects).map((t) => [t.threadId, t.state])).toEqual([
      ["parent", "approval"],
    ]);
  });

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
  it("drops markdown and code and cuts long text at a sentence", () => {
    expect(
      speakableText("## Done\n- Fixed `foo`\n```ts\nconst x = 1;\n```\nSee [PR](https://x)"),
    ).toBe("Done Fixed foo (code omitted) See PR");
    const long = `${"This sentence is long enough. ".repeat(10)}Tail`;
    expect(speakableText(long, 100)).toBe(
      "This sentence is long enough. This sentence is long enough. This sentence is long enough.…",
    );
  });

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

  it("answers a question with a named option or free text", () => {
    const question: ThreadUserInputQuestion = {
      id: "q1",
      header: "Database",
      question: "Which database?",
      multiSelect: false,
      options: [
        { label: "Postgres", description: "Relational" },
        { label: "SQLite", description: "Embedded", value: "sqlite" },
      ],
    };
    expect(spokenUserInputAnswers([question], "use sqlite please")).toEqual({ q1: "sqlite" });
    expect(spokenUserInputAnswers([question], "Postgres")).toEqual({ q1: "Postgres" });
    expect(spokenUserInputAnswers([question], "whichever is faster")).toEqual({
      q1: "whichever is faster",
    });
    expect(
      spokenUserInputAnswers([{ ...question, allowCustomAnswer: false }], "whichever is faster"),
    ).toBeNull();
    expect(spokenUserInputAnswers([question, { ...question, id: "q2" }], "Postgres")).toBeNull();
  });
});
