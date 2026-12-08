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

struct CarPlayListChoice {
  let key: String
  let title: String
  let detail: String?
}

struct CarPlayListSection {
  let header: String?
  let items: [CarPlayListChoice]
}

/// The CarPlay screens of one connection: a root list of threads that JS keeps
/// current, a voice control template pushed while the app speaks or listens,
/// and a picker list pushed on demand. The voice category allows three
/// templates deep: root list, voice, picker; or root list, picker, voice.
@MainActor
final class CarPlayVoiceScreen: NSObject, CPInterfaceControllerDelegate {
  private static let listeningStateId = "listening"
  private static let idleStateId = "idle"

  private let interfaceController: CPInterfaceController
  private let onButton: (String) -> Void
  private let onSelect: (String) -> Void
  private let onVoiceClosed: () -> Void
  private let rootList: CPListTemplate
  private var shownPrompt: VoicePrompt?
  private var voiceTemplate: CPVoiceControlTemplate?
  private var choiceList: CPListTemplate?
  private var choice: CheckedContinuation<String?, Never>?

  init(
    interfaceController: CPInterfaceController,
    onButton: @escaping (String) -> Void,
    onSelect: @escaping (String) -> Void,
    onVoiceClosed: @escaping () -> Void
  ) {
    self.interfaceController = interfaceController
    self.onButton = onButton
    self.onSelect = onSelect
    self.onVoiceClosed = onVoiceClosed
    rootList = CPListTemplate(title: "T3 Code", sections: [])
    super.init()
    interfaceController.delegate = self
    rootList.emptyViewTitleVariants = ["Starting T3 Code…"]
    interfaceController.setRootTemplate(rootList, animated: false, completion: nil)
  }

  func showUnavailable() {
    rootList.emptyViewTitleVariants = ["T3 Code isn't ready yet"]
  }

  /// Replaces the root list's rows; a tap reports the row's key.
  func setRootList(emptyTitle: String, sections: [CarPlayListSection]) {
    rootList.emptyViewTitleVariants = [emptyTitle]
    rootList.updateSections(sections.map { section in
      CPListSection(
        items: section.items.prefix(CPListTemplate.maximumItemCount).map { choice in
          let item = CPListItem(text: choice.title, detailText: choice.detail)
          item.handler = { [weak self] _, completion in
            self?.onSelect(choice.key)
            completion()
          }
          return item
        },
        header: section.header,
        sectionIndexTitle: nil
      )
    })
  }

  /// Shows a prompt on the voice screen, pushing it when it isn't up. Switching
  /// only between listening and idle keeps the template, so it doesn't flash.
  func showPrompt(_ prompt: VoicePrompt) {
    defer { shownPrompt = prompt }
    resolveChoice(nil)
    if let voiceTemplate, interfaceController.topTemplate === voiceTemplate, let shownPrompt,
       shownPrompt.title == prompt.title, shownPrompt.buttons == prompt.buttons {
      voiceTemplate.activateVoiceControlState(
        withIdentifier: prompt.listening ? Self.listeningStateId : Self.idleStateId
      )
      return
    }
    let listening = makeState(Self.listeningStateId, prompt: prompt, image: Self.listeningImage())
    let idle = makeState(Self.idleStateId, prompt: prompt, image: UIImage(systemName: "waveform"))
    // The template opens on its first state, and its states are fixed, so a
    // new title or new buttons need a new template in the old one's place.
    let template = CPVoiceControlTemplate(voiceControlStates: prompt.listening ? [listening, idle] : [idle, listening])
    let previous = voiceTemplate
    voiceTemplate = template
    if let previous, interfaceController.topTemplate === previous {
      interfaceController.popTemplate(animated: false, completion: nil)
      interfaceController.pushTemplate(template, animated: false, completion: nil)
    } else {
      interfaceController.pushTemplate(template, animated: true, completion: nil)
    }
  }

  /// Back to the thread list.
  func closeVoice() {
    resolveChoice(nil)
    voiceTemplate = nil
    shownPrompt = nil
    if interfaceController.topTemplate !== rootList {
      interfaceController.popToRootTemplate(animated: true, completion: nil)
    }
  }

  /// Pushes a tappable list; resolves with the chosen key, or nil when the
  /// driver backs out.
  func choose(title: String, choices: [CarPlayListChoice]) async -> String? {
    resolveChoice(nil)
    let items = choices.prefix(CPListTemplate.maximumItemCount).map { choice in
      let item = CPListItem(text: choice.title, detailText: choice.detail)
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
      if let choiceList, aTemplate === choiceList {
        // Backing out of a picker answers "none".
        self.choiceList = nil
        if let continuation = choice {
          choice = nil
          continuation.resume(returning: nil)
        }
      } else if let voiceTemplate, aTemplate === voiceTemplate,
                !interfaceController.templates.contains(where: { $0 === voiceTemplate }) {
        // The driver went back from the voice screen.
        self.voiceTemplate = nil
        shownPrompt = nil
        onVoiceClosed()
      }
    }
  }
}
