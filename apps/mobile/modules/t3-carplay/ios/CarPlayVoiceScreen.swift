import CarPlay
import UIKit

struct VoicePromptButton: Equatable {
  let id: String
  let title: String
  let systemImage: String
}

struct VoicePrompt: Equatable {
  let title: String
  let listening: Bool
  let buttons: [VoicePromptButton]
}

/// A row's status dot, in the colors of the app's thread list.
enum CarPlayListDot: String {
  case attention
  case working
  case done

  private var color: UIColor {
    switch self {
    case .attention: return .systemOrange
    case .working: return .systemBlue
    case .done: return .systemGreen
    }
  }

  var image: UIImage? {
    let configuration = UIImage.SymbolConfiguration(pointSize: 14, weight: .bold)
    return UIImage(systemName: "circle.fill", withConfiguration: configuration)?
      .withTintColor(color, renderingMode: .alwaysOriginal)
  }
}

struct CarPlayListChoice {
  let key: String
  let title: String
  let detail: String?
  let dot: CarPlayListDot?
}

/// The CarPlay screen of one connection: the root is a voice control template
/// that JS drives through prompts (home summary, then each thread's request),
/// and lists (threads, quick replies, projects) are pushed on demand, so the
/// app stays two templates deep; the voice category allows three.
@MainActor
final class CarPlayVoiceScreen: NSObject, CPInterfaceControllerDelegate {
  private static let listeningStateId = "listening"
  private static let idleStateId = "idle"

  private let interfaceController: CPInterfaceController
  private let onButton: (String) -> Void
  private var shownPrompt: VoicePrompt?
  private var voiceTemplate: CPVoiceControlTemplate?
  private var choiceList: CPListTemplate?
  private var choice: CheckedContinuation<String?, Never>?

  init(interfaceController: CPInterfaceController, onButton: @escaping (String) -> Void) {
    self.interfaceController = interfaceController
    self.onButton = onButton
    super.init()
    interfaceController.delegate = self
  }

  func showStarting() {
    showPrompt(VoicePrompt(title: "Starting \(appDisplayName)…", listening: false, buttons: []))
  }

  func showUnavailable() {
    showPrompt(VoicePrompt(title: "\(appDisplayName) isn't ready yet", listening: false, buttons: []))
  }

  /// Shows a prompt. Switching only between listening and idle keeps the
  /// template, so the screen does not flash between question and answer.
  func showPrompt(_ prompt: VoicePrompt) {
    defer { shownPrompt = prompt }
    if let voiceTemplate, let shownPrompt,
       shownPrompt.title == prompt.title, shownPrompt.buttons == prompt.buttons {
      voiceTemplate.activateVoiceControlState(
        withIdentifier: prompt.listening ? Self.listeningStateId : Self.idleStateId
      )
      return
    }
    let listening = makeState(Self.listeningStateId, prompt: prompt, image: Self.listeningImage())
    let idle = makeState(Self.idleStateId, prompt: prompt, image: UIImage(systemName: "waveform"))
    // The template opens on its first state.
    let template = CPVoiceControlTemplate(voiceControlStates: prompt.listening ? [listening, idle] : [idle, listening])
    voiceTemplate = template
    resolveChoice(nil)
    interfaceController.setRootTemplate(template, animated: false, completion: nil)
  }

  /// Pushes a tappable list; resolves with the chosen key, or nil when the
  /// driver backs out.
  func choose(title: String, choices: [CarPlayListChoice]) async -> String? {
    resolveChoice(nil)
    let items = choices.prefix(CPListTemplate.maximumItemCount).map { choice in
      let item = CPListItem(text: choice.title, detailText: choice.detail, image: choice.dot?.image)
      item.handler = { [weak self] _, completion in
        self?.resolveChoice(choice.key)
        completion()
      }
      return item
    }
    let template = CPListTemplate(title: title, sections: [CPListSection(items: Array(items))])
    choiceList = template
    return await withCheckedContinuation { continuation in
      choice = continuation
      interfaceController.pushTemplate(template, animated: true, completion: nil)
    }
  }

  func cancelPendingInteractions() {
    resolveChoice(nil)
  }

  private func resolveChoice(_ key: String?) {
    guard let continuation = choice else { return }
    choice = nil
    if let choiceList, interfaceController.topTemplate === choiceList {
      interfaceController.popTemplate(animated: true, completion: nil)
    }
    choiceList = nil
    continuation.resume(returning: key)
  }

  private func makeState(_ id: String, prompt: VoicePrompt, image: UIImage?) -> CPVoiceControlState {
    let state = CPVoiceControlState(
      identifier: id,
      titleVariants: [prompt.title],
      image: image,
      repeats: id == Self.listeningStateId
    )
    if #available(iOS 26.4, *) {
      state.actionButtons = prompt.buttons
        .prefix(CPVoiceControlState.maximumActionButtonCount)
        .map { button in
          let action = CPButton(image: UIImage(systemName: button.systemImage) ?? UIImage()) { [weak self] _ in
            self?.onButton(button.id)
          }
          action.title = button.title
          return action
        }
    }
    return state
  }

  /// A waveform whose bars rise and fall while the microphone is live.
  private static func listeningImage() -> UIImage? {
    let frames = [0.2, 0.5, 0.8, 1.0, 0.8, 0.5].compactMap { level in
      UIImage(systemName: "waveform", variableValue: level)
    }
    return UIImage.animatedImage(with: frames, duration: 1.2)
  }

  // MARK: CPInterfaceControllerDelegate

  nonisolated func templateDidDisappear(_ aTemplate: CPTemplate, animated: Bool) {
    MainActor.assumeIsolated {
      // Backing out of the list answers "none".
      if let choiceList, aTemplate === choiceList {
        self.choiceList = nil
        if let continuation = choice {
          choice = nil
          continuation.resume(returning: nil)
        }
      }
    }
  }
}
