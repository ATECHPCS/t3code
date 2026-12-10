import { requireOptionalNativeModule } from "expo";

export interface CarPlayPromptButton {
  readonly id: string;
  readonly title: string;
  /** SF Symbol name. */
  readonly systemImage: string;
}

export interface CarPlayPrompt {
  readonly title: string;
  readonly listening: boolean;
  readonly buttons: ReadonlyArray<CarPlayPromptButton>;
}

export interface CarPlayListenRequest {
  readonly endSilenceMs: number;
  readonly startTimeoutMs: number;
  readonly maxDurationMs: number;
  readonly hints: ReadonlyArray<string>;
}

export type CarPlayListenOutcome =
  | { readonly type: "speech"; readonly transcript: string }
  | { readonly type: "button"; readonly buttonId: string }
  | { readonly type: "no-speech" };

export interface CarPlayListChoice {
  readonly key: string;
  readonly title: string;
  readonly detail: string | null;
  /** A colored status dot before the title: needs you, working, or done. */
  readonly dot: "attention" | "working" | "done" | null;
}

export interface CarPlayNativeEvents {
  /** The CarPlay screen connected or went away. */
  readonly onCarPlaySession: { readonly connected: boolean };
  /** A voice screen button was tapped. */
  readonly onVoiceButton: { readonly buttonId: string };
}

/** modules/t3-carplay: the CarPlay voice screen and lists, speech output and on-device listening. */
export interface CarPlayNativeModule {
  /** Call once listeners are attached; native announces a connected screen then. */
  markReady(): Promise<void>;
  showPrompt(prompt: CarPlayPrompt): Promise<void>;
  speak(text: string): Promise<void>;
  stopSpeaking(): Promise<void>;
  listen(request: CarPlayListenRequest): Promise<CarPlayListenOutcome>;
  stopListening(buttonId: string, keepTranscript: boolean): Promise<void>;
  /** Pushes a tappable list; null when the driver backs out. */
  choose(title: string, choices: ReadonlyArray<CarPlayListChoice>): Promise<string | null>;
  /** Apple's on-device model shortens a reply for reading aloud; null when it can't run. */
  summarize(text: string): Promise<string | null>;
  /** Releases the audio session; CarPlay asks voice apps not to hold it idle. */
  endConversation(): Promise<void>;
  addListener<Name extends keyof CarPlayNativeEvents>(
    eventName: Name,
    listener: (event: CarPlayNativeEvents[Name]) => void,
  ): { remove(): void };
}

/** Null on Android and in iOS builds without the module. */
export function getCarPlayModule(): CarPlayNativeModule | null {
  return requireOptionalNativeModule<CarPlayNativeModule>("T3CarPlay");
}
