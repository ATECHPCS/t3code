// Fork-only (ATECHPCS): a self-built mobile app cannot receive pushes from the hosted
// relay, whose APNs key belongs to the upstream Apple team. The app registers its
// APNs token with the environment over this RPC and the server sends alerts itself.
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DIRECT_PUSH_WS_METHODS = {
  registerDevice: "directPush.registerDevice",
  unregisterDevice: "directPush.unregisterDevice",
} as const;

export const DirectPushPreferences = Schema.Struct({
  notificationsEnabled: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnInput: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnFailure: Schema.Boolean,
});
export type DirectPushPreferences = typeof DirectPushPreferences.Type;

export const DirectPushRegisterDeviceInput = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isMaxLength(200)),
  platform: Schema.Literal("ios"),
  /** Hex APNs device token from getDevicePushTokenAsync. */
  pushToken: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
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

export class DirectPushError extends Schema.TaggedError<DirectPushError>()("DirectPushError", {
  message: Schema.String,
}) {}
