import ExpoModulesCore

struct WaitingThreadRecord: Record {
  @Field var key: String = ""
  @Field var title: String = ""
  @Field var state: String = ""
  @Field var detail: String = ""
}

/// JS side of the Siri intents; see apps/mobile/src/features/siri.
public final class T3SiriModule: Module {
  static let requestEvent = "onSiriRequest"

  public func definition() -> ModuleDefinition {
    Name("T3Siri")

    Events(Self.requestEvent)

    OnDestroy {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { T3SiriBridge.shared.moduleWillUnload(self) }
      }
    }

    AsyncFunction("markReady") {
      MainActor.assumeIsolated { T3SiriBridge.shared.markReady(module: self) }
    }.runOnQueue(.main)

    AsyncFunction("setWaitingThreads") { (threads: [WaitingThreadRecord]) in
      let snapshots = threads.map {
        SiriWaitingThread(key: $0.key, title: $0.title, state: $0.state, detail: $0.detail)
      }
      MainActor.assumeIsolated { T3SiriBridge.shared.updateThreads(snapshots) }
    }.runOnQueue(.main)

    AsyncFunction("getPushToStartToken") { () -> String? in
      T3LiveActivityTokens.pushToStartToken()
    }

    AsyncFunction("resolveRequest") { (id: String, result: [String: String]?, error: String?) in
      MainActor.assumeIsolated {
        T3SiriBridge.shared.resolve(id: id, result: result, error: error)
      }
    }.runOnQueue(.main)
  }
}
