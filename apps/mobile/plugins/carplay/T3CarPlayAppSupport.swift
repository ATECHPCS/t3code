// Copied into the app target by plugins/withCarPlay.cjs: starting React
// Native needs the app delegate's factory, which the T3CarPlay pod can't see.
internal import Expo
import React
internal import T3CarPlay
import UIKit

/// Starts React Native when CarPlay launches T3 Code before its phone screen
/// exists, and hands that running app to the phone screen later, so there is
/// only ever one React tree.
@objc(T3CarPlayAppSupport)
final class T3CarPlayAppSupport: NSObject, T3CarPlayAppSupporting {
  @MainActor private static var headlessWindow: UIWindow?

  @MainActor static func startReactRuntime() {
    guard headlessWindow == nil,
          let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
          let factory = provider.reactNativeFactory,
          provider.window?.rootViewController == nil else {
      return
    }
    // Never shown; it owns the root view controller until a phone scene
    // adopts it. expo-updates looks for the app delegate's window.
    let window = UIWindow(frame: UIScreen.main.bounds)
    headlessWindow = window
    provider.window = window
    factory.startReactNative(
      withModuleName: provider.reactNativeFactoryModuleName,
      in: window,
      launchOptions: nil
    )
  }

  /// Moves a headless app into the connecting phone scene. Returns nil when
  /// nothing started headless, so the scene delegate starts React Native itself.
  @MainActor static func adoptHeadlessApp(in windowScene: UIWindowScene) -> UIWindow? {
    guard let headless = headlessWindow,
          let rootViewController = headless.rootViewController,
          let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider else {
      return nil
    }
    headlessWindow = nil
    headless.rootViewController = nil
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = rootViewController
    provider.window = window
    window.makeKeyAndVisible()
    return window
  }
}
