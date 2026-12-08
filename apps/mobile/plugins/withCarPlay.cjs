"use strict";

// Fork-only CarPlay voice screen (modules/t3-carplay): declares the CarPlay scene, compiles the
// app-target support file that starts React Native for a CarPlay launch (withHeadlessReactApp). The entitlement is opt-in: device builds fail to sign until Apple grants it.

const path = require("node:path");
const { withEntitlementsPlist, withInfoPlist } = require("expo/config-plugins");

const { withAppTargetSwiftFile, withHeadlessReactApp } = require("./withHeadlessReactApp.cjs");

const SUPPORT_FILE = "T3CarPlayAppSupport.swift";
const CARPLAY_SCENE_ROLE = "CPTemplateApplicationSceneSessionRoleApplication";
const CARPLAY_ENTITLEMENT = "com.apple.developer.carplay-voice-based-conversation";

function withCarPlayScene(config) {
  return withInfoPlist(config, (mod) => {
    const configurations = mod.modResults.UIApplicationSceneManifest?.UISceneConfigurations;
    if (!configurations) {
      // Introspection reads the config without the template's Info.plist.
      if (mod.modRequest.introspect) return mod;
      throw new Error("withCarPlay: the template's UIApplicationSceneManifest is missing.");
    }
    configurations[CARPLAY_SCENE_ROLE] = [
      {
        UISceneClassName: "CPTemplateApplicationScene",
        UISceneConfigurationName: "CarPlay",
        UISceneDelegateClassName: "T3CarPlaySceneDelegate",
      },
    ];
    return mod;
  });
}

function withCarPlayEntitlement(config) {
  return withEntitlementsPlist(config, (mod) => {
    mod.modResults[CARPLAY_ENTITLEMENT] = true;
    return mod;
  });
}

module.exports = function withCarPlay(config, { entitlement = false } = {}) {
  config = withCarPlayScene(config);
  config = withHeadlessReactApp(config);
  config = withAppTargetSwiftFile(config, path.join(__dirname, "carplay", SUPPORT_FILE));
  return entitlement ? withCarPlayEntitlement(config) : config;
};
