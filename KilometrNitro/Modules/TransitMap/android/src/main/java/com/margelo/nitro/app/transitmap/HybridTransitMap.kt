package com.margelo.nitro.app.transitmap

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.ScrollView
import android.widget.FrameLayout
import android.webkit.WebChromeClient
import android.webkit.ConsoleMessage
import android.util.Log
import android.net.Uri
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import app.kilometr.maps.MapRequestHandler
import app.kilometr.maps.TilePack
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import kotlin.math.abs
import kotlin.math.roundToInt

private class MapTouchHost(context: Context) : FrameLayout(context) {
  private val holdMillis = 300L
  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private var decidingDirection = false
  private var startX = 0f
  private var startY = 0f

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (!isEnabled) return false
    var allowScroll = false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        startX = event.x
        startY = event.y
        decidingDirection = generateSequence(parent) { it.parent }.any { it is ScrollView }
        // Przewijanie musi poczekać na kierunek ruchu lub drugi palec.
        if (decidingDirection) parent?.requestDisallowInterceptTouchEvent(true)
      }
      MotionEvent.ACTION_POINTER_DOWN -> decidingDirection = false
      MotionEvent.ACTION_MOVE -> if (decidingDirection) {
        val dx = abs(event.x - startX)
        val dy = event.y - startY
        if (maxOf(dx, abs(dy)) > slop) {
          allowScroll = dy < -dx && event.eventTime - event.downTime < holdMillis
          decidingDirection = false
        }
      }
    }
    val handled = super.dispatchTouchEvent(event)
    if (allowScroll) parent?.requestDisallowInterceptTouchEvent(false)
    return handled
  }
}

