import Constants from "expo-constants";
import { Platform } from "react-native";

/** The fork build declares the CarPlay scene (app.config.ts `extra.carPlay`). */
export function isCarPlayBuild(): boolean {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.carPlay === true;
}
