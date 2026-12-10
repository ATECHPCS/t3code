import { describe, expect, it } from "vite-plus/test";

import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";

import type { CarPlayListChoice, CarPlayListenOutcome } from "../../native/carPlay";
import {
  CarPlaySession,
  NEW_THREAD_KEY,
  type CarPlaySessionDependencies,
  type CarPlayThreadDetail,
} from "./carPlaySession";
import type { CarPlayProject, CarPlayThread } from "./carPlayThreads";

const thread: CarPlayThread = {
  key: "env-1/thread-1",
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  title: "Fix login",
  project: "t3code",
  state: "approval",
  waitingSince: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
};

const project: CarPlayProject = {
  key: "env-1/project-1",
  environmentId: EnvironmentId.make("env-1"),
  projectId: ProjectId.make("project-1"),
  title: "t3code",
};

const approval: ThreadPendingApproval = {
  requestId: RuntimeRequestId.make("request-1"),
  requestKind: "command",
  createdAt: "2026-12-07T10:00:00.000Z",
  detail: "pnpm test",
  responseCapability: "live",
};

const approvalDetail: CarPlayThreadDetail = {
  approval: { ...thread, approval },
  userInput: null,
  latestMessage: null,
  history: [],
};

/**
 * A fake car. Home's first summary is answered by tapping `home`, and its
 * second ends the session. `heard` answers each listen in turn, `taps` maps a
 * spoken sentence to the button tapped while it is read, `choose` picks rows.
 */
function car(input: {
  readonly home: string;
  readonly detail?: CarPlayThreadDetail;
  readonly heard?: ReadonlyArray<CarPlayListenOutcome>;
  readonly taps?: Readonly<Record<string, string>>;
  readonly choose?: (title: string, choices: ReadonlyArray<CarPlayListChoice>) => string | null;
  readonly summary?: string;
}) {
  const spoken: string[] = [];
  const calls: string[] = [];
  const lists: Array<ReadonlyArray<CarPlayListChoice>> = [];
  const listens = [...(input.heard ?? [])];
  let homes = 0;
  const deps: CarPlaySessionDependencies = {
    native: {
      showPrompt: async () => {},
      speak: async (text) => {
        spoken.push(text);
        if (text === "1 thread needs you.") {
          homes += 1;
          if (homes === 1) session.handleButton(input.home);
          else session.stop();
          return;
        }
        const tap = Object.entries(input.taps ?? {}).find(([prefix]) => text.startsWith(prefix));
        if (tap) session.handleButton(tap[1]);
      },
      stopSpeaking: async () => {},
      listen: async () => listens.shift() ?? { type: "no-speech" },
      stopListening: async () => {},
      choose: async (title, choices) => {
        lists.push(choices);
        return input.choose?.(title, choices) ?? null;
      },
      endConversation: async () => {},
      summarize: async () => input.summary ?? null,
    },
    threads: () => [thread],
    watchThreads: () => () => {},
    recentProjects: () => [project],
    quickReplies: () => ["continue", "stop"],
    loadThread: async () => input.detail ?? approvalDetail,
    respondToApproval: async (_, decision) => {
      calls.push(`approval:${decision}`);
    },
    answerUserInput: async () => {
      calls.push("answer");
    },
    sendMessage: async (_, text) => {
      calls.push(`send:${text}`);
    },
    startThread: async (target, text) => {
      calls.push(`start:${target.title}:${text}`);
      return "started";
    },
  };
  const session: CarPlaySession = new CarPlaySession(deps);
  return { session, spoken, calls, lists };
}

