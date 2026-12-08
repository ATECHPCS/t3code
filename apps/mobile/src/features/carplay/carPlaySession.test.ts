import { describe, expect, it } from "vite-plus/test";

import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";

import type { CarPlayListenOutcome, CarPlayListSection } from "../../native/carPlay";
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
};

/**
 * A fake car: `heard` answers each listen in turn, `taps` maps a spoken
 * sentence to the button tapped while it is read, `choose` picks list rows.
 */
function car(input: {
  readonly detail?: CarPlayThreadDetail;
  readonly heard?: ReadonlyArray<CarPlayListenOutcome>;
  readonly taps?: Readonly<Record<string, string>>;
  readonly choose?: (title: string) => string | null;
}) {
  const spoken: string[] = [];
  const calls: string[] = [];
  const lists: Array<ReadonlyArray<CarPlayListSection>> = [];
  const listens = [...(input.heard ?? [])];
  const deps: CarPlaySessionDependencies = {
    native: {
      setRootList: async (_, sections) => {
        lists.push(sections);
      },
      showPrompt: async () => {},
      closeVoice: async () => {
        calls.push("close");
      },
      speak: async (text) => {
        spoken.push(text);
        const tap = Object.entries(input.taps ?? {}).find(([prefix]) => text.startsWith(prefix));
        if (tap) session.handleButton(tap[1]);
      },
      stopSpeaking: async () => {},
      listen: async () => listens.shift() ?? { type: "no-speech" },
      stopListening: async () => {},
      choose: async (title) => input.choose?.(title) ?? null,
      endConversation: async () => {},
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
  it("lists New thread and the waiting threads", () => {
    const { session, lists } = car({});
    session.start();
    expect(lists).toEqual([
      [
        { header: null, items: [{ key: NEW_THREAD_KEY, title: "New thread", detail: null }] },
        {
          header: "Waiting on you",
          items: [{ key: thread.key, title: "Fix login", detail: "Needs approval · t3code" }],
        },
      ],
    ]);
  });

  it("approves only after reading back what will run and a second approve", async () => {
    const { session, spoken, calls } = car({
      heard: [
        { type: "speech", transcript: "approve" },
        { type: "speech", transcript: "approve" },
      ],
    });
    await session.select(thread.key);
    expect(calls).toEqual(["approval:accept", "close"]);
    expect(spoken).toEqual([
      "Fix login. The agent wants to run a command. pnpm test Approve or deny?",
      "Approving lets the agent do this: pnpm test. Say approve again, or tap Confirm.",
      "Approved.",
    ]);
  });

  it("leaves the approval waiting when the second answer isn't a confirm", async () => {
    const { session, calls } = car({
      heard: [
        { type: "button", buttonId: "approve" },
        { type: "button", buttonId: "cancel" },
      ],
    });
    await session.select(thread.key);
    expect(calls).toEqual(["close"]);
  });

  it("denies with one answer", async () => {
    const { session, calls } = car({ heard: [{ type: "speech", transcript: "deny" }] });
    await session.select(thread.key);
    expect(calls).toEqual(["approval:decline", "close"]);
  });

  it("sends a quick reply picked from the list", async () => {
    const { session, calls } = car({
      detail: { approval: null, userInput: null, latestMessage: "**Done.** Tests pass." },
      taps: { "Fix login. Done. Tests pass.": "quick" },
      choose: () => "1",
    });
    await session.select(thread.key);
    expect(calls).toEqual(["send:stop", "close"]);
  });

  it("sends a dictated reply after it is read back and confirmed", async () => {
    const { session, spoken, calls } = car({
      detail: { approval: null, userInput: null, latestMessage: "Done." },
      taps: { "Fix login. Done.": "reply" },
      heard: [
        { type: "speech", transcript: "Now open a PR" },
        { type: "speech", transcript: "yes" },
      ],
    });
    await session.select(thread.key);
    expect(spoken).toContain("You said: Now open a PR. Send it?");
    expect(calls).toEqual(["send:Now open a PR", "close"]);
  });

  it("starts a thread in a recent project from dictation", async () => {
    const { session, calls } = car({
      choose: () => project.key,
      heard: [
        { type: "speech", transcript: "Fix the flaky login test" },
        { type: "speech", transcript: "yes" },
      ],
    });
    await session.select(NEW_THREAD_KEY);
    expect(calls).toEqual(["start:t3code:Fix the flaky login test", "close"]);
  });

  it("stops a flow when the driver goes back", async () => {
    const { session, calls } = car({});
    const flow = session.select(thread.key);
    session.voiceClosed();
    await flow;
    expect(calls).toEqual([]);
  });
});
