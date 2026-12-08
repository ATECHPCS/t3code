// Fork-only (ATECHPCS): a self-built mobile app cannot receive pushes from the hosted
// relay, whose APNs key belongs to the upstream Apple team. The app registers its
// APNs token with the environment over this RPC and the server sends alerts itself.
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DIRECT_PUSH_WS_METHODS = {
  registerDevice: "directPush.registerDevice",
  unregisterDevice: "directPush.unregisterDevice",
  registerLiveActivity: "directPush.registerLiveActivity",
} as const;

export const DirectPushPreferences = Schema.Struct({
  notificationsEnabled: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
  /** Absent from builds before Live Activity support; treated as enabled. */
  liveActivitiesEnabled: Schema.optional(Schema.Boolean),
});
export type DirectPushPreferences = typeof DirectPushPreferences.Type;

export const DirectPushRegisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isMaxLength(200)),
  platform: Schema.Literal("ios"),
  /** Hex APNs device token from getDevicePushTokenAsync. */
  pushToken: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  /**
   * Hex ActivityKit push-to-start token for the Agent Live Activity (iOS 17.2+), so the server can
   * start the card when work begins while the app is closed. Absent from older builds.
   */
  pushToStartToken: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  bundleId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  apsEnvironment: Schema.Literals(["sandbox", "production"]),
  preferences: DirectPushPreferences,
});
export type DirectPushRegisterDeviceInput = typeof DirectPushRegisterDeviceInput.Type;

export const DirectPushRegisterDeviceResult = Schema.Struct({
  /** False when the server has no APNs key configured; the device is still stored. */
  deliveryConfigured: Schema.Boolean,
});
export type DirectPushRegisterDeviceResult = typeof DirectPushRegisterDeviceResult.Type;

export const DirectPushUnregisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type DirectPushUnregisterDeviceInput = typeof DirectPushUnregisterDeviceInput.Type;

/**
 * Mirrors the relay's RelayLiveActivityRegistrationRequest: the update token of the one Agent
 * Live Activity on a device registered with directPush.registerDevice. The server updates and
 * ends that activity; a new token replaces the old one.
 */
export const DirectPushRegisterLiveActivityInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  activityPushToken: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
});
export type DirectPushRegisterLiveActivityInput = typeof DirectPushRegisterLiveActivityInput.Type;

export class DirectPushError extends Schema.TaggedError<DirectPushError>()("DirectPushError", {
  message: Schema.String,
}) {}
