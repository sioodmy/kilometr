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
  }

  func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    for context in contexts { JourneyUrlInbox.receive(context.url.absoluteString) }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    if let url = userActivity.webpageURL { JourneyUrlInbox.receive(url.absoluteString) }
  }
}
