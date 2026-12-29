package app.kilometr

import android.content.Intent
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import com.margelo.nitro.app.journeylinks.JourneyLinksInitializer
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Chroni przed jasną klatką okna zanim Nitro wyrenderuje pierwszy widok.
    val background = ColorDrawable(0xFF111414.toInt())
    window.setBackgroundDrawable(background)
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(background)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    JourneyLinksInitializer.receive(intent)
    setIntent(Intent(intent).setData(null))
  }
}
