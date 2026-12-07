import { describe, expect, it } from "vite-plus/test";

import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";

import type { CarPlayListenOutcome } from "../../native/carPlay";
import { CarPlaySession, type CarPlaySessionDependencies } from "./carPlaySession";
import type { CarPlayThread } from "./carPlayThreads";

const thread: CarPlayThread = {
  key: "env-1/thread-1",
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  title: "Fix login",
  project: "t3code",
  state: "approval",
  updatedAt: "2026-12-07T10:00:00.000Z",
};

const approval: ThreadPendingApproval = {
  requestId: RuntimeRequestId.make("request-1"),
  requestKind: "command",
  createdAt: "2026-12-07T10:00:00.000Z",
  detail: "pnpm test",
  responseCapability: "live",
};

/**
 * Drives one pass: the summary is interrupted by a tap on `homeButton`, the
 * thread is answered with `heard`, and the next summary ends the session.
 */
async function runOnce(
  detail: Awaited<ReturnType<CarPlaySessionDependencies["loadThread"]>>,
  homeButton: string,
  heard: ReadonlyArray<CarPlayListenOutcome>,
  threadButtons: ReadonlyArray<string> = [],
) {
  const spoken: string[] = [];
  const calls: string[] = [];
  const listens = [...heard];
  let summaries = 0;
  const session: CarPlaySession = new CarPlaySession({
    native: {
      showPrompt: async () => {},
      speak: async (text) => {
        spoken.push(text);
        if (text.startsWith("1 thread")) {
          summaries += 1;
          if (summaries === 1) session.handleButton(homeButton);
          else session.stop();
        } else {
          const tap = threadButtons[spoken.length - 2];
          if (tap) session.handleButton(tap);
        }
      },
      stopSpeaking: async () => {},
      listen: async () => listens.shift() ?? { type: "no-speech" },
      stopListening: async () => {},
      choose: async () => thread.key,
      endConversation: async () => {},
    },
    threads: () => [thread],
    loadThread: async () => detail,
    respondToApproval: async (_, decision) => {
      calls.push(`approval:${decision}`);
    },
    answerUserInput: async () => {
      calls.push("answer");
    },
    sendMessage: async (_, text) => {
      calls.push(`send:${text}`);
    },
  });
  await session.start();
  return { spoken, calls };
}

describe("CarPlaySession", () => {
  it("approves a pending request by voice", async () => {
    const { spoken, calls } = await runOnce(
      { approval: { ...thread, approval }, userInput: null, latestMessage: null },
      "next",
      [{ type: "speech", transcript: "yes approve" }],
    );
    expect(calls).toEqual(["approval:accept"]);
    expect(spoken).toEqual([
      "1 thread needs you.",
      "Fix login. The agent wants to run a command. pnpm test Approve or deny?",
      "Approved.",
      "1 thread needs you.",
    ]);
  });

  it("reads the latest message and sends a dictated reply after confirmation", async () => {
    const { spoken, calls } = await runOnce(
      { approval: null, userInput: null, latestMessage: "**Done.** Tests pass." },
      "threads",
      [
        { type: "speech", transcript: "Now open a PR" },
        { type: "speech", transcript: "yes" },
      ],
      ["reply"],
    );
    expect(calls).toEqual(["send:Now open a PR"]);
    expect(spoken).toContain("You said: Now open a PR. Send it?");
  });

  it("leaves an approval waiting when the answer is unclear", async () => {
    const { calls } = await runOnce(
      { approval: { ...thread, approval }, userInput: null, latestMessage: null },
      "next",
      [{ type: "speech", transcript: "hmm" }],
    );
    expect(calls).toEqual([]);
  });
});
