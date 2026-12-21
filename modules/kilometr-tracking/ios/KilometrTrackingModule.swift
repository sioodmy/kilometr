internal import ActivityKit
import ExpoModulesCore
import UIKit

public class KilometrTrackingModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KilometrTracking")
    Function("isAvailable") { true }
    AsyncFunction("canPromote") { ActivityAuthorizationInfo().areActivitiesEnabled }
    AsyncFunction("startTrip") { (json: String) async throws -> Bool in
      try await TripActivity.start(json)
    }
    AsyncFunction("stopTrip") { () async -> Bool in
      await TripActivity.stop()
      return true
    }
    AsyncFunction("hasStopRequest") { () async -> Bool in
      await TripActivity.wasDismissed()
    }
    AsyncFunction("consumeStopRequest") { () async -> Bool in
      await MainActor.run {
        let stopped = TripActivity.wasDismissed()
        if stopped {
          UserDefaults.standard.removeObject(forKey: TripActivity.savedId)
          UserDefaults.standard.removeObject(forKey: TripActivity.savedTrip)
        }
        return stopped
      }
    }
    AsyncFunction("openNotificationSettings") { () async -> Bool in
      await UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!)
    }
  }
}
