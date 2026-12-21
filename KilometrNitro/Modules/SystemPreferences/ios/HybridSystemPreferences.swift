internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

final class HybridSystemPreferences: HybridSystemPreferencesSpec {
  static func getLanguages() throws -> [String] {
    Locale.preferredLanguages
  }

  static func getPalette() throws -> [String: String] { [:] }

  static func motionEnabled() throws -> Bool { !UIAccessibility.isReduceMotionEnabled }

  static func getAppState() throws -> String {
    MainActor.assumeIsolated {
      switch UIApplication.shared.applicationState {
      case .active: return "active"
      case .background: return "background"
      default: return "inactive"
      }
    }
  }

  static func observeAppState(listener: any Callback<String, Void>) throws -> any Callback<(), Void> {
    let center = NotificationCenter.default
    let events: [(Notification.Name, String)] = [
      (UIApplication.didBecomeActiveNotification, "active"),
      (UIApplication.willResignActiveNotification, "inactive"),
      (UIApplication.didEnterBackgroundNotification, "background"),
    ]
    let tokens = events.map { notification, state in
      center.addObserver(forName: notification, object: nil, queue: .main) { _ in
        listener(state)
      }
    }
    return .native { tokens.forEach { center.removeObserver($0) } }
  }

  static func openSettings() throws -> any Promise<Bool> {
    .async { @MainActor in
      guard let url = URL(string: UIApplication.openSettingsURLString) else { return false }
      return await UIApplication.shared.open(url)
    }
  }

  static func capturePng(view: any HybridViewSpec) throws -> any Promise<ArrayBuffer> {
    try MainActor.assumeIsolated {
      let native = view.view
      guard native.bounds.width > 0, native.bounds.height > 0, native.window != nil else {
        throw CocoaError(.fileWriteUnknown)
      }
      let format = UIGraphicsImageRendererFormat()
      format.scale = min(3, 1080 / native.bounds.width)
      let image = UIGraphicsImageRenderer(bounds: native.bounds, format: format).image { context in
        native.layer.render(in: context.cgContext)
      }
      guard let data = image.pngData() else { throw CocoaError(.fileWriteUnknown) }
      return .resolved(with: try ArrayBuffer.copy(data: data))
    }
  }
}
