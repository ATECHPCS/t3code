import ExpoModulesCore

struct PromptButtonRecord: Record {
  @Field var id: String = ""
  @Field var title: String = ""
  @Field var systemImage: String = ""
}

struct PromptRecord: Record {
  @Field var title: String = ""
  @Field var listening: Bool = false
  @Field var buttons: [PromptButtonRecord] = []
}

struct ListenRecord: Record {
  @Field var endSilenceMs: Int = 1500
  @Field var startTimeoutMs: Int = 8000
  @Field var maxDurationMs: Int = 60_000
  @Field var hints: [String] = []
}

struct ListChoiceRecord: Record {
  @Field var key: String = ""
  @Field var title: String = ""
  @Field var detail: String?
}

struct ListSectionRecord: Record {
  @Field var header: String?
  @Field var items: [ListChoiceRecord] = []
}

/// JS side of the CarPlay screen; the conversation lives in
/// apps/mobile/src/features/carplay.
public final class T3CarPlayModule: Module {
  static let sessionEvent = "onCarPlaySession"
  static let buttonEvent = "onVoiceButton"
  static let selectEvent = "onListSelect"
  static let voiceClosedEvent = "onVoiceClosed"

  public func definition() -> ModuleDefinition {
    Name("T3CarPlay")

    Events(Self.sessionEvent, Self.buttonEvent, Self.selectEvent, Self.voiceClosedEvent)

    OnDestroy {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { T3CarPlayBridge.shared.moduleWillUnload(self) }
      }
    }

    // Main-queue functions touch main-actor UI and audio state.
    AsyncFunction("markReady") {
      MainActor.assumeIsolated { T3CarPlayBridge.shared.markReady(module: self) }
    }.runOnQueue(.main)

    AsyncFunction("setRootList") { (emptyTitle: String, sections: [ListSectionRecord]) in
      let shown = sections.map { section in
        CarPlayListSection(
          header: section.header,
          items: section.items.map { CarPlayListChoice(key: $0.key, title: $0.title, detail: $0.detail) }
        )
      }
      MainActor.assumeIsolated {
        T3CarPlayBridge.shared.screen?.setRootList(emptyTitle: emptyTitle, sections: shown)
      }
    }.runOnQueue(.main)

    AsyncFunction("closeVoice") {
      MainActor.assumeIsolated { T3CarPlayBridge.shared.screen?.closeVoice() }
    }.runOnQueue(.main)

    AsyncFunction("showPrompt") { (prompt: PromptRecord) in
      let shown = VoicePrompt(
        title: prompt.title,
        listening: prompt.listening,
        buttons: prompt.buttons.map {
          VoicePromptButton(id: $0.id, title: $0.title, systemImage: $0.systemImage)
        }
      )
      MainActor.assumeIsolated { T3CarPlayBridge.shared.screen?.showPrompt(shown) }
    }.runOnQueue(.main)

    AsyncFunction("speak") { (text: String) async throws in
      try await Self.speak(text)
    }

    AsyncFunction("stopSpeaking") {
      MainActor.assumeIsolated { T3CarPlayBridge.shared.speaker.stop() }
    }.runOnQueue(.main)

    AsyncFunction("listen") { (request: ListenRecord) async throws -> [String: String] in
      try await Self.listen(request)
    }

    AsyncFunction("stopListening") { (buttonId: String, keepTranscript: Bool) in
      MainActor.assumeIsolated {
        if #available(iOS 26.0, *) {
          T3CarPlayBridge.shared.listener.stop(buttonId: buttonId, keepTranscript: keepTranscript)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("choose") { (title: String, choices: [ListChoiceRecord]) async -> String? in
      await Self.choose(title: title, choices: choices)
    }

    AsyncFunction("endConversation") {
      VoiceAudioSession.deactivate()
    }.runOnQueue(.main)
  }

  @MainActor
  private static func speak(_ text: String) async throws {
    try await T3CarPlayBridge.shared.speaker.speak(text)
  }

  @MainActor
  private static func listen(_ request: ListenRecord) async throws -> [String: String] {
    guard #available(iOS 26.0, *) else { throw VoiceAudioError.speechUnavailable }
    let outcome = try await T3CarPlayBridge.shared.listener.listen(VoiceListenRequest(
      endSilence: .milliseconds(request.endSilenceMs),
      startTimeout: .milliseconds(request.startTimeoutMs),
      maxDuration: .milliseconds(request.maxDurationMs),
      hints: request.hints
    ))
    switch outcome {
    case let .speech(transcript):
      return ["type": "speech", "transcript": transcript]
    case .noSpeech:
      return ["type": "no-speech"]
    case let .button(buttonId):
      return ["type": "button", "buttonId": buttonId]
    }
  }

  @MainActor
  private static func choose(title: String, choices: [ListChoiceRecord]) async -> String? {
    guard let screen = T3CarPlayBridge.shared.screen else { return nil }
    return await screen.choose(title: title, choices: choices.map {
      CarPlayListChoice(key: $0.key, title: $0.title, detail: $0.detail)
    })
  }
}
