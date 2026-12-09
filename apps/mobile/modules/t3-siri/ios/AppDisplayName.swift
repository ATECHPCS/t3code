import Foundation

/// The name on the home screen, so prompts follow the fork's app name.
let appDisplayName =
  Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "The app"
