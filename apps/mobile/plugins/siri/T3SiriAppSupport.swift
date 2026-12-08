// Copied into the app target by plugins/withSiri.cjs. Siri only discovers App
// Intents compiled into the app, and starting React Native needs the app
// delegate's factory. Adapted from pingdotgg/t3code#18275.
import AppIntents
internal import Expo
import React
internal import T3Siri
import UIKit

/// Starts the React Native app when Siri launches T3 Code in the background,
/// and hands that running app to the phone screen later, so there is only
/// ever one React tree.
@objc(T3SiriAppSupport)
final class T3SiriAppSupport: NSObject, T3SiriAppSupporting {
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

  @MainActor static func threadsDidChange() {
    T3SiriShortcuts.updateAppShortcutParameters()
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

// MARK: - Entities

struct T3ThreadEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Thread"
  static let defaultQuery = T3ThreadQuery()

  let id: String
  let title: String
  let detail: String

  init(_ thread: SiriWaitingThread) {
    id = thread.key
    title = thread.title
    detail = thread.detail
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(title)", subtitle: "\(detail)")
  }
}

/// Threads come from the bridge's cache of the ones waiting on the user,
/// which JS refreshes as they change, so Siri resolves names before the app
/// starts and while the iPhone is locked.
struct T3ThreadQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [T3ThreadEntity] {
    await waitingThreads().filter { identifiers.contains($0.id) }
  }

  func entities(matching string: String) async throws -> [T3ThreadEntity] {
    let needle = Self.words(string)
    guard !needle.isEmpty else { return [] }
    return await waitingThreads().filter { thread in
      let title = Self.words(thread.title)
      return needle.allSatisfy { word in title.contains { $0.hasPrefix(word) } }
    }
  }

  func suggestedEntities() async throws -> [T3ThreadEntity] {
    await waitingThreads()
  }

  private func waitingThreads() async -> [T3ThreadEntity] {
    await MainActor.run { T3SiriBridge.shared.threads.map(T3ThreadEntity.init) }
  }

  private static func words(_ value: String) -> [String] {
    value.lowercased()
      .components(separatedBy: CharacterSet.alphanumerics.inverted)
      .filter { !$0.isEmpty }
  }
}

struct T3IntentError: Error, CustomLocalizedStringResourceConvertible {
  let message: String

  var localizedStringResource: LocalizedStringResource { "\(message)" }
}

@MainActor
private func ask(
  _ kind: String,
  thread: T3ThreadEntity? = nil,
  text: String = "",
  requestId: String = "",
  timeout: Duration? = nil
) async throws -> [String: String] {
  do {
    return try await T3SiriBridge.shared.request(
      kind,
      threadKey: thread?.id ?? "",
      text: text,
      requestId: requestId,
      timeout: timeout
    )
  } catch {
    throw T3IntentError(message: error.localizedDescription)
  }
}

// MARK: - Intents

/// "What's waiting in T3 Code?" Reads the waiting threads; it refreshes them
/// through the app when it can and otherwise answers from the last list.
struct WhatsWaitingIntent: AppIntent {
  static let title: LocalizedStringResource = "What's Waiting"
  static let description = IntentDescription("Hear which T3 Code threads are waiting on you.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let refreshed = try? await ask("summary", timeout: .seconds(8))
    let summary = await MainActor.run { () -> String in
      if let spoken = refreshed?["spoken"] { return spoken }
      let threads = T3SiriBridge.shared.threads
      guard !threads.isEmpty else { return "Nothing is waiting on you." }
      let list = threads.prefix(5).map { "\($0.title): \($0.detail)" }.joined(separator: ". ")
      return "\(threads.count) waiting. \(list)."
    }
    return .result(dialog: "\(summary)")
  }
}

/// "Reply in T3 Code." Siri asks which thread and what to say, reads the reply
/// back, and sends it once confirmed.
struct ReplyIntent: AppIntent {
  static let title: LocalizedStringResource = "Reply to a Thread"
  static let description = IntentDescription("Reply to a T3 Code thread that is waiting on you.")
  // Replies can make an agent act, so a locked iPhone asks to be unlocked first.
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Thread", requestValueDialog: IntentDialog("Which thread?"))
  var thread: T3ThreadEntity

  @Parameter(title: "Reply", requestValueDialog: IntentDialog("What's your reply?"))
  var reply: String

  static var parameterSummary: some ParameterSummary {
    Summary("Reply to \(\.$thread): \(\.$reply)")
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    try await requestConfirmation(
      actionName: .send,
      dialog: IntentDialog("Send to \(thread.title): \(reply)?")
    )
    let result = try await ask("reply", thread: thread, text: reply)
    return .result(dialog: "\(result["spoken"] ?? "Sent.")")
  }
}

/// "Approve in T3 Code." Reads back what the agent will do and approves only
/// after a second yes, as CarPlay does.
struct ApproveIntent: AppIntent {
  static let title: LocalizedStringResource = "Approve a Request"
  static let description = IntentDescription("Approve what a waiting T3 Code agent asked to do.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Thread", requestValueDialog: IntentDialog("Which thread?"))
  var thread: T3ThreadEntity

  static var parameterSummary: some ParameterSummary {
    Summary("Approve \(\.$thread)")
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let pending = try await ask("describeApproval", thread: thread)
    guard let requestId = pending["requestId"] else {
      throw T3IntentError(message: pending["spoken"] ?? "That thread isn't waiting for an approval.")
    }
    try await requestConfirmation(
      actionName: .continue,
      dialog: IntentDialog("\(pending["spoken"] ?? "") Approve it?")
    )
    let result = try await ask("approve", thread: thread, requestId: requestId)
    return .result(dialog: "\(result["spoken"] ?? "Approved.")")
  }
}

/// "Deny in T3 Code." Declines at once, as CarPlay does.
struct DenyIntent: AppIntent {
  static let title: LocalizedStringResource = "Deny a Request"
  static let description = IntentDescription("Deny what a waiting T3 Code agent asked to do.")
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @Parameter(title: "Thread", requestValueDialog: IntentDialog("Which thread?"))
  var thread: T3ThreadEntity

  static var parameterSummary: some ParameterSummary {
    Summary("Deny \(\.$thread)")
  }

  func perform() async throws -> some IntentResult & ProvidesDialog {
    let result = try await ask("deny", thread: thread)
    return .result(dialog: "\(result["spoken"] ?? "Denied.")")
  }
}

struct T3SiriShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: WhatsWaitingIntent(),
      phrases: [
        "What's waiting in \(.applicationName)",
        "What needs me in \(.applicationName)",
        "Check \(.applicationName)",
      ],
      shortTitle: "What's Waiting",
      systemImageName: "tray"
    )
    AppShortcut(
      intent: ReplyIntent(),
      phrases: [
        "Reply in \(.applicationName)",
        "Reply to \(\.$thread) in \(.applicationName)",
      ],
      shortTitle: "Reply",
      systemImageName: "arrowshape.turn.up.left"
    )
    AppShortcut(
      intent: ApproveIntent(),
      phrases: [
        "Approve in \(.applicationName)",
        "Approve \(\.$thread) in \(.applicationName)",
      ],
      shortTitle: "Approve",
      systemImageName: "checkmark.circle"
    )
    AppShortcut(
      intent: DenyIntent(),
      phrases: [
        "Deny in \(.applicationName)",
        "Deny \(\.$thread) in \(.applicationName)",
      ],
      shortTitle: "Deny",
      systemImageName: "xmark.circle"
    )
  }
}
