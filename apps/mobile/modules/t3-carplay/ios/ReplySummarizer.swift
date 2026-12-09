import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Shortens an agent's reply for reading aloud with Apple's on-device model.
/// Returns nil when the model is unavailable (older iPhone, Apple Intelligence
/// off, still downloading), so the caller reads the trimmed reply instead.
enum ReplySummarizer {
  /// The on-device model's context is small; the end of a reply holds its ask.
  private static let inputLimit = 6000

  private static let instructions = """
    You summarize a coding agent's message for a developer who is driving and \
    will hear it read aloud. Reply with at most two short plain sentences: \
    what the agent did or found, then what it needs from the developer, if \
    anything. No markdown, no code, no file paths, no lists. Never invent \
    details that are not in the message.
    """

  static func summarize(_ text: String) async -> String? {
    #if canImport(FoundationModels)
    guard #available(iOS 26.0, *) else { return nil }
    guard case .available = SystemLanguageModel.default.availability else { return nil }
    let input = text.count > inputLimit ? String(text.suffix(inputLimit)) : text
    do {
      let session = LanguageModelSession(instructions: instructions)
      let response = try await session.respond(
        to: input,
        options: GenerationOptions(temperature: 0.2, maximumResponseTokens: 120)
      )
      let summary = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
      return summary.isEmpty ? nil : summary
    } catch {
      return nil
    }
    #else
    return nil
    #endif
  }
}
