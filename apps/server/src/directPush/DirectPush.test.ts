// @effect-diagnostics nodeBuiltinImport:off -- Generates and verifies a real ES256 key pair.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type DirectPushRegisterDeviceInput,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { apnsAlertPayload, isDeadDeviceToken, signApnsProviderToken } from "./apns.ts";
import * as DirectPush from "./DirectPush.ts";
import { deviceWantsAlert, directPushAlertFor } from "./directPushAlerts.ts";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");

function state(
  phase: RelayAgentActivityState["phase"],
  updatedAt = "2026-12-07T11:59:30.000Z",
): RelayAgentActivityState {
  return {
    environmentId: EnvironmentId.make("env 1"),
    threadId: ThreadId.make("thread/1"),
    projectTitle: "Project",
    threadTitle: "Fix the build",
    phase,
    headline: "headline",
    modelTitle: "model",
    updatedAt,
    deepLink: "/threads/env%201/thread%2F1",
  };
}

describe("directPushAlertFor", () => {
  it.each([
    { previousPhase: undefined, next: "waiting_for_approval", alert: null },
    { previousPhase: "running", next: "waiting_for_approval", alert: "Approval: Project" },
    { previousPhase: null, next: "waiting_for_input", alert: "Input: Project" },
    { previousPhase: "waiting_for_approval", next: "waiting_for_input", alert: null },
    { previousPhase: "waiting_for_input", next: "waiting_for_input", alert: null },
    { previousPhase: "running", next: "completed", alert: "Done: Project" },
    { previousPhase: "waiting_for_approval", next: "failed", alert: "Failed: Project" },
    { previousPhase: null, next: "completed", alert: null },
    { previousPhase: "completed", next: "failed", alert: null },
    { previousPhase: undefined, next: "completed", alert: null },
    { previousPhase: "starting", next: "running", alert: null },
  ] as const)("$previousPhase -> $next alerts $alert", ({ previousPhase, next, alert }) => {
    const result = directPushAlertFor({ previousPhase, state: state(next), nowMs: NOW_MS });
    assert.equal(result?.body ?? null, alert);
    if (result) assert.equal(result.title, "Fix the build");
  });

  it("does not alert a terminal state older than two minutes", () => {
    assert.isNull(
      directPushAlertFor({
        previousPhase: "running",
        state: state("completed", "2026-12-07T11:57:59.000Z"),
        nowMs: NOW_MS,
      }),
    );
  });

  it("does not alert a cleared state", () => {
    assert.isNull(directPushAlertFor({ previousPhase: "running", state: null, nowMs: NOW_MS }));
  });
});

describe("deviceWantsAlert", () => {
  const preferences = {
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: false,
    notifyOnCompletion: true,
    notifyOnFailure: false,
  };
  it("respects the master switch and per-phase flags", () => {
    assert.isTrue(deviceWantsAlert(preferences, "waiting_for_approval"));
    assert.isFalse(deviceWantsAlert(preferences, "waiting_for_input"));
    assert.isFalse(deviceWantsAlert(preferences, "failed"));
    assert.isFalse(
      deviceWantsAlert({ ...preferences, notificationsEnabled: false }, "waiting_for_approval"),
    );
  });
});

describe("APNs request parts", () => {
  it("signs an ES256 provider token APNs can verify", () => {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const token = signApnsProviderToken({
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      keyId: "KEY123",
      teamId: "TEAM456",
      issuedAtSeconds: 1_700_000_000,
    });
    const [header, claims, signature] = token.split(".");
    assert.deepStrictEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), {
      alg: "ES256",
      kid: "KEY123",
    });
    assert.deepStrictEqual(JSON.parse(Buffer.from(claims!, "base64url").toString()), {
      iss: "TEAM456",
      iat: 1_700_000_000,
    });
    assert.isTrue(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    );
  });

  const alertInput = {
    environmentId: EnvironmentId.make("env 1"),
    threadId: ThreadId.make("thread/1"),
    title: "Fix the build",
  };
  const CHILD = ThreadId.make("child");

  it("builds the relay's notification payload with a done category", () => {
    assert.deepStrictEqual(
      apnsAlertPayload({ ...alertInput, body: "Done: Project", phase: "completed", request: null }),
      {
        aps: {
          alert: { title: "Fix the build", body: "Done: Project" },
          sound: "default",
          category: "T3_DONE",
          "interruption-level": "active",
          "thread-id": "env 1/thread/1",
        },
        body: {
          environmentId: EnvironmentId.make("env 1"),
          threadId: ThreadId.make("thread/1"),
          deepLink: "/threads/env%201/thread%2F1",
          kind: "done",
        },
      },
    );
  });

  it("carries the owning thread's approval for an actionable, time-sensitive alert", () => {
    assert.deepStrictEqual(
      apnsAlertPayload({
        ...alertInput,
        body: "Approval: Project",
        phase: "waiting_for_approval",
        request: {
          kind: "approval",
          threadId: CHILD,
          approvalRequestId: RuntimeRequestId.make("req-1"),
          approvalSummary: "pnpm test",
        },
      }),
      {
        aps: {
          alert: { title: "Fix the build", body: "Approval: Project" },
          sound: "default",
          category: "T3_APPROVAL",
          "interruption-level": "time-sensitive",
          "thread-id": "env 1/thread/1",
        },
        body: {
          environmentId: EnvironmentId.make("env 1"),
          threadId: CHILD,
          deepLink: "/threads/env%201/thread%2F1",
          kind: "approval",
          approvalRequestId: RuntimeRequestId.make("req-1"),
          approvalSummary: "pnpm test",
        },
      },
    );
  });

  it("carries the question and options for an input alert", () => {
    const payload = apnsAlertPayload({
      ...alertInput,
      body: "Input: Project",
      phase: "waiting_for_input",
      request: {
        kind: "input",
        threadId: ThreadId.make("thread/1"),
        requestId: RuntimeRequestId.make("req-2"),
        question: "Which database?",
        options: ["Postgres", "SQLite"],
      },
    });
    assert.equal(payload.aps.category, "T3_INPUT");
    assert.equal(payload.aps["interruption-level"], "time-sensitive");
    assert.deepStrictEqual(payload.body, {
      environmentId: EnvironmentId.make("env 1"),
      threadId: ThreadId.make("thread/1"),
      deepLink: "/threads/env%201/thread%2F1",
      kind: "input",
      requestId: RuntimeRequestId.make("req-2"),
      question: "Which database?",
      options: ["Postgres", "SQLite"],
    });
  });

  it("leaves out a request that does not match the phase", () => {
    const payload = apnsAlertPayload({
      ...alertInput,
      body: "Input: Project",
      phase: "waiting_for_input",
      request: {
        kind: "approval",
        threadId: CHILD,
        approvalRequestId: RuntimeRequestId.make("req-1"),
        approvalSummary: "pnpm test",
      },
    });
    assert.deepStrictEqual(payload.body, {
      environmentId: EnvironmentId.make("env 1"),
      threadId: ThreadId.make("thread/1"),
      deepLink: "/threads/env%201/thread%2F1",
      kind: "input",
    });
  });

  it("drops only tokens APNs says are dead", () => {
    assert.isTrue(isDeadDeviceToken({ status: 410, reason: "Unregistered" }));
    assert.isTrue(isDeadDeviceToken({ status: 400, reason: "BadDeviceToken" }));
    assert.isTrue(isDeadDeviceToken({ status: 400, reason: "DeviceTokenNotForTopic" }));
    assert.isFalse(isDeadDeviceToken({ status: 400, reason: "BadTopic" }));
    assert.isFalse(isDeadDeviceToken({ status: 429, reason: "TooManyRequests" }));
  });
});

