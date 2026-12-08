"use strict";

// Fork-only Siri intents (modules/t3-siri): compiles the app-target file that holds the App
// Intents (Siri only finds them there) and starts React Native for a background launch
// (withHeadlessReactApp), and adds "T3 Code" as a spoken name for the fork's app.

const path = require("node:path");
const { withInfoPlist } = require("expo/config-plugins");

const { withAppTargetSwiftFile, withHeadlessReactApp } = require("./withHeadlessReactApp.cjs");

const SUPPORT_FILE = "T3SiriAppSupport.swift";

function withSpokenAppName(config, spokenName) {
  return withInfoPlist(config, (mod) => {
    mod.modResults.INAlternativeAppNames = [{ INAlternativeAppName: spokenName }];
    // Read by modules/t3-siri (T3QuickActions.swift): answers from notifications and the card.
    mod.modResults.T3QuickAnswersEnabled = true;
    return mod;
  });
}

module.exports = function withSiri(config, { spokenName = "T3 Code" } = {}) {
  config = withSpokenAppName(config, spokenName);
  config = withHeadlessReactApp(config);
  return withAppTargetSwiftFile(config, path.join(__dirname, "siri", SUPPORT_FILE));
};
