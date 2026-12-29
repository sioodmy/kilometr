import JourneyLinks
import NitroUIRuntime
import UIKit

final class SceneDelegate: NitroUISceneDelegate {
  override func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions
  ) {
    for context in connectionOptions.urlContexts { JourneyUrlInbox.receive(context.url.absoluteString) }
    for activity in connectionOptions.userActivities {
      if let url = activity.webpageURL { JourneyUrlInbox.receive(url.absoluteString) }
    }
    super.scene(scene, willConnectTo: session, options: connectionOptions)
    // Chroni przed jasną klatką między launch screenem a pierwszym widokiem Nitro.
    let launchColor = UIColor(named: "LaunchBackground")
      ?? UIColor(red: 17 / 255, green: 20 / 255, blue: 20 / 255, alpha: 1)
    if let windowScene = scene as? UIWindowScene {
      for window in windowScene.windows {
        window.backgroundColor = launchColor
        window.rootViewController?.view.backgroundColor = launchColor
      }
    }
  }

  func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    for context in contexts { JourneyUrlInbox.receive(context.url.absoluteString) }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    if let url = userActivity.webpageURL { JourneyUrlInbox.receive(url.absoluteString) }
  }
}
