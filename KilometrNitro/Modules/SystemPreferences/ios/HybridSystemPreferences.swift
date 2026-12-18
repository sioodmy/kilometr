internal import Foundation
internal import NitroModules

final class HybridSystemPreferences: HybridSystemPreferencesSpec {
  static func getLanguages() throws -> [String] {
    Locale.preferredLanguages
  }
}
