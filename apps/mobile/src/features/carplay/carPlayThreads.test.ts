import { describe, expect, it } from "vite-plus/test";

import type { ThreadUserInputQuestion } from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import { makeThreadShellFixture } from "../../test-fixtures";
import {
  latestAgentMessage,
  parseSpokenYesNo,
  selectCarPlayThreads,
  speakableText,
  spokenThreadSummary,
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

  it("lists threads that need the driver first, then the newest, and leaves out idle ones", () => {
    const threads = selectCarPlayThreads(
      [
        shell("idle", "2026-12-07T10:05:00.000Z"),
        shell("old-work", "2026-12-07T10:00:00.000Z", { runtime: running }),
        shell("new-work", "2026-12-07T10:03:00.000Z", { runtime: running }),
        shell("question", "2026-12-07T09:00:00.000Z", { hasPendingUserInput: true }),
        shell("approval", "2026-12-07T09:30:00.000Z", { hasPendingApprovals: true }),
        shell("archived", "2026-12-07T11:00:00.000Z", {
          runtime: running,
          archivedAt: "2026-12-07T11:00:00.000Z",
        }),
      ],
      projects,
    );
    expect(threads.map((thread) => [thread.threadId, thread.state, thread.project])).toEqual([
      ["approval", "approval", "t3code"],
      ["question", "input", "t3code"],
      ["new-work", "working", "t3code"],
      ["old-work", "working", "t3code"],
    ]);
  });

  it("keeps the list short", () => {
    const shells = Array.from({ length: 20 }, (_, index) =>
      shell(`t${index}`, `2026-12-07T10:${String(index).padStart(2, "0")}:00.000Z`, {
        runtime: running,
      }),
    );
    expect(selectCarPlayThreads(shells, projects, 5).map((thread) => thread.threadId)).toEqual([
      "t19",
      "t18",
      "t17",
      "t16",
      "t15",
    ]);
  });

  it("summarizes the list for reading aloud", () => {
    const threads = selectCarPlayThreads(
      [
        shell("a", "2026-12-07T10:00:00.000Z", { hasPendingApprovals: true }),
        shell("b", "2026-12-07T10:01:00.000Z", { runtime: running }),
        shell("c", "2026-12-07T10:02:00.000Z", { runtime: running }),
      ],
      projects,
    );
    expect(spokenThreadSummary(threads)).toBe("1 thread needs you. 2 are working.");
    expect(spokenThreadSummary([])).toBe("No active threads.");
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
