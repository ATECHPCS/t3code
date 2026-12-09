import ActivityKit
import ExpoModulesCore
import ExpoNotifications
import UIKit
import UserNotifications

/// Notification actions and Live Activity buttons that answer without opening
/// the app. Both can launch the app in the background with no scene, so React
/// Native would never start; this starts it (through the bridge) and hands the
/// answer to JS, under a background task that keeps the app alive meanwhile.
/// Approve is never here: it opens the app to a read-back and a confirm.
enum T3QuickActions {
  static let denyAction = "t3.deny"
  static let replyAction = "t3.reply"
  /// expo-widgets posts this when a Live Activity button runs its LiveActivityIntent.
  static let liveActivityInteraction = Notification.Name("onExpoWidgetsUserInteraction")

  @MainActor
  static func perform(
    _ kind: String,
    environmentId: String,
    threadId: String,
    text: String = "",
    requestId: String
  ) {
    guard !environmentId.isEmpty, !threadId.isEmpty else { return }
    let backgroundTask = BackgroundTask()
    Task { @MainActor in
      defer { backgroundTask.end() }
      do {
        _ = try await T3SiriBridge.shared.request(
          kind,
          environmentId: environmentId,
          threadId: threadId,
          text: text,
          requestId: requestId
        )
      } catch {
        await reportFailure(error.localizedDescription, environmentId: environmentId, threadId: threadId)
      }
    }
  }

  /// A silent failure would leave the user thinking the agent got the answer.
  private static func reportFailure(_ message: String, environmentId: String, threadId: String) async {
    let content = UNMutableNotificationContent()
    content.title = "\(appDisplayName) couldn't send that"
    content.body = message
    content.userInfo = ["body": ["environmentId": environmentId, "threadId": threadId]]
    let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
    try? await UNUserNotificationCenter.current().add(request)
  }
}

/// Mirrors expo-widgets' `LiveActivityAttributes` (internal to ExpoWidgets). ActivityKit matches
/// attributes by type name, as it does between an app and its widget extension, so this sees the
/// Agent card, including one the server started by push-to-start.
struct LiveActivityAttributes: ActivityAttributes {
  var url: String?

  struct ContentState: Codable, Hashable {
    var name: String
    var props: String?
  }
}

/// A card started by push-to-start is unknown to JS, and the app may not even be running; iOS
/// wakes it in the background with the new card's update token. That token must reach the
/// servers, or they can never update or end the card.
enum T3LiveActivityTokens {
  @MainActor private static var observed: Set<String> = []

  private static let pushToStartKey = "t3.liveActivity.pushToStartToken"

  /// The push-to-start token iOS issued, saved because iOS may hand it out only once.
  static func pushToStartToken() -> String? {
    if #available(iOS 17.2, *), let data = Activity<LiveActivityAttributes>.pushToStartToken {
      let token = hex(data)
      UserDefaults.standard.set(token, forKey: pushToStartKey)
      return token
    }
    return UserDefaults.standard.string(forKey: pushToStartKey)
  }

  private static func hex(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }

  static func observe() {
    guard #available(iOS 17.2, *) else { return }
    // Apple asks for this observer early in launch; a token that arrives before JS is saved.
    Task {
      for await data in Activity<LiveActivityAttributes>.pushToStartTokenUpdates {
        let token = hex(data)
        guard UserDefaults.standard.string(forKey: pushToStartKey) != token else { continue }
        UserDefaults.standard.set(token, forKey: pushToStartKey)
        await MainActor.run { register() }
      }
    }
    Task {
      for await activity in Activity<LiveActivityAttributes>.activityUpdates {
        let id = activity.id
        let isNew = await MainActor.run { observed.insert(id).inserted }
        guard isNew else { continue }
        Task {
          for await _ in activity.pushTokenUpdates {
            await MainActor.run { register() }
          }
        }
      }
    }
  }

  /// JS reads the card's token itself (directPush.ts) and sends it to every connected server.
  @MainActor private static func register() {
    let backgroundTask = BackgroundTask()
    Task { @MainActor in
      defer { backgroundTask.end() }
      _ = try? await T3SiriBridge.shared.request("syncLiveActivity")
    }
  }
}

/// Keeps a background launch alive while JS starts and answers (iOS allows about 30 s).
@MainActor
private final class BackgroundTask {
  private var id = UIBackgroundTaskIdentifier.invalid

  init() {
    id = UIApplication.shared.beginBackgroundTask(withName: "t3.quick-answer") { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard id != .invalid else { return }
    UIApplication.shared.endBackgroundTask(id)
    id = .invalid
  }
}

/// Receives the background notification actions before any JS runs.
final class T3NotificationActionDelegate: NotificationDelegate {
  static let shared = T3NotificationActionDelegate()

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    let action = response.actionIdentifier
    guard action == T3QuickActions.denyAction || action == T3QuickActions.replyAction else {
      return false
    }
    let body = response.notification.request.content.userInfo["body"] as? [String: Any] ?? [:]
    let environmentId = body["environmentId"] as? String ?? ""
    let threadId = body["threadId"] as? String ?? ""
    if action == T3QuickActions.denyAction {
      let requestId = body["approvalRequestId"] as? String ?? ""
      Task { @MainActor in
        T3QuickActions.perform("deny", environmentId: environmentId, threadId: threadId, requestId: requestId)
      }
    } else {
      let text = (response as? UNTextInputNotificationResponse)?.userText ?? ""
      guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return true }
      let requestId = body["requestId"] as? String ?? ""
      Task { @MainActor in
        T3QuickActions.perform(
          "reply",
          environmentId: environmentId,
          threadId: threadId,
          text: text,
          requestId: requestId
        )
      }
    }
    return true
  }
}

/// Registers both listeners at launch, before iOS delivers the action that launched the app.
public final class T3QuickActionsAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  private var liveActivityObserver: NSObjectProtocol?

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Set by plugins/withSiri.cjs, so upstream builds, which link this pod too, stay untouched.
    guard Bundle.main.object(forInfoDictionaryKey: "T3QuickAnswersEnabled") as? Bool == true else {
      return true
    }
    NotificationCenterManager.shared.addDelegate(T3NotificationActionDelegate.shared)
    T3LiveActivityTokens.observe()
    liveActivityObserver = NotificationCenter.default.addObserver(
      forName: T3QuickActions.liveActivityInteraction,
      object: nil,
      queue: .main
    ) { notification in
      let event = notification.userInfo?["eventData"] as? [String: Any]
      guard let target = event?["target"] as? String,
            let data = target.data(using: .utf8),
            let button = try? JSONSerialization.jsonObject(with: data) as? [String: String],
            button["action"] == "deny" else {
        return
      }
      Task { @MainActor in
        T3QuickActions.perform(
          "deny",
          environmentId: button["environmentId"] ?? "",
          threadId: button["threadId"] ?? "",
          requestId: button["requestId"] ?? ""
        )
      }
    }
    return true
  }
}
