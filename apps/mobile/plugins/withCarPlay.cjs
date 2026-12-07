"use strict";

// Fork-only CarPlay voice screen (modules/t3-carplay): declares the CarPlay scene, compiles the
// app-target support file that starts React Native for a CarPlay launch, and lets SceneDelegate
// adopt that app. The entitlement is opt-in: device builds fail to sign until Apple grants it.

const fs = require("node:fs");
const path = require("node:path");
const {
  IOSConfig,
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const SUPPORT_FILE = "T3CarPlayAppSupport.swift";
const CARPLAY_SCENE_ROLE = "CPTemplateApplicationSceneSessionRoleApplication";
const CARPLAY_ENTITLEMENT = "com.apple.developer.carplay-voice-based-conversation";

const SCENE_DELEGATE_ANCHOR = "  // Extension point for config plugins.\n";
const SCENE_DELEGATE_MARKER = "  // t3code: adopt a React Native app that CarPlay started.\n";
const SCENE_DELEGATE_ADOPTION = `${SCENE_DELEGATE_MARKER}  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene,
          let window = T3CarPlayAppSupport.adoptHeadlessApp(in: windowScene) else {
      super.scene(scene, willConnectTo: session, options: connectionOptions)
      return
    }
    self.window = window
    self.scene(scene, openURLContexts: connectionOptions.urlContexts)
    connectionOptions.userActivities.forEach { self.scene(scene, continue: $0) }
    if let shortcutItem = connectionOptions.shortcutItem {
      self.windowScene(windowScene, performActionFor: shortcutItem) { _ in }
    }
  }
`;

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

function withAppSupportSources(config) {
  return withDangerousMod(config, [
    "ios",
    (mod) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
      const appDir = path.join(mod.modRequest.platformProjectRoot, projectName);
      fs.copyFileSync(
        path.join(__dirname, "carplay", SUPPORT_FILE),
        path.join(appDir, SUPPORT_FILE),
      );

      const sceneDelegatePath = path.join(appDir, "SceneDelegate.swift");
      const sceneDelegate = fs.readFileSync(sceneDelegatePath, "utf8");
      if (sceneDelegate.includes(SCENE_DELEGATE_MARKER)) return mod;
      if (!sceneDelegate.includes(SCENE_DELEGATE_ANCHOR)) {
        throw new Error("withCarPlay: SceneDelegate.swift lost its config-plugin extension point.");
      }
      fs.writeFileSync(
        sceneDelegatePath,
        `import UIKit\n${sceneDelegate.replace(
          SCENE_DELEGATE_ANCHOR,
          `${SCENE_DELEGATE_ANCHOR}${SCENE_DELEGATE_ADOPTION}`,
        )}`,
      );
      return mod;
    },
  ]);
}

function withAppSupportTarget(config) {
  return withXcodeProject(config, (mod) => {
    const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
    const filepath = `${projectName}/${SUPPORT_FILE}`;
    if (!mod.modResults.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath,
        groupName: projectName,
        project: mod.modResults,
      });
    }
    return mod;
  });
}

module.exports = function withCarPlay(config, { entitlement = false } = {}) {
  config = withCarPlayScene(config);
  config = withAppSupportSources(config);
  config = withAppSupportTarget(config);
  return entitlement ? withCarPlayEntitlement(config) : config;
};
