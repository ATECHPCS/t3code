// Copied into the app target by plugins/withCarPlay.cjs: starting React
// Native needs the app delegate's factory, which the T3CarPlay pod can't see
// (T3HeadlessReactApp.swift).
internal import T3CarPlay
import UIKit

/// Starts React Native when CarPlay launches T3 Code before its phone screen exists.
@objc(T3CarPlayAppSupport)
final class T3CarPlayAppSupport: NSObject, T3CarPlayAppSupporting {
  @MainActor static func startReactRuntime() {
    T3HeadlessReactApp.start()
  }
}
