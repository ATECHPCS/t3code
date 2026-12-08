import { requireOptionalNativeModule } from "expo";

/** A thread Siri can name, cached natively so it resolves before JS runs. */
export interface SiriWaitingThread {
  readonly key: string;
  readonly title: string;
  readonly state: "approval" | "input";
  /** Spoken status, such as "Needs approval · t3code". */
  readonly detail: string;
}

export type SiriRequestKind =
  | "summary"
  | "describeApproval"
  | "approve"
  | "deny"
  | "reply"
  /** A card the server started by push-to-start has an update token to register. */
  | "syncLiveActivity";

export interface SiriNativeEvents {
  /** An App Intent, notification action or Live Activity button needs the app. */
  readonly onSiriRequest: {
    readonly id: string;
    readonly kind: SiriRequestKind;
    /** Siri names threads by cache key; notifications and the Live Activity by ids. */
    readonly threadKey: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly text: string;
    readonly requestId: string;
  };
}

/** modules/t3-siri: the cache and request bridge behind the App Intents. */
export interface SiriNativeModule {
  /** Call once listeners are attached; intents wait for it after a background launch. */
  markReady(): Promise<void>;
  setWaitingThreads(threads: ReadonlyArray<SiriWaitingThread>): Promise<void>;
  /** `result.spoken` is what Siri says; `error` is spoken as a failure. */
  resolveRequest(
    id: string,
    result: Readonly<Record<string, string>> | null,
    error: string | null,
  ): Promise<void>;
  /** The saved Live Activity push-to-start token, or null before iOS issues one. */
  getPushToStartToken(): Promise<string | null>;
  addListener<Name extends keyof SiriNativeEvents>(
    eventName: Name,
    listener: (event: SiriNativeEvents[Name]) => void,
  ): { remove(): void };
}

/** Null on Android and in iOS builds without the module. */
export function getSiriModule(): SiriNativeModule | null {
  return requireOptionalNativeModule<SiriNativeModule>("T3Siri");
}
