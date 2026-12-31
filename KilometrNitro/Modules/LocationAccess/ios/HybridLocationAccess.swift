internal import CoreLocation
internal import Foundation
internal import NitroModules

private func makeFix(_ location: CLLocation) -> LocationFix {
  LocationFix(
    latitude: location.coordinate.latitude,
    longitude: location.coordinate.longitude,
    accuracy: location.horizontalAccuracy,
    speed: location.speed >= 0 ? location.speed : nil,
    heading: location.course >= 0 ? location.course : nil,
    timestamp: location.timestamp.timeIntervalSince1970 * 1000
  )
}

private final class LocationPermission: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()
  var request: (any Promise<String>)?

  override init() {
    super.init()
    manager.delegate = self
  }

  var status: String {
    switch manager.authorizationStatus {
    case .authorizedAlways, .authorizedWhenInUse: return "granted"
    case .notDetermined: return "undetermined"
    default: return "denied"
    }
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    if status != "undetermined" {
      let pending = request
      request = nil
      pending?.resolve(result: status)
    }
  }
}

private final class LocationWatch: NSObject, CLLocationManagerDelegate {
  private static let hasBackgroundLocationMode: Bool = {
    (Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])?.contains("location") == true
  }()

  let manager = CLLocationManager()
  let listener: any Callback<LocationFix, Void>

  init(highAccuracy: Bool, distanceM: Double, listener: any Callback<LocationFix, Void>) {
    self.listener = listener
    super.init()
    manager.delegate = self
    manager.desiredAccuracy = highAccuracy ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
    manager.distanceFilter = distanceM > 0 ? distanceM : kCLDistanceFilterNone
    if highAccuracy && Self.hasBackgroundLocationMode {
      manager.allowsBackgroundLocationUpdates = true
      manager.pausesLocationUpdatesAutomatically = false
      manager.showsBackgroundLocationIndicator = true
    }
    if let location = manager.location, location.horizontalAccuracy >= 0 {
      HybridLocationAccess.latest = location
      listener(makeFix(location))
    }
    manager.startUpdatingLocation()
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    if let location = locations.last, location.horizontalAccuracy >= 0 {
      HybridLocationAccess.latest = location
      listener(makeFix(location))
    }
  }

  func stop() { manager.stopUpdatingLocation() }
}

private final class HeadingWatch: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()
  let listener: any Callback<HeadingSample, Void>

  init(listener: any Callback<HeadingSample, Void>) {
    self.listener = listener
    super.init()
    guard CLLocationManager.headingAvailable() else { return }
    manager.delegate = self
    manager.headingFilter = 1.5
    manager.headingOrientation = .portrait
    manager.startUpdatingHeading()
  }

  func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
    let hasTrue = newHeading.trueHeading >= 0
    let heading = hasTrue ? newHeading.trueHeading : newHeading.magneticHeading
    guard heading >= 0 else { return }
    let sample = HeadingSample(
      heading: heading,
      accuracyDeg: newHeading.headingAccuracy,
      trueNorth: hasTrue,
      timestamp: newHeading.timestamp.timeIntervalSince1970 * 1000
    )
    listener(sample)
  }

  func locationManagerShouldDisplayHeadingCalibration(_ manager: CLLocationManager) -> Bool {
    // Nie pokazujemy blokującego systemowego okna ósemki; interfejs 3D sam reaguje na niską dokładność.
    false
  }

  func stop() {
    manager.stopUpdatingHeading()
    manager.delegate = nil
  }
}

final class HybridLocationAccess: HybridLocationAccessSpec {
  private static let permission = LocationPermission()
  fileprivate static var latest: CLLocation?

  static func getPermission() throws -> String { permission.status }
  static func hasPrecisePermission() throws -> Bool {
    permission.status == "granted" && permission.manager.accuracyAuthorization == .fullAccuracy
  }

  static func requestPermission() throws -> any Promise<String> {
    let status = permission.status
    if status != "undetermined" { return .resolved(with: status) }
    if let pending = permission.request { return pending }
    let pending: any Promise<String> = .pending()
    permission.request = pending
    permission.manager.requestWhenInUseAuthorization()
    return pending
  }

  static func isEnabled() throws -> any Promise<Bool> {
    .parallel { CLLocationManager.locationServicesEnabled() }
  }

  static func lastKnown() throws -> LocationFix? {
    guard permission.status == "granted" else { return nil }
    guard let location = latest ?? permission.manager.location, location.horizontalAccuracy >= 0 else {
      return nil
    }
    return makeFix(location)
  }

  static func watch(highAccuracy: Bool, intervalMs: Double, distanceM: Double,
    listener: any Callback<LocationFix, Void>) throws -> any Callback<(), Void> {
    guard permission.status == "granted" else { throw CLError(.denied) }
    let watcher = LocationWatch(highAccuracy: highAccuracy, distanceM: distanceM, listener: listener)
    return .native { watcher.stop() }
  }

  static func watchHeading(listener: any Callback<HeadingSample, Void>) throws -> any Callback<(), Void> {
    let watcher = HeadingWatch(listener: listener)
    return .native { watcher.stop() }
  }
}