class HybridTransitMap private constructor(
  private val webView: WebView,
  override val nativeState: ViewState,
) : HybridTransitMapSpec(), NativeView, ViewOperations by nativeState {
  @Volatile
  override var onMessage: Callback<(String) -> Unit>? = null
  private var pending: Pair<String, String?>? = null
  private var version = 0
  @Volatile
  private var destroyed = false

  private fun loadWhenMeasured(preload: Boolean = false) {
    if (destroyed) return
    val (html, origin) = pending ?: return
    if ((!preload && !webView.isAttachedToWindow) || webView.width == 0 || webView.height == 0) return
    pending = null
    webView.loadDataWithBaseURL(origin?.trimEnd('/')?.plus("/") ?: "https://kilometr.app/", html, "text/html", "UTF-8", null)
  }

  init {
    nativeState.bind(this)
    webView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> loadWhenMeasured() }
    webView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
      override fun onViewAttachedToWindow(view: View) {
        if (destroyed) return
        webView.onResume()
        loadWhenMeasured()
        webView.post {
          if (!destroyed && webView.isAttachedToWindow) {
            webView.evaluateJavascript("window.dispatchEvent(new Event('resize'));true", null)
          }
        }
      }
      override fun onViewDetachedFromWindow(view: View) = Unit
    })
    webView.webChromeClient = object : WebChromeClient() {
      override fun onConsoleMessage(message: ConsoleMessage): Boolean {
        if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
          // Adresy kafli i komunikaty JS mogą zawierać położenie pasażera.
          val cause = listOf("WebGL", "Worker", "CORS", "TypeError", "SyntaxError", "ReferenceError", "Failed to fetch")
            .firstOrNull { message.message().contains(it, ignoreCase = true) } ?: "JS"
          Log.w("KilometrMap", "WebView: $cause, wiersz ${message.lineNumber()}")
        }
        return true
      }
    }
    webView.webViewClient = object : WebViewClient() {
      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        Log.w("KilometrMap", "WebView renderer terminated (didCrash=${detail.didCrash()})")
        return true
      }

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = request.isForMainFrame

      override fun onPageFinished(view: WebView, url: String?) {
        val page = version
        view.evaluateJavascript("window.dispatchEvent(new Event('resize'));true", null)
        view.postDelayed({
          if (page == version && view.isAttachedToWindow) {
            view.evaluateJavascript("""(function(){
              var c=document.querySelector('canvas.maplibregl-canvas');
              return [innerWidth,innerHeight,c&&c.width,c&&c.height,document.querySelectorAll('.maplibregl-marker').length,
                performance.getEntriesByType('resource').filter(function(r){return r.name.includes('.pbf')}).length];
            })()""") { result -> Log.d("KilometrMap", "Widok, płótno, znaczniki, kafle: $result") }
          }
        }, 3500L)
      }
    }
    webView.addJavascriptInterface(MapBridge(), "ReactNativeWebView")
  }

  private inner class MapBridge {
    @JavascriptInterface
    fun postMessage(message: String) {
      onMessage?.callAndForget(message)
    }
  }

  override fun load(html: String, localOrigin: String?) {
    val url = localOrigin?.let(Uri::parse)
    require(url == null || (url.scheme == "http" && url.host == "127.0.0.1"))
    version++
    pending = html to localOrigin
    loadWhenMeasured()
  }

  override fun preload(html: String, width: Double, height: Double, localOrigin: String?) {
    val density = webView.resources.displayMetrics.density
    val w = (width * density).roundToInt().coerceAtLeast(1)
    val h = (height * density).roundToInt().coerceAtLeast(1)
    // WebView potrzebuje wymiarów także przed wpięciem do ekranu szczegółów.
    webView.measure(
      View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY),
    )
    webView.layout(0, 0, w, h)
    load(html, localOrigin)
    loadWhenMeasured(preload = true)
  }

  override fun discardPreload() {
    onMessage = null
    pending = null
    // Opóźnienie pozwala zakończyć animację powrotu, zanim Chromium zwolni kontekst WebGL.
    webView.postDelayed({
      if (destroyed) return@postDelayed
      destroyed = true
      try {
        webView.stopLoading()
        (webView.parent as? FrameLayout)?.removeView(webView)
        webView.destroy()
      } catch (t: Throwable) {
        Log.w("KilometrMap", "Nie udało się zwolnić WebView: ${t.message}")
      }
    }, 260L)
  }

  override fun evaluate(source: String) {
    webView.evaluateJavascript(source, null)
  }

  companion object : HybridTransitMapSpec.Companion {
    private val lock = Any()
    private var server: MapRequestHandler? = null
    private var packs = emptyList<TilePack>()

    @SuppressLint("SetJavaScriptEnabled")
    override fun constructor(): HybridTransitMap {
      // Przed renderem dokumentu WebView odsłania powierzchnię ekranu Nitro.
      val host = MapTouchHost(AndroidHost.context)
      val view = WebView(AndroidHost.context)
      view.setBackgroundColor(Color.TRANSPARENT)
      host.addView(view, FrameLayout.LayoutParams(-1, -1))
      view.isHorizontalScrollBarEnabled = false
      view.isVerticalScrollBarEnabled = false
      view.overScrollMode = View.OVER_SCROLL_NEVER
      view.settings.javaScriptEnabled = true
      view.settings.domStorageEnabled = true
      view.settings.databaseEnabled = true
      view.settings.allowFileAccess = false
      view.settings.allowContentAccess = false
      view.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
      view.settings.cacheMode = WebSettings.LOAD_DEFAULT
      view.settings.mediaPlaybackRequiresUserGesture = false
      return HybridTransitMap(view, ViewState(host))
    }

    override fun startTileServer(): Promise<String?> {
      val directory = File(AndroidHost.context.filesDir, "maps")
      return Promise.parallel {
        synchronized(lock) {
          server?.let { return@synchronized "http://127.0.0.1:${it.listeningPort}" }
          packs = directory.listFiles { file -> file.isFile && file.name.endsWith("-tiles.ktp") }
            ?.sortedBy { it.name }
            ?.mapNotNull { runCatching { TilePack(it) }.getOrNull() }
            ?: emptyList()
          if (packs.isEmpty()) return@synchronized null
          try {
            val handler = MapRequestHandler(packs, directory)
            handler.start(30_000, false)
            server = handler
            "http://127.0.0.1:${handler.listeningPort}"
          } catch (error: Exception) {
            packs.forEach { runCatching { it.close() } }
            packs = emptyList()
            null
          }
        }
      }
    }

    override fun stopTileServer(): Promise<Unit> = Promise.parallel {
      synchronized(lock) {
        server?.stop()
        server = null
        packs.forEach { runCatching { it.close() } }
        packs = emptyList()
      }
    }
  }
}
