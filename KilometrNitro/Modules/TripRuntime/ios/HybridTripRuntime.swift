internal import ActivityKit
internal import Foundation
internal import NitroModules
internal import UIKit
internal import UserNotifications
internal import WidgetKit

final class HybridTripRuntime: HybridTripRuntimeSpec {
  private static let center = UNUserNotificationCenter.current()

  static func hasPermission() throws -> any Promise<Bool> {
    .async {
      let settings = await center.notificationSettings()
      return [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
    }
  }

  static func requestPermission() throws -> any Promise<Bool> {
    .async { try await center.requestAuthorization(options: [.alert, .sound, .badge]) }
  }

  static func canPromote() throws -> any Promise<Bool> {
    .resolved(with: ActivityAuthorizationInfo().areActivitiesEnabled)
  }

  static func openSettings() throws -> any Promise<Bool> {
    .async {
      guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { return false }
      return await UIApplication.shared.open(url)
    }
  }

  static func startTrip(plan: String) throws -> any Promise<Bool> {
    .async { try await TripActivity.start(plan) }
  }

  static func stopTrip() throws -> any Promise<Bool> {
    .async { await TripActivity.stop(); return true }
  }

  static func hasStopRequest() throws -> any Promise<Bool> {
    .async { @MainActor in
      UserDefaults.standard.bool(forKey: "kilometr.liveActivity.stopRequested") || TripActivity.wasDismissed()
    }
  }

  static func consumeStopRequest() throws -> any Promise<Bool> {
    .async { @MainActor in
      let stopped = UserDefaults.standard.bool(forKey: "kilometr.liveActivity.stopRequested") || TripActivity.wasDismissed()
      UserDefaults.standard.removeObject(forKey: "kilometr.liveActivity.stopRequested")
      if stopped {
        UserDefaults.standard.removeObject(forKey: TripActivity.savedId)
        UserDefaults.standard.removeObject(forKey: TripActivity.savedTrip)
      }
      return stopped
    }
  }

  static func configureTransfer(tripId: String, path: String) throws -> any Promise<Bool> { .resolved(with: false) }
  static func transferState() throws -> any Promise<String?> { .resolved(with: nil) }
  static func clearTransfer() throws -> any Promise<Bool> { .resolved(with: false) }
  static func observeLocation(listener: any Callback<TripFix, Void>) throws -> any Callback<(), Void> { .native {} }
  static func configureChannel(id: String, name: String, description: String, importance: Double) throws -> any Promise<Void> {
    .resolved()
  }

  static func configureCategory(id: String, actions: String) throws -> any Promise<Void> {
    .async {
      let data = Data(actions.utf8)
      let entries = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
      let buttons = entries.compactMap { button -> UNNotificationAction? in
        guard let identifier = button["identifier"] as? String, let text = button["buttonTitle"] as? String else { return nil }
        let options: UNNotificationActionOptions = identifier == "kilometr.action.stop" ? [.destructive, .foreground] : [.foreground]
        return UNNotificationAction(identifier: identifier, title: text, options: options)
      }
      let registered = await center.notificationCategories()
      var categories = Set(registered.filter { $0.identifier != id })
      categories.insert(UNNotificationCategory(identifier: id, actions: buttons, intentIdentifiers: []))
      center.setNotificationCategories(categories)
    }
  }

  static func schedule(identifier: String, content: String, fireAt: Double?, channel: String?) throws -> any Promise<Void> {
    .async {
      let data = Data(content.utf8)
      let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
      let message = UNMutableNotificationContent()
      message.title = fields["title"] as? String ?? ""
      message.subtitle = fields["subtitle"] as? String ?? ""
      message.body = fields["body"] as? String ?? ""
      message.categoryIdentifier = fields["categoryIdentifier"] as? String ?? ""
      message.userInfo = fields["data"] as? [String: Any] ?? [:]
      if fields["sound"] as? String == "default" { message.sound = .default }
      if fields["interruptionLevel"] as? String == "timeSensitive" { message.interruptionLevel = .timeSensitive }
      let trigger = fireAt.map { UNTimeIntervalNotificationTrigger(timeInterval: max(1, $0 / 1000 - Date().timeIntervalSince1970), repeats: false) }
      try await center.add(UNNotificationRequest(identifier: identifier, content: message, trigger: trigger))
    }
  }

  static func cancel(identifier: String) throws -> any Promise<Void> {
    center.removePendingNotificationRequests(withIdentifiers: [identifier])
    return .resolved()
  }

  static func dismiss(identifier: String) throws -> any Promise<Void> {
    center.removeDeliveredNotifications(withIdentifiers: [identifier])
    return .resolved()
  }

  static func scheduledIds() throws -> any Promise<[String]> {
    .async { await center.pendingNotificationRequests().map(\.identifier) }
  }

  static func departureAlarm() throws -> any Promise<String?> { .resolved(with: nil) }
  static func departureAlarmAccess() throws -> any Promise<DepartureAlarmAccess> {
    .resolved(with: DepartureAlarmAccess(notifications: false, exact: false, fullScreen: false, channel: false))
  }
  static func openDepartureAlarmAccess(kind: String) throws -> any Promise<Bool> { .resolved(with: false) }
  static func scheduleDepartureAlarm(plan: String) throws -> any Promise<Bool> { .resolved(with: false) }
  static func cancelDepartureAlarm() throws -> any Promise<Bool> { .resolved(with: false) }

  static func reloadWidgets(snapshot: String) throws -> any Promise<Bool> {
    .parallel {
      guard let group = Bundle.main.object(forInfoDictionaryKey: "KilometrWidgetAppGroup") as? String,
            let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return false }
      try Data(snapshot.utf8).write(to: container.appendingPathComponent("kilometr-widget.json"), options: .atomic)
      WidgetCenter.shared.reloadAllTimelines()
      return true
    }
  }
}
