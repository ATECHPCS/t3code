"use strict";

// Shared by withSiri and withCarPlay: compiles T3HeadlessReactApp.swift into the app target and
// lets SceneDelegate adopt a React Native app that Siri or CarPlay started before the phone
// screen. Safe to apply more than once; SceneDelegate gets a single override.

const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const SUPPORT_FILE = "T3HeadlessReactApp.swift";

const SCENE_DELEGATE_ANCHOR = "  // Extension point for config plugins.\n";
const SCENE_DELEGATE_MARKER =
  "  // t3code: adopt a React Native app that Siri or CarPlay started.\n";
const SCENE_DELEGATE_ADOPTION = `${SCENE_DELEGATE_MARKER}  override func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene,
          let window = T3HeadlessReactApp.adopt(in: windowScene) else {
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

/** Copies an app-target Swift file next to AppDelegate and adds it to the app's sources. */
function withAppTargetSwiftFile(config, sourcePath) {
  const fileName = path.basename(sourcePath);
  config = withDangerousMod(config, [
    "ios",
    (mod) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
      const appDir = path.join(mod.modRequest.platformProjectRoot, projectName);
      fs.copyFileSync(sourcePath, path.join(appDir, fileName));
      return mod;
    },
  ]);
  return withXcodeProject(config, (mod) => {
    const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
    const filepath = `${projectName}/${fileName}`;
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

function withSceneDelegateAdoption(config) {
  return withDangerousMod(config, [
    "ios",
    (mod) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot);
      const sceneDelegatePath = path.join(
        mod.modRequest.platformProjectRoot,
        projectName,
        "SceneDelegate.swift",
      );
      const sceneDelegate = fs.readFileSync(sceneDelegatePath, "utf8");
      if (sceneDelegate.includes(SCENE_DELEGATE_MARKER)) return mod;
      if (!sceneDelegate.includes(SCENE_DELEGATE_ANCHOR)) {
        throw new Error(
          "withHeadlessReactApp: SceneDelegate.swift lost its config-plugin extension point.",
        );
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

function withHeadlessReactApp(config) {
  config = withAppTargetSwiftFile(config, path.join(__dirname, "headless", SUPPORT_FILE));
  return withSceneDelegateAdoption(config);
}

module.exports = { withHeadlessReactApp, withAppTargetSwiftFile };
