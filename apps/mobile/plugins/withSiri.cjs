"use strict";

// Fork-only Siri intents (modules/t3-siri): compiles the app-target file that holds the App
// Intents (Siri only finds them there) and starts React Native for a background launch, lets
// SceneDelegate adopt that app, and adds "T3 Code" as a spoken name for the fork's app.

const fs = require("node:fs");
const path = require("node:path");
const {
  IOSConfig,
  withDangerousMod,
  withInfoPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const SUPPORT_FILE = "T3SiriAppSupport.swift";

const SCENE_DELEGATE_ANCHOR = "  // Extension point for config plugins.\n";
const SCENE_DELEGATE_MARKER = "  // t3code: adopt a React Native app that Siri started.\n";
const SCENE_DELEGATE_ADOPTION = `${SCENE_DELEGATE_MARKER}  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene,
          let window = T3SiriAppSupport.adoptHeadlessApp(in: windowScene) else {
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

function withSpokenAppName(config, spokenName) {
  return withInfoPlist(config, (mod) => {
    mod.modResults.INAlternativeAppNames = [{ INAlternativeAppName: spokenName }];
    // Read by modules/t3-siri (T3QuickActions.swift): answers from notifications and the card.
    mod.modResults.T3QuickAnswersEnabled = true;
    return mod;
  });
}

function withAppSupportSources(config) {
  return withDangerousMod(config, [
    "ios",
    (mod) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
      const appDir = path.join(mod.modRequest.platformProjectRoot, projectName);
      fs.copyFileSync(path.join(__dirname, "siri", SUPPORT_FILE), path.join(appDir, SUPPORT_FILE));

      const sceneDelegatePath = path.join(appDir, "SceneDelegate.swift");
      const sceneDelegate = fs.readFileSync(sceneDelegatePath, "utf8");
      if (sceneDelegate.includes(SCENE_DELEGATE_MARKER)) return mod;
      if (!sceneDelegate.includes(SCENE_DELEGATE_ANCHOR)) {
        throw new Error("withSiri: SceneDelegate.swift lost its config-plugin extension point.");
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

module.exports = function withSiri(config, { spokenName = "T3 Code" } = {}) {
  config = withSpokenAppName(config, spokenName);
  config = withAppSupportSources(config);
  return withAppSupportTarget(config);
};
