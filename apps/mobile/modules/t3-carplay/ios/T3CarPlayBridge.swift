import CarPlay
import Foundation

/// Code compiled into the app target, where React Native's factory lives.
/// The bridge finds it by name so this pod does not depend on the app.
@objc(T3CarPlayAppSupporting)
public protocol T3CarPlayAppSupporting: AnyObject {
  /// Starts React Native without a phone window, for a launch from CarPlay.
  @MainActor static func startReactRuntime()
}

/// Shared state between the JS module and the CarPlay scene. JS owns the
/// lists and the conversation; native code keeps the screens and the audio.
@MainActor
public final class T3CarPlayBridge {
  public static let shared = T3CarPlayBridge()

  private static let readyTimeout: Duration = .seconds(20)

  weak var module: T3CarPlayModule?
  private(set) var screen: CarPlayVoiceScreen?
  let speaker = VoiceSpeaker()
  private var listenerStorage: AnyObject?
  private var jsReady = false
  private var readyWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]

  private init() {}

  @available(iOS 26.0, *)
  var listener: VoiceListener {
    if let existing = listenerStorage as? VoiceListener {
      return existing
    }
    let created = VoiceListener()
    listenerStorage = created
    return created
  }

  private var appSupport: T3CarPlayAppSupporting.Type? {
    NSClassFromString("T3CarPlayAppSupport") as? T3CarPlayAppSupporting.Type
  }

  // MARK: JS lifecycle

  func moduleWillUnload(_ module: T3CarPlayModule) {
    guard self.module === module else { return }
    self.module = nil
    jsReady = false
    stopVoice()
  }

  /// JS subscribed to events and can drive the screen.
  func markReady(module: T3CarPlayModule) {
    self.module = module
    jsReady = true
    for waiter in readyWaiters.values {
      waiter.resume(returning: true)
    }
    readyWaiters.removeAll()
    if screen != nil {
      module.sendEvent(T3CarPlayModule.sessionEvent, ["connected": true])
    }
  }

  /// Starts React Native when needed and waits until JS can answer.
  func ensureReady() async -> Bool {
    if jsReady { return true }
    appSupport?.startReactRuntime()
    let id = UUID()
    return await withCheckedContinuation { continuation in
      readyWaiters[id] = continuation
      Task { @MainActor in
        try? await Task.sleep(for: Self.readyTimeout)
        if let waiter = self.readyWaiters.removeValue(forKey: id) {
          waiter.resume(returning: false)
        }
      }
    }
  }

  // MARK: CarPlay

  func carPlayDidConnect(_ interfaceController: CPInterfaceController) {
    let screen = CarPlayVoiceScreen(
      interfaceController: interfaceController,
      onButton: { [weak self] buttonId in
        self?.module?.sendEvent(T3CarPlayModule.buttonEvent, ["buttonId": buttonId])
      },
      onSelect: { [weak self] key in
        self?.module?.sendEvent(T3CarPlayModule.selectEvent, ["key": key])
      },
      onVoiceClosed: { [weak self] in
        self?.module?.sendEvent(T3CarPlayModule.voiceClosedEvent, [:])
      }
    )
    self.screen = screen
    if jsReady {
      module?.sendEvent(T3CarPlayModule.sessionEvent, ["connected": true])
      return
    }
    // markReady() announces the session once JS is up.
    Task { @MainActor in
      if await !self.ensureReady(), self.screen === screen {
        screen.showUnavailable()
      }
    }
  }

  func carPlayDidDisconnect() {
    stopVoice()
    screen = nil
    VoiceAudioSession.deactivate()
    module?.sendEvent(T3CarPlayModule.sessionEvent, ["connected": false])
  }

  private func stopVoice() {
    screen?.cancelPendingInteractions()
    speaker.stop()
    if #available(iOS 26.0, *) {
      (listenerStorage as? VoiceListener)?.cancel()
    }
  }
}
