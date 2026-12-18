package app.kilometr.nitro

import android.content.Intent
import com.margelo.nitro.app.journeylinks.JourneyLinksInitializer
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    JourneyLinksInitializer.receive(intent)
    setIntent(Intent(intent).setData(null))
  }
}
