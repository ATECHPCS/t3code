import { describe, expect, it } from "vite-plus/test";

import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  selectWaitingThreads,
  speakableText,
  spokenApprovalConfirmation,
  spokenUserInputAnswers,
  spokenWaitingSummary,
} from "./waitingThreads";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const projects = new Map([[`${environmentId}/${projectId}`, "t3code"]]);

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

describe("selectWaitingThreads", () => {
  it("names only threads waiting on the user, newest first", () => {
    const threads = selectWaitingThreads(
      [
        shell("idle", "2026-12-07T10:05:00.000Z"),
        shell("question", "2026-12-07T09:00:00.000Z", { hasPendingUserInput: true }),
        shell("approval", "2026-12-07T09:30:00.000Z", { hasPendingApprovals: true }),
      ],
      projects,
    );
    expect(threads.map((thread) => [thread.threadId, thread.state])).toEqual([
      ["approval", "approval"],
      ["question", "input"],
    ]);
    expect(spokenWaitingSummary(threads)).toBe(
      "2 threads need you. Thread approval: Needs approval · t3code. Thread question: Has a question · t3code.",
    );
    expect(spokenWaitingSummary([])).toBe("Nothing is waiting on you.");
  });

  it("names a waiting child thread instead of its parent", () => {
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
    expect(selectWaitingThreads([parent, child], projects).map((t) => t.threadId)).toEqual([
      "child",
    ]);
    expect(selectWaitingThreads([parent], projects).map((t) => t.threadId)).toEqual(["parent"]);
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

  it("reads back the command before approving", () => {
    expect(
      spokenApprovalConfirmation({
        requestId: RuntimeRequestId.make("r"),
        requestKind: "command",
        createdAt: "2026-12-07T10:00:00.000Z",
        detail: "git push origin   staging | tee log",
        responseCapability: "live",
      }),
    ).toBe("Approving lets the agent do this: git push origin staging | tee log.");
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
    expect(spokenUserInputAnswers([question], "whichever is faster")).toEqual({
      q1: "whichever is faster",
    });
    expect(
      spokenUserInputAnswers([{ ...question, allowCustomAnswer: false }], "whichever is faster"),
    ).toBeNull();
  });
});
