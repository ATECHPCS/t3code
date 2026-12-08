// Fork-only (ATECHPCS): sends APNs alerts straight from this server to self-built iOS apps that
// registered their device token over RPC, since the hosted relay pushes only with upstream's key.
import {
  DirectPushRegisterDeviceInput,
  type DirectPushRegisterDeviceResult,
  type DirectPushRegisterLiveActivityInput,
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
  postApns,
  signApnsProviderToken,
} from "./apns.ts";
import { type DirectPushAlert, deviceWantsAlert, directPushAlertFor } from "./directPushAlerts.ts";
import type { DirectPushRequest } from "./directPushRequests.ts";
import {
  chooseLiveActivityDelivery,
  type LiveActivityDecision,
  type LiveActivityDelivered,
  liveActivityPayload,
  liveActivityPriority,
  makeLiveActivityAggregate,
  shouldPushToStart,
} from "./directPushLiveActivity.ts";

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

export class DirectPushUnknownDeviceError extends Schema.TaggedError<DirectPushUnknownDeviceError>()(
  "DirectPushUnknownDeviceError",
  { deviceId: Schema.String },
) {
  override get message(): string {
    return "Register the device before its Live Activity.";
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
    /** Stores the device's Live Activity update token and paints the card with current work. */
    readonly registerLiveActivity: (
      input: DirectPushRegisterLiveActivityInput,
    ) => Effect.Effect<void, DirectPushStoreError | DirectPushUnknownDeviceError>;
    /** Feeds a thread's projected awareness state; alerts devices on qualifying transitions. */
    readonly observe: (
      threadId: ThreadId,
      state: RelayAgentActivityState | null,
      /** The request behind a waiting state, for notification and Live Activity actions. */
      request: DirectPushRequest | null,
    ) => Effect.Effect<void>;
  }
>()("t3/directPush/DirectPush") {}

const StoredDevice = Schema.Struct({
  ...DirectPushRegisterDeviceInput.fields,
  activityPushToken: Schema.optional(Schema.String),
});
type Device = typeof StoredDevice.Type;

const DeviceFile = Schema.Struct({ devices: Schema.Array(StoredDevice) });
const decodeDeviceFile = Schema.decodeUnknownOption(Schema.fromJsonString(DeviceFile));
const encodeDeviceFile = Schema.encodeEffect(Schema.fromJsonString(DeviceFile));

const PROVIDER_TOKEN_TTL_MS = 50 * 60 * 1_000;
// Matches the relay publisher's hold: a run can end moments before its continuation starts.
const COMPLETION_HOLD = "5 seconds";
const APNS_REQUEST_TIMEOUT = "15 seconds";
const COMPLETION_HOLD_MS = 5_000;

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

const hasLiveActivityTarget = (device: Device) =>
  device.activityPushToken !== undefined || device.pushToStartToken !== undefined;

interface ApnsSend {
  readonly device: Device;
  readonly token: string;
  readonly pushType: "alert" | "liveactivity";
  readonly priority: "5" | "10";
  readonly payload: unknown;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const filePath = path.join(config.stateDir, "direct-push-devices.json");
  const writeLock = yield* Semaphore.make(1);
  // Fork diagnostics: the service's own logs are not kept, so push outcomes go to a small file.
  const journalPath = path.join(config.stateDir, "direct-push.log");
  const encodeJournalLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
  const journal = Effect.fn("DirectPush.journal")(
    function* (event: string, fields: Record<string, unknown>) {
      const info = yield* fs.stat(journalPath).pipe(Effect.option);
      const tooBig = Option.isSome(info) && Number(info.value.size) > 1_000_000;
      const at = DateTime.formatIso(yield* DateTime.now);
      const line = `${yield* encodeJournalLine({ at, event, ...fields })}\n`;
      yield* tooBig
        ? fs.writeFileString(journalPath, line, { mode: 0o600 })
        : fs.writeFileString(journalPath, line, { flag: "a", mode: 0o600 });
    },
    (effect) => Effect.ignore(effect),
  );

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
    yield* journal("register", {
      deviceId: input.deviceId,
      pushTokenSuffix: tokenSuffix(input.pushToken),
      pushToStartTokenSuffix: input.pushToStartToken ? tokenSuffix(input.pushToStartToken) : null,
      liveActivitiesEnabled: input.preferences.liveActivitiesEnabled ?? null,
    });
    yield* update((next) => {
      const activityPushToken = next.get(input.deviceId)?.activityPushToken;
      next.set(input.deviceId, activityPushToken ? { ...input, activityPushToken } : input);
    });
    // A turned-off Live Activity preference ends the card now.
    yield* requestLiveActivitySync;
    return { deliveryConfigured: (yield* readApnsConfig) !== null };
  });

  const unregisterDevice: DirectPush["Service"]["unregisterDevice"] = Effect.fn(
    "DirectPush.unregisterDevice",
  )(function* (input) {
    if (!devices.has(input.deviceId)) return;
    yield* update((next) => next.delete(input.deviceId));
  });

  const registerLiveActivity: DirectPush["Service"]["registerLiveActivity"] = Effect.fn(
    "DirectPush.registerLiveActivity",
  )(function* (input) {
    if (!devices.has(input.deviceId)) {
      return yield* new DirectPushUnknownDeviceError({ deviceId: input.deviceId });
    }
    yield* journal("register-live-activity", {
      deviceId: input.deviceId,
      tokenSuffix: tokenSuffix(input.activityPushToken),
    });
    const previousToken = devices.get(input.deviceId)?.activityPushToken;
    if (previousToken !== input.activityPushToken) {
      if (previousToken) {
        deliveredByToken.delete(previousToken);
        endReadySinceByToken.delete(previousToken);
      }
      yield* update((next) => {
        const device = next.get(input.deviceId);
        if (device)
          next.set(input.deviceId, { ...device, activityPushToken: input.activityPushToken });
      });
    }
    yield* requestLiveActivitySync;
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

  const sendOne = (
    session: ReturnType<typeof connectApns>,
    send: ApnsSend,
    providerToken: string,
  ) =>
    Effect.tryPromise({
      try: () =>
        postApns(session, {
          deviceToken: send.token,
          bundleId: send.device.bundleId,
          pushType: send.pushType,
          priority: send.priority,
          providerToken,
          payload: send.payload,
        }),
      catch: (cause) => new DirectPushDeliveryError({ stage: "send", cause }),
    }).pipe(
      Effect.timeout(APNS_REQUEST_TIMEOUT),
      Effect.tap((response) =>
        journal("apns", {
          deviceId: send.device.deviceId,
          pushType: send.pushType,
          apsEvent: (send.payload as { aps?: { event?: string } }).aps?.event ?? null,
          tokenSuffix: tokenSuffix(send.token),
          status: response.status,
          reason: response.reason ?? null,
        }),
      ),
      Effect.flatMap((response) => {
        if (response.status === 200) return Effect.succeed(false);
        if (isDeadDeviceToken(response)) return Effect.succeed(true);
        return Effect.logWarning("direct push rejected by APNs", {
          deviceId: send.device.deviceId,
          pushType: send.pushType,
          tokenSuffix: tokenSuffix(send.token),
          status: response.status,
          reason: response.reason ?? null,
        }).pipe(Effect.as(false));
      }),
      Effect.catchCause((cause) =>
        journal("apns-failed", {
          deviceId: send.device.deviceId,
          pushType: send.pushType,
          cause: Cause.pretty(cause).slice(0, 500),
        }).pipe(
          Effect.andThen(
            Effect.logWarning("direct push request failed", {
              deviceId: send.device.deviceId,
              pushType: send.pushType,
              tokenSuffix: tokenSuffix(send.token),
              cause: Cause.pretty(cause),
            }),
          ),
          Effect.as(false),
        ),
      ),
    );

  /** Sends over one HTTP/2 session per APNs environment; returns the sends whose token is dead. */
  const sendBatch = Effect.fn("DirectPush.sendBatch")(function* (
    apns: NonNullable<Effect.Success<typeof readApnsConfig>>,
    sends: ReadonlyArray<ApnsSend>,
  ) {
    const token = yield* providerToken(apns);
    const dead: Array<ApnsSend> = [];
    for (const apsEnvironment of ["production", "sandbox"] as const) {
      const group = sends.filter((send) => send.device.apsEnvironment === apsEnvironment);
      if (group.length === 0) continue;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => connectApns(apsEnvironment)),
        (session) =>
          Effect.forEach(
            group,
            (send) =>
              sendOne(session, send, token).pipe(Effect.map((isDead) => isDead && dead.push(send))),
            { concurrency: "unbounded", discard: true },
          ),
        (session) => Effect.sync(() => session.destroy()),
      );
    }
    return dead;
  });

  const deliver = Effect.fn("DirectPush.deliver")(function* (
    state: RelayAgentActivityState,
    alert: DirectPushAlert,
    request: DirectPushRequest | null,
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
    const payload = apnsAlertPayload({
      environmentId: state.environmentId,
      threadId: state.threadId,
      title: alert.title,
      body: alert.body,
      phase: alert.phase,
      request,
    });
    const dead = yield* sendBatch(
      apns,
      targets.map((device) => ({
        device,
        token: device.pushToken,
        pushType: "alert" as const,
        priority: "10" as const,
        payload,
      })),
    );
    if (dead.length === 0) return;
    yield* Effect.logInfo("direct push dropping devices APNs no longer accepts", {
      deviceIds: dead.map((send) => send.device.deviceId),
    });
    yield* update((next) => {
      for (const { device } of dead) {
        // A device that re-registered with a new token meanwhile stays.
        if (next.get(device.deviceId)?.pushToken === device.pushToken) {
          next.delete(device.deviceId);
        }
      }
    });
  });

  const deliverSafely = (
    state: RelayAgentActivityState,
    alert: DirectPushAlert,
    request: DirectPushRequest | null,
  ) =>
    deliver(state, alert, request).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("direct push delivery failed", {
              threadId: state.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // Live Activities: one card per device, painted from every observed thread's latest state.
  const statesByThread = new Map<
    ThreadId,
    { readonly state: RelayAgentActivityState; readonly request: DirectPushRequest | null }
  >();
  // In-memory: after a restart the server paints a stored token again before it may end it.
  const deliveredByToken = new Map<string, LiveActivityDelivered>();
  // Push-to-start, per device. In-memory: a restart may start one more card.
  const startDisarmed = new Set<string>();
  const lastStartAtByDevice = new Map<string, number>();
  const endReadySinceByToken = new Map<string, number>();

  const syncLiveActivitiesOnce = Effect.fn("DirectPush.syncLiveActivities")(function* () {
    const targets = [...devices.values()].filter(hasLiveActivityTarget);
    if (targets.length === 0) return;
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const aggregate = makeLiveActivityAggregate({
      states: [...statesByThread.values()].map((entry) => entry.state),
      requests: new Map(
        [...statesByThread].flatMap(([threadId, entry]) =>
          entry.request ? [[threadId, entry.request] as const] : [],
        ),
      ),
      nowMs,
    });
    const sends: Array<ApnsSend & { readonly decision: LiveActivityDecision }> = [];
    let holdMs: number | null = null;
    // Work stopped: the next stretch of work may start a card again.
    if (aggregate === null || aggregate.activeCount === 0) startDisarmed.clear();
    for (const device of targets) {
      const enabled = device.preferences.liveActivitiesEnabled !== false;
      if (!device.activityPushToken) {
        const startToken = device.pushToStartToken;
        if (
          startToken === undefined ||
          aggregate === null ||
          !shouldPushToStart({
            enabled,
            aggregate,
            armed: !startDisarmed.has(device.deviceId),
            lastStartAtMs: lastStartAtByDevice.get(device.deviceId) ?? null,
            nowMs,
          })
        ) {
          continue;
        }
        const decision = { kind: "start" as const, aggregate };
        sends.push({
          device,
          token: startToken,
          pushType: "liveactivity",
          priority: liveActivityPriority(decision),
          payload: liveActivityPayload({ decision, nowSeconds: Math.floor(nowMs / 1_000) }),
          decision,
        });
        continue;
      }
      const token = device.activityPushToken;
      const decision = chooseLiveActivityDelivery({
        enabled,
        aggregate,
        delivered: deliveredByToken.get(token) ?? null,
        nowMs,
      });
      // Like completion alerts, hold a finished card: a run can end moments before its continuation.
      if (decision?.kind === "end" && decision.aggregate !== null) {
        const readySince = endReadySinceByToken.get(token) ?? nowMs;
        endReadySinceByToken.set(token, readySince);
        const remainingMs = readySince + COMPLETION_HOLD_MS - nowMs;
        if (remainingMs > 0) {
          holdMs = Math.min(holdMs ?? remainingMs, remainingMs);
          continue;
        }
      } else {
        endReadySinceByToken.delete(token);
      }
      if (decision === null) continue;
      sends.push({
        device,
        token,
        pushType: "liveactivity",
        priority: liveActivityPriority(decision),
        payload: liveActivityPayload({ decision, nowSeconds: Math.floor(nowMs / 1_000) }),
        decision,
      });
    }
    if (holdMs !== null) {
      yield* Effect.forkIn(
        Effect.sleep(holdMs).pipe(Effect.andThen(requestLiveActivitySync)),
        scope,
      );
    }
    if (sends.length === 0) return;
    const apns = yield* readApnsConfig;
    if (apns === null) return;
    const dead = new Set(yield* sendBatch(apns, sends));
    const finished: Array<string> = [];
    const deadStartTokens: Array<string> = [];
    for (const send of sends) {
      if (send.decision.kind === "start") {
        if (dead.has(send)) {
          deadStartTokens.push(send.token);
        } else {
          // Sent or failed alike: don't retry a start for this stretch of work.
          startDisarmed.add(send.device.deviceId);
          lastStartAtByDevice.set(send.device.deviceId, nowMs);
        }
        continue;
      }
      if (dead.has(send) || send.decision.kind === "end") {
        finished.push(send.token);
        deliveredByToken.delete(send.token);
        endReadySinceByToken.delete(send.token);
      } else {
        deliveredByToken.set(send.token, {
          aggregate: send.decision.aggregate,
          deliveredAtMs: nowMs,
        });
      }
    }
    if (finished.length === 0 && deadStartTokens.length === 0) return;
    yield* update((next) => {
      for (const device of next.values()) {
        if (device.activityPushToken && finished.includes(device.activityPushToken)) {
          const { activityPushToken: _ended, ...rest } = device;
          next.set(device.deviceId, rest);
        }
        if (device.pushToStartToken && deadStartTokens.includes(device.pushToStartToken)) {
          const { pushToStartToken: _dead, ...rest } = next.get(device.deviceId)!;
          next.set(device.deviceId, rest);
        }
      }
    });
  });

  // Coalesces bursts of awareness events into one pass at a time.
  let syncRunning = false;
  let syncPending = false;
  const runLiveActivitySync: Effect.Effect<void> = Effect.suspend(() => {
    syncPending = false;
    return syncLiveActivitiesOnce().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("direct push live activity sync failed", {
              cause: Cause.pretty(cause),
            }),
      ),
      Effect.andThen(
        Effect.suspend(() => {
          if (syncPending) return runLiveActivitySync;
          syncRunning = false;
          return Effect.void;
        }),
      ),
    );
  });
  const requestLiveActivitySync: Effect.Effect<void> = Effect.suspend(() => {
    if (![...devices.values()].some(hasLiveActivityTarget)) return Effect.void;
    if (syncRunning) {
      syncPending = true;
      return Effect.void;
    }
    syncRunning = true;
    return Effect.forkIn(
      runLiveActivitySync.pipe(Effect.ensuring(Effect.sync(() => (syncRunning = false)))),
      scope,
    ).pipe(Effect.asVoid);
  });

  // Awareness events only arrive on changes; a steady run needs a clock to keep its card fresh.
  yield* Effect.forkIn(
    Effect.sleep(60_000).pipe(Effect.andThen(requestLiveActivitySync), Effect.forever),
    scope,
  );

  // In-memory only: after a restart each thread's first observation is a baseline, not an alert.
  const lastPhaseByThread = new Map<ThreadId, RelayAgentAwarenessPhase | null>();
  const heldCompletions = new Map<ThreadId, object>();

  // Untraced: runs for every awareness event, inside the relay's per-thread publish span.
  const observe: DirectPush["Service"]["observe"] = Effect.fnUntraced(
    function* (threadId, state, request) {
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      const previousPhase = lastPhaseByThread.get(threadId);
      const phase = state?.phase ?? null;
      lastPhaseByThread.set(threadId, phase);
      if (state === null) statesByThread.delete(threadId);
      else statesByThread.set(threadId, { state, request });
      yield* requestLiveActivitySync;
      // Settling or snoozing projects to null; only a new live phase cancels a held completion.
      if (phase !== null && phase !== "completed") heldCompletions.delete(threadId);
      const alert = directPushAlertFor({ previousPhase, state, nowMs });
      if (alert === null || state === null || devices.size === 0) return;
      if (alert.phase !== "completed") {
        yield* Effect.forkIn(deliverSafely(state, alert, request), scope);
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
              return deliverSafely(state, alert, null);
            }),
          ),
        ),
        scope,
      );
    },
  );

  return DirectPush.of({ registerDevice, unregisterDevice, registerLiveActivity, observe });
});

export const layer = Layer.effect(DirectPush, make);
