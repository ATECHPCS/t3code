// Fork-only (ATECHPCS): sends APNs alerts straight from this server to self-built iOS apps that
// registered their device token over RPC, since the hosted relay pushes only with upstream's key.
import {
  DirectPushRegisterDeviceInput,
  type DirectPushRegisterDeviceResult,
  type DirectPushUnregisterDeviceInput,
  type ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState, RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import {
  apnsAlertPayload,
  connectApns,
  isDeadDeviceToken,
  postApnsAlert,
  signApnsProviderToken,
} from "./apns.ts";
import { type DirectPushAlert, deviceWantsAlert, directPushAlertFor } from "./directPushAlerts.ts";

export class DirectPushStoreError extends Schema.TaggedError<DirectPushStoreError>()(
  "DirectPushStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to save the direct push device list.";
  }
}

export class DirectPushDeliveryError extends Schema.TaggedError<DirectPushDeliveryError>()(
  "DirectPushDeliveryError",
  { stage: Schema.Literals(["sign", "send"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Direct push failed to ${this.stage} the APNs request.`;
  }
}

export class DirectPush extends Context.Service<
  DirectPush,
  {
    readonly registerDevice: (
      input: DirectPushRegisterDeviceInput,
    ) => Effect.Effect<DirectPushRegisterDeviceResult, DirectPushStoreError>;
    readonly unregisterDevice: (
      input: DirectPushUnregisterDeviceInput,
    ) => Effect.Effect<void, DirectPushStoreError>;
    /** Feeds a thread's projected awareness state; alerts devices on qualifying transitions. */
    readonly observe: (
      threadId: ThreadId,
      state: RelayAgentActivityState | null,
    ) => Effect.Effect<void>;
  }
>()("t3/directPush/DirectPush") {}

type Device = DirectPushRegisterDeviceInput;

const DeviceFile = Schema.Struct({ devices: Schema.Array(DirectPushRegisterDeviceInput) });
const decodeDeviceFile = Schema.decodeUnknownOption(Schema.fromJsonString(DeviceFile));
const encodeDeviceFile = Schema.encodeEffect(Schema.fromJsonString(DeviceFile));

const PROVIDER_TOKEN_TTL_MS = 50 * 60 * 1_000;
// Matches the relay publisher's hold: a run can end moments before its continuation starts.
const COMPLETION_HOLD = "5 seconds";
const APNS_REQUEST_TIMEOUT = "15 seconds";

const readEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim().length > 0)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const readApnsConfig = Effect.gen(function* () {
  const [keyPath, keyId, teamId] = yield* Effect.all([
    readEnv("T3CODE_APNS_KEY_PATH"),
    readEnv("T3CODE_APNS_KEY_ID"),
    readEnv("T3CODE_APNS_TEAM_ID"),
  ]);
  return Option.isSome(keyPath) && Option.isSome(keyId) && Option.isSome(teamId)
    ? { keyPath: keyPath.value, keyId: keyId.value, teamId: teamId.value }
    : null;
});

const tokenSuffix = (token: string) => token.slice(-6);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const filePath = path.join(config.stateDir, "direct-push-devices.json");
  const writeLock = yield* Semaphore.make(1);

  let devices: ReadonlyMap<string, Device> = new Map();
  if (yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))) {
    const contents = yield* fs.readFileString(filePath).pipe(Effect.option);
    const decoded = Option.flatMap(contents, decodeDeviceFile);
    if (Option.isSome(decoded)) {
      devices = new Map(decoded.value.devices.map((device) => [device.deviceId, device]));
    } else {
      yield* Effect.logWarning("direct push device file unreadable; starting empty", { filePath });
    }
  }

  // Builds the next list inside the lock so concurrent changes cannot drop each other.
  const update = Effect.fn("DirectPush.update")(
    function* (change: (current: Map<string, Device>) => void) {
      const next = new Map(devices);
      change(next);
      const staging = `${filePath}.tmp-${process.pid}`;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const contents = yield* encodeDeviceFile({ devices: [...next.values()] });
      yield* fs.writeFileString(staging, contents, { mode: 0o600 });
      yield* fs.rename(staging, filePath);
      devices = next;
    },
    Effect.mapError((cause) => new DirectPushStoreError({ cause })),
    writeLock.withPermits(1),
  );

  const registerDevice: DirectPush["Service"]["registerDevice"] = Effect.fn(
    "DirectPush.registerDevice",
  )(function* (input) {
    yield* update((next) => next.set(input.deviceId, input));
    return { deliveryConfigured: (yield* readApnsConfig) !== null };
  });

  const unregisterDevice: DirectPush["Service"]["unregisterDevice"] = Effect.fn(
    "DirectPush.unregisterDevice",
  )(function* (input) {
    if (!devices.has(input.deviceId)) return;
    yield* update((next) => next.delete(input.deviceId));
  });

  let cachedProviderToken: { key: string; token: string; issuedAtMs: number } | undefined;
  const providerToken = Effect.fn("DirectPush.providerToken")(function* (
    apns: NonNullable<Effect.Success<typeof readApnsConfig>>,
  ) {
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const key = `${apns.keyPath}\n${apns.keyId}\n${apns.teamId}`;
    if (
      cachedProviderToken?.key === key &&
      nowMs - cachedProviderToken.issuedAtMs < PROVIDER_TOKEN_TTL_MS
    ) {
      return cachedProviderToken.token;
    }
    const privateKeyPem = yield* fs.readFileString(apns.keyPath);
    const token = yield* Effect.try({
      try: () =>
        signApnsProviderToken({
          privateKeyPem,
          keyId: apns.keyId,
          teamId: apns.teamId,
          issuedAtSeconds: Math.floor(nowMs / 1_000),
        }),
      catch: (cause) => new DirectPushDeliveryError({ stage: "sign", cause }),
    });
    cachedProviderToken = { key, token, issuedAtMs: nowMs };
    return token;
  });

  const sendToDevice = (
    session: ReturnType<typeof connectApns>,
    device: Device,
    providerToken: string,
    payload: unknown,
  ) =>
    Effect.tryPromise({
      try: () =>
        postApnsAlert(session, {
          deviceToken: device.pushToken,
          topic: device.bundleId,
          providerToken,
          payload,
        }),
      catch: (cause) => new DirectPushDeliveryError({ stage: "send", cause }),
    }).pipe(
      Effect.timeout(APNS_REQUEST_TIMEOUT),
      Effect.flatMap((response) => {
        if (response.status === 200) return Effect.succeed(false);
        if (isDeadDeviceToken(response)) return Effect.succeed(true);
        return Effect.logWarning("direct push rejected by APNs", {
          deviceId: device.deviceId,
          tokenSuffix: tokenSuffix(device.pushToken),
          status: response.status,
          reason: response.reason ?? null,
        }).pipe(Effect.as(false));
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("direct push request failed", {
          deviceId: device.deviceId,
          tokenSuffix: tokenSuffix(device.pushToken),
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
    );

  const deliver = Effect.fn("DirectPush.deliver")(function* (
    state: RelayAgentActivityState,
    alert: DirectPushAlert,
  ) {
    const targets = [...devices.values()].filter((device) =>
      deviceWantsAlert(device.preferences, alert.phase),
    );
    if (targets.length === 0) return;
    const apns = yield* readApnsConfig;
    if (apns === null) {
      yield* Effect.logDebug("direct push skipped; APNs key not configured", {
        threadId: state.threadId,
      });
      return;
    }
    const token = yield* providerToken(apns);
    const payload = apnsAlertPayload({
      environmentId: state.environmentId,
      threadId: state.threadId,
      title: alert.title,
      body: alert.body,
    });
    const dead: Array<Device> = [];
    for (const apsEnvironment of ["production", "sandbox"] as const) {
      const group = targets.filter((device) => device.apsEnvironment === apsEnvironment);
      if (group.length === 0) continue;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => connectApns(apsEnvironment)),
        (session) =>
          Effect.forEach(
            group,
            (device) =>
              sendToDevice(session, device, token, payload).pipe(
                Effect.map((isDead) => isDead && dead.push(device)),
              ),
            { concurrency: "unbounded", discard: true },
          ),
        (session) => Effect.sync(() => session.destroy()),
      );
    }
    if (dead.length === 0) return;
    yield* Effect.logInfo("direct push dropping devices APNs no longer accepts", {
      deviceIds: dead.map((device) => device.deviceId),
    });
    yield* update((next) => {
      for (const device of dead) {
        // A device that re-registered with a new token meanwhile stays.
        if (next.get(device.deviceId)?.pushToken === device.pushToken) {
          next.delete(device.deviceId);
        }
      }
    });
  });

  const deliverSafely = (state: RelayAgentActivityState, alert: DirectPushAlert) =>
    deliver(state, alert).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("direct push delivery failed", {
              threadId: state.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // In-memory only: after a restart each thread's first observation is a baseline, not an alert.
  const lastPhaseByThread = new Map<ThreadId, RelayAgentAwarenessPhase | null>();
  const heldCompletions = new Map<ThreadId, object>();

  // Untraced: runs for every awareness event, inside the relay's per-thread publish span.
  const observe: DirectPush["Service"]["observe"] = Effect.fnUntraced(function* (threadId, state) {
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const previousPhase = lastPhaseByThread.get(threadId);
    const phase = state?.phase ?? null;
    lastPhaseByThread.set(threadId, phase);
    // Settling or snoozing projects to null; only a new live phase cancels a held completion.
    if (phase !== null && phase !== "completed") heldCompletions.delete(threadId);
    const alert = directPushAlertFor({ previousPhase, state, nowMs });
    if (alert === null || state === null || devices.size === 0) return;
    if (alert.phase !== "completed") {
      yield* Effect.forkIn(deliverSafely(state, alert), scope);
      return;
    }
    const hold = {};
    heldCompletions.set(threadId, hold);
    yield* Effect.forkIn(
      Effect.sleep(COMPLETION_HOLD).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (heldCompletions.get(threadId) !== hold) return Effect.void;
            heldCompletions.delete(threadId);
            return deliverSafely(state, alert);
          }),
        ),
      ),
      scope,
    );
  });

  return DirectPush.of({ registerDevice, unregisterDevice, observe });
});

export const layer = Layer.effect(DirectPush, make);
