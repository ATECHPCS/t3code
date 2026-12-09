import Foundation

/// A thread waiting on the user, as JS last reported it. Siri resolves thread
/// names against this cache, so it answers before JS runs and while locked.
public struct SiriWaitingThread: Codable, Equatable, Sendable {
  public let key: String
  public let title: String
  /// "approval" or "input".
  public let state: String
  /// Spoken status, such as "Needs approval · t3code".
  public let detail: String
}

public enum SiriBridgeError: LocalizedError {
  case appNotReady
  case timedOut
  case failed(String)

  public var errorDescription: String? {
    switch self {
    case .appNotReady:
      return "\(appDisplayName) didn't finish starting."
    case .timedOut:
      return "\(appDisplayName) took too long to answer."
    case let .failed(message):
      return message
    }
  }
}

/// Code compiled into the app target, where React Native's factory lives.
/// The bridge finds it by name so this pod does not depend on the app.
@objc(T3SiriAppSupporting)
public protocol T3SiriAppSupporting: AnyObject {
  /// Starts React Native without a phone window, for a launch from Siri.
  @MainActor static func startReactRuntime()
  /// Siri's thread suggestions need refreshing when the waiting threads change.
  @MainActor static func threadsDidChange()
}

/// Shared state between the JS module and the App Intents. JS owns the
/// threads and every action; native code keeps the cache and the requests
/// waiting for JS.
@MainActor
public final class T3SiriBridge {
  public static let shared = T3SiriBridge()

  private static let threadsDefaultsKey = "t3.siri.waitingThreads.v1"
  static let readyTimeout: Duration = .seconds(20)
  private static let requestTimeout: Duration = .seconds(25)

  weak var module: T3SiriModule?
  private var jsReady = false
  private var readyWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
  private var pending: [String: CheckedContinuation<[String: String], Error>] = [:]

  public private(set) var threads: [SiriWaitingThread]

  private init() {
    if let data = UserDefaults.standard.data(forKey: Self.threadsDefaultsKey),
       let decoded = try? JSONDecoder().decode([SiriWaitingThread].self, from: data) {
      threads = decoded
    } else {
      threads = []
    }
  }

  private var appSupport: T3SiriAppSupporting.Type? {
    NSClassFromString("T3SiriAppSupport") as? T3SiriAppSupporting.Type
  }

  // MARK: JS lifecycle

  func moduleWillUnload(_ module: T3SiriModule) {
    guard self.module === module else { return }
    self.module = nil
    jsReady = false
    let waiting = pending
    pending.removeAll()
    for continuation in waiting.values {
      continuation.resume(throwing: SiriBridgeError.appNotReady)
    }
  }

  func markReady(module: T3SiriModule) {
    self.module = module
    jsReady = true
    for waiter in readyWaiters.values {
      waiter.resume(returning: true)
    }
    readyWaiters.removeAll()
  }

  func updateThreads(_ threads: [SiriWaitingThread]) {
    guard threads != self.threads else { return }
    self.threads = threads
    if let data = try? JSONEncoder().encode(threads) {
      UserDefaults.standard.set(data, forKey: Self.threadsDefaultsKey)
    }
    appSupport?.threadsDidChange()
  }

  /// Starts React Native when needed and waits until JS can answer.
  func ensureReady(timeout: Duration = T3SiriBridge.readyTimeout) async -> Bool {
    if jsReady { return true }
    appSupport?.startReactRuntime()
    let id = UUID()
    return await withCheckedContinuation { continuation in
      readyWaiters[id] = continuation
      Task { @MainActor in
        try? await Task.sleep(for: timeout)
        if let waiter = self.readyWaiters.removeValue(forKey: id) {
          waiter.resume(returning: false)
        }
      }
    }
  }

  // MARK: Requests

  /// Asks JS to act and waits for its answer: string fields, or a failure
  /// whose message Siri can speak.
  public func request(
    _ kind: String,
    threadKey: String = "",
    environmentId: String = "",
    threadId: String = "",
    text: String = "",
    requestId: String = "",
    timeout: Duration? = nil
  ) async throws -> [String: String] {
    guard await ensureReady(timeout: timeout ?? Self.readyTimeout), let module else { throw SiriBridgeError.appNotReady }
    let id = UUID().uuidString
    return try await withCheckedThrowingContinuation { continuation in
      pending[id] = continuation
      module.sendEvent(T3SiriModule.requestEvent, [
        "id": id,
        "kind": kind,
        "threadKey": threadKey,
        "environmentId": environmentId,
        "threadId": threadId,
        "text": text,
        "requestId": requestId,
      ])
      Task { @MainActor in
        try? await Task.sleep(for: timeout ?? Self.requestTimeout)
        self.pending.removeValue(forKey: id)?.resume(throwing: SiriBridgeError.timedOut)
      }
    }
  }

  func resolve(id: String, result: [String: String]?, error: String?) {
    guard let continuation = pending.removeValue(forKey: id) else { return }
    if let result {
      continuation.resume(returning: result)
    } else {
      continuation.resume(throwing: SiriBridgeError.failed(error ?? "Something went wrong."))
    }
  }
}
