public import Foundation
public import UserNotifications

public final class TripNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
  private static let instance = TripNotificationDelegate()
  private var receive: ((String) -> Void)?

  public static func install(receive: @escaping (String) -> Void) {
    instance.receive = receive
    UNUserNotificationCenter.current().delegate = instance
  }

  public func userNotificationCenter(_ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completion: @escaping (UNNotificationPresentationOptions) -> Void) {
    let details = notification.request.content.userInfo
    completion(details["alert"] is String ? [.banner, .list, .sound] : [.banner, .list])
  }

  public func userNotificationCenter(_ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse, withCompletionHandler completion: @escaping () -> Void) {
    let details = response.notification.request.content.userInfo
    if response.actionIdentifier == "kilometr.action.stop" {
      Task { @MainActor in
        await TripActivity.stop()
        UserDefaults.standard.set(true, forKey: "kilometr.liveActivity.stopRequested")
        completion()
      }
      return
    }
    var url = URLComponents()
    url.scheme = "kilometr"
    if let shared = details["sharedTrip"] as? String {
      url.host = "shared"
      url.queryItems = [URLQueryItem(name: "trip", value: shared)]
    } else if let id = details["open"] as? String {
      url.host = "routes"
      url.path = "/" + id
      if response.actionIdentifier == "kilometr.action.ticket" {
        url.queryItems = [URLQueryItem(name: "action", value: "ticket")]
      }
    }
    if let value = url.string, url.host != nil {
      DispatchQueue.main.async { self.receive?(value) }
    }
    completion()
  }
}
