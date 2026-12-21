internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

@MainActor
internal enum NativeHaptics {
  private static let selection = UISelectionFeedbackGenerator()
  private static let soft = UIImpactFeedbackGenerator(style: .soft)
  private static let light = UIImpactFeedbackGenerator(style: .light)
  private static let medium = UIImpactFeedbackGenerator(style: .medium)
  private static let rigid = UIImpactFeedbackGenerator(style: .rigid)
  private static let notification = UINotificationFeedbackGenerator()

  static func prepare(_ style: String?) {
    guard let style, !style.isEmpty, style != "none" else { return }
    switch style {
    case "selection", "tick": selection.prepare()
    case "toggleOn", "light": light.prepare()
    case "toggleOff", "thresholdReset", "soft": soft.prepare()
    case "threshold": rigid.prepare()
    case "medium": medium.prepare()
    case "confirm", "success", "warning", "error": notification.prepare()
    default: break
    }
  }

  static func trigger(_ style: String) {
    switch style {
    case "", "none": break
    case "selection", "tick": selection.selectionChanged()
    case "toggleOn": light.impactOccurred(intensity: 0.78)
    case "toggleOff": soft.impactOccurred(intensity: 0.52)
    case "threshold": rigid.impactOccurred(intensity: 0.62)
    case "thresholdReset": soft.impactOccurred(intensity: 0.42)
    case "soft": soft.impactOccurred(intensity: 0.68)
    case "light": light.impactOccurred(intensity: 0.85)
    case "medium": medium.impactOccurred(intensity: 0.92)
    case "confirm", "success": notification.notificationOccurred(.success)
    case "warning": notification.notificationOccurred(.warning)
    case "error": notification.notificationOccurred(.error)
    default: break
    }
  }
}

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

  static func haptic(style: String) throws {
    if Thread.isMainThread {
      MainActor.assumeIsolated { NativeHaptics.trigger(style) }
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { NativeHaptics.trigger(style) }
      }
    }
  }
}
