import NitroUIApp
import JourneyLinks
import TripRuntime
#if DEBUG
import NitroUIDev
#endif
import NitroUIRuntime
import UIKit

@main
final class AppDelegate: NitroUIAppDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    nitroUIRegisterAppModules()
    TripNotificationDelegate.install(receive: JourneyUrlInbox.receive)
    #if DEBUG
    registerDevLoader()
    #endif
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
