import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import { WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../../connection/runtime";
import { loadOrCreateAgentAwarenessDeviceId, loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceConnections } from "../../state/workspace";
import { getSiriModule } from "../../native/siri";
import { addAgentPushToStartTokenListener, getAgentLiveActivities } from "./agentLiveActivity";
import { resolveApsEnvironment } from "./registrationPayload";

// Fork-only: this build's bundle ID is outside the hosted relay's APNs team, so each
// connected environment sends our alerts itself (see packages/contracts/src/directPush.ts).
const registerDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:direct-push:register-device",
  tag: WS_METHODS.directPushRegisterDevice,
});

const registerLiveActivity = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:direct-push:register-live-activity",
  tag: WS_METHODS.directPushRegisterLiveActivity,
});

export function isDirectPushBuild(): boolean {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.directPush === true;
}

const sentRegistrationByEnvironment = new Map<EnvironmentId, string>();
const sentActivityTokenByEnvironment = new Map<EnvironmentId, string>();
let lastPushToken: string | null = null;
let lastPushToStartToken: string | null = null;
/** Cards whose update-token changes already trigger a sync; a token rotates without notice. */
const observedActivityIds = new Set<string>();
let syncing: Promise<void> | null = null;
let syncAgain = false;

async function readPushToken(observed?: string): Promise<string | null> {
  if (observed) {
    lastPushToken = observed;
    return observed;
  }
  if (lastPushToken) return lastPushToken;
  try {
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type === "ios" && typeof token.data === "string" && token.data.trim()) {
      lastPushToken = token.data.trim();
    }
  } catch (error) {
    console.warn("[direct-push] push token lookup failed", error);
  }
  return lastPushToken;
}

// The app keeps at most one Agent card; its update token goes to every connected server.
// A card the server started by push-to-start shows up here too, once the app runs.
async function readActivityPushToken(): Promise<string | null> {
  try {
    const [activity] = getAgentLiveActivities();
    if (activity && !observedActivityIds.has(activity.getId())) {
      observedActivityIds.add(activity.getId());
      activity.addPushTokenListener((event) => {
        if (event.pushToken) void syncDirectPushRegistration();
      });
    }
    return (await activity?.getPushToken()) ?? null;
  } catch (error) {
    console.warn("[direct-push] live activity token lookup failed", error);
    return null;
  }
}

async function syncOnce(observedPushToken?: string): Promise<void> {
  let permissions = await Notifications.getPermissionsAsync();
  // Builds without T3 Connect hide the Notifications settings screen, so nothing else asks.
  if (!permissions.granted && permissions.canAskAgain) {
    permissions = await Notifications.requestPermissionsAsync({
      ios: { allowAlert: true, allowBadge: true, allowSound: true },
    });
  }
  if (!permissions.granted) return;
  const pushToken = await readPushToken(observedPushToken);
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier;
  if (!pushToken || !bundleId) return;
  const deviceId = await loadOrCreateAgentAwarenessDeviceId();
  const preferences = await loadPreferences().catch(() => null);
  const liveActivitiesEnabled = preferences?.liveActivitiesEnabled !== false;
  const activityPushToken = liveActivitiesEnabled ? await readActivityPushToken() : null;
  if (liveActivitiesEnabled && !lastPushToStartToken) {
    // iOS may issue the token once; the native side keeps it across launches.
    lastPushToStartToken =
      (await getSiriModule()
        ?.getPushToStartToken()
        .catch(() => null)) ?? null;
  }
  const input = {
    deviceId,
    label: Constants.deviceName ?? "iPhone",
    platform: "ios" as const,
    pushToken,
    ...(liveActivitiesEnabled && lastPushToStartToken
      ? { pushToStartToken: lastPushToStartToken }
      : {}),
    bundleId,
    apsEnvironment: resolveApsEnvironment(Constants.expoConfig?.extra?.appVariant),
    preferences: {
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
      liveActivitiesEnabled,
    },
  };
  const fingerprint = JSON.stringify(input);
  const connected = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .filter((environment) => environment.connectionState === "connected");
  for (const { environmentId } of connected) {
    if (sentRegistrationByEnvironment.get(environmentId) !== fingerprint) {
      const result = await runAtomCommand(
        appAtomRegistry,
        registerDevice,
        { environmentId, input },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success") {
        // Servers without the fork's patch reject the method; retry on the next trigger.
        console.warn("[direct-push] registration failed", environmentId);
        continue;
      }
      sentRegistrationByEnvironment.set(environmentId, fingerprint);
    }
    if (!activityPushToken) continue;
    if (sentActivityTokenByEnvironment.get(environmentId) === activityPushToken) continue;
    const result = await runAtomCommand(
      appAtomRegistry,
      registerLiveActivity,
      { environmentId, input: { deviceId, activityPushToken } },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Success") {
      sentActivityTokenByEnvironment.set(environmentId, activityPushToken);
    } else {
      console.warn("[direct-push] live activity registration failed", environmentId);
    }
  }
}

/** Registers this device with every connected environment; coalesces overlapping calls. */
export function syncDirectPushRegistration(observedPushToken?: string): Promise<void> {
  if (!isDirectPushBuild()) return Promise.resolve();
  if (observedPushToken) lastPushToken = observedPushToken;
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  syncing = (async () => {
    try {
      do {
        syncAgain = false;
        await syncOnce(observedPushToken).catch((error: unknown) => {
          console.warn("[direct-push] registration sync failed", error);
        });
      } while (syncAgain);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

export function installDirectPushRegistration(): () => void {
  if (!isDirectPushBuild()) return () => {};
  void syncDirectPushRegistration();
  const unsubscribeEnvironments = appAtomRegistry.subscribe(
    workspaceConnections.environmentsAtom,
    () => void syncDirectPushRegistration(),
  );
  const tokenSubscription = Notifications.addPushTokenListener((token) => {
    if (token.type === "ios" && typeof token.data === "string" && token.data.trim()) {
      void syncDirectPushRegistration(token.data.trim());
    }
  });
  const pushToStartSubscription = addAgentPushToStartTokenListener((token) => {
    if (token === lastPushToStartToken) return;
    lastPushToStartToken = token;
    void syncDirectPushRegistration();
  });
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    // A server restart forgets nothing (devices are stored), but a reinstall rotates the token.
    sentRegistrationByEnvironment.clear();
    sentActivityTokenByEnvironment.clear();
    void syncDirectPushRegistration();
  });
  return () => {
    unsubscribeEnvironments();
    tokenSubscription.remove();
    pushToStartSubscription.remove();
    appStateSubscription.remove();
  };
}