function device(deviceId: string, pushToken: string): DirectPushRegisterDeviceInput {
  return {
    deviceId,
    label: "iPhone",
    platform: "ios",
    pushToken,
    bundleId: "com.example.t3",
    apsEnvironment: "sandbox",
    preferences: {
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };
}

const TestLayer = ServerConfig.layerTest(process.cwd(), { prefix: "direct-push-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("DirectPush device store", () => {
  it.effect("replaces a re-registered device, removes it, and persists across restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const filePath = path.join(config.stateDir, "direct-push-devices.json");
      const readStored = fs
        .readFileString(filePath)
        .pipe(
          Effect.map(
            (contents) =>
              (JSON.parse(contents) as { devices: Array<DirectPushRegisterDeviceInput> }).devices,
          ),
        );

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DirectPush.DirectPush;
          const result = yield* service.registerDevice(device("phone", "aaa"));
          yield* service.registerDevice(device("tablet", "bbb"));
          yield* service.registerDevice(device("phone", "ccc"));
          return result;
        }).pipe(Effect.provide(DirectPush.layer)),
      );
      assert.isFalse(first.deliveryConfigured);
      assert.deepStrictEqual(
        (yield* readStored).map((stored) => [stored.deviceId, stored.pushToken]),
        [
          ["phone", "ccc"],
          ["tablet", "bbb"],
        ],
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DirectPush.DirectPush;
          yield* service.unregisterDevice({ deviceId: "phone" });
          yield* service.unregisterDevice({ deviceId: "missing" });
        }).pipe(Effect.provide(DirectPush.layer)),
      );
      assert.deepStrictEqual(
        (yield* readStored).map((stored) => stored.deviceId),
        ["tablet"],
      );
    }).pipe(Effect.provide(TestLayer)),
  );
});

describe("DirectPush Live Activity tokens", () => {
  it.effect("needs a registered device, survives re-registration, and goes with the device", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const filePath = path.join(config.stateDir, "direct-push-devices.json");
      const readTokens = fs.readFileString(filePath).pipe(
        Effect.map((contents) =>
          (
            JSON.parse(contents) as {
              devices: Array<{ deviceId: string; activityPushToken?: string }>;
            }
          ).devices.map((stored) => [stored.deviceId, stored.activityPushToken ?? null]),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DirectPush.DirectPush;
          const unknown = yield* service
            .registerLiveActivity({ deviceId: "phone", activityPushToken: "la1" })
            .pipe(Effect.flip);
          assert.equal(unknown._tag, "DirectPushUnknownDeviceError");
          yield* service.registerDevice(device("phone", "aaa"));
          yield* service.registerLiveActivity({ deviceId: "phone", activityPushToken: "la1" });
          yield* service.registerDevice({ ...device("phone", "bbb"), pushToStartToken: "pts1" });
        }).pipe(Effect.provide(DirectPush.layer)),
      );
      assert.deepStrictEqual(yield* readTokens, [["phone", "la1"]]);
      const stored = JSON.parse(yield* fs.readFileString(filePath)) as {
        devices: Array<{ pushToStartToken?: string }>;
      };
      assert.equal(stored.devices[0]?.pushToStartToken, "pts1");

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* DirectPush.DirectPush;
          yield* service.registerLiveActivity({ deviceId: "phone", activityPushToken: "la2" });
        }).pipe(Effect.provide(DirectPush.layer)),
      );
      assert.deepStrictEqual(yield* readTokens, [["phone", "la2"]]);
    }).pipe(Effect.provide(TestLayer)),
  );
});