describe("CarPlaySession", () => {
  it("opens into voice, and Threads lists New thread and the waiting threads", async () => {
    const { session, spoken, lists } = car({ home: "threads" });
    await session.start();
    expect(spoken).toEqual(["1 thread needs you.", "1 thread needs you."]);
    expect(lists).toEqual([
      [
        { key: NEW_THREAD_KEY, title: "New thread", detail: null, dot: null },
        {
          key: thread.key,
          title: "Fix login",
          detail: "Needs approval · t3code",
          dot: "attention",
        },
      ],
    ]);
  });

  it("approves only after reading back what will run and a second approve", async () => {
    const { session, spoken, calls } = car({
      home: "next",
      heard: [
        { type: "speech", transcript: "approve" },
        { type: "speech", transcript: "approve" },
      ],
    });
    await session.start();
    expect(calls).toEqual(["approval:accept"]);
    expect(spoken).toEqual([
      "1 thread needs you.",
      "Fix login. The agent wants to run a command. pnpm test Approve or deny?",
      "Approving lets the agent do this: pnpm test. Say approve again, or tap Confirm.",
      "Approved.",
      "1 thread needs you.",
    ]);
  });

  it("leaves the approval waiting when the second answer isn't a confirm", async () => {
    const { session, calls } = car({
      home: "next",
      heard: [
        { type: "button", buttonId: "approve" },
        { type: "button", buttonId: "cancel" },
      ],
    });
    await session.start();
    expect(calls).toEqual([]);
  });

  it("denies with one answer", async () => {
    const { session, calls } = car({
      home: "next",
      heard: [{ type: "speech", transcript: "deny" }],
    });
    await session.start();
    expect(calls).toEqual(["approval:decline"]);
  });

  it("sends a quick reply picked from the list", async () => {
    const { session, calls } = car({
      home: "next",
      detail: {
        approval: null,
        userInput: null,
        latestMessage: "**Done.** Tests pass.",
        history: [],
      },
      taps: { "Fix login. Done. Tests pass.": "quick" },
      choose: () => "1",
    });
    await session.start();
    expect(calls).toEqual(["send:stop"]);
  });

  it("sends a dictated reply after it is read back and confirmed", async () => {
    const { session, spoken, calls } = car({
      home: "next",
      detail: { approval: null, userInput: null, latestMessage: "Done.", history: [] },
      taps: { "Fix login. Done.": "reply" },
      heard: [
        { type: "speech", transcript: "Now open a PR" },
        { type: "speech", transcript: "yes" },
      ],
    });
    await session.start();
    expect(spoken).toContain("You said: Now open a PR. Send it?");
    expect(calls).toEqual(["send:Now open a PR"]);
  });

  it("reads a message picked from History, then still takes a reply", async () => {
    const { session, spoken, calls } = car({
      home: "next",
      detail: {
        approval: null,
        userInput: null,
        latestMessage: "Done.",
        history: [
          { role: "assistant", text: "Done." },
          { role: "user", text: "Run the tests" },
        ],
      },
      taps: { "Fix login. Done.": "history", "You: Run the tests": "quick" },
      choose: (title) => (title === "History" ? "1" : "0"),
    });
    await session.start();
    expect(spoken).toContain("You: Run the tests");
    expect(calls).toEqual(["send:continue"]);
  });

  it("reads a long reply as a summary, and Full reads all of it", async () => {
    const long =
      "Done. The login tests were flaky because the session cookie expired mid-run. The login tests were flaky because the session cookie expired mid-run. The login tests were flaky because the session cookie expired mid-run. The login tests were flaky because the session cookie expired mid-run. The login tests were flaky because the session cookie expired mid-run.";
    const { session, spoken, calls } = car({
      home: "next",
      detail: { approval: null, userInput: null, latestMessage: long, history: [] },
      summary: "Fixed the flaky login tests. Nothing needed from you.",
      taps: { "Fix login. Fixed the flaky": "full", "Done. The login": "quick" },
      choose: () => "0",
    });
    await session.start();
    expect(spoken).toContain("Fix login. Fixed the flaky login tests. Nothing needed from you.");
    expect(spoken).toContain(long);
    expect(calls).toEqual(["send:continue"]);
  });

  it("starts a thread in a recent project from dictation", async () => {
    const { session, calls } = car({
      home: "threads",
      choose: (title) => (title === "Threads" ? NEW_THREAD_KEY : project.key),
      heard: [
        { type: "speech", transcript: "Fix the flaky login test" },
        { type: "speech", transcript: "yes" },
      ],
    });
    await session.start();
    expect(calls).toEqual(["start:t3code:Fix the flaky login test"]);
  });

  it("stops when the CarPlay screen goes away mid-thread", async () => {
    const { session, calls } = car({
      home: "next",
      taps: {},
      detail: { approval: null, userInput: null, latestMessage: "Done.", history: [] },
    });
    const run = session.start();
    session.stop();
    await run;
    expect(calls).toEqual([]);
  });
});
