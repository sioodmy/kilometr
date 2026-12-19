package com.margelo.nitro.app.transitmap

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.webkit.JavascriptInterface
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

class HybridTransitMap private constructor(
  private val webView: WebView,
  override val nativeState: ViewState,
) : HybridTransitMapSpec(), NativeView, ViewOperations by nativeState {
  @Volatile
  override var onMessage: Callback<(String) -> Unit>? = null
  private var loaded = false

  init {
    nativeState.bind(this)
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        if (!request.isForMainFrame) return false
        if (!loaded) {
          loaded = true
          return false
        }
        val url = request.url
        val host = url.host
        return !(url.scheme == "https" && host == "kilometr.app") && host != "127.0.0.1" && host != "localhost"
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
    loaded = false
    webView.loadDataWithBaseURL(localOrigin ?: "https://kilometr.app/", html, "text/html", "UTF-8", null)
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
      val view = WebView(AndroidHost.context)
      view.setBackgroundColor(Color.TRANSPARENT)
      view.settings.javaScriptEnabled = true
      view.settings.domStorageEnabled = true
      view.settings.databaseEnabled = true
      view.settings.allowFileAccess = false
      view.settings.allowContentAccess = false
      view.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
      view.settings.cacheMode = WebSettings.LOAD_DEFAULT
      view.settings.mediaPlaybackRequiresUserGesture = false
      view.settings.useWideViewPort = true
      view.settings.loadWithOverviewMode = true
      return HybridTransitMap(view, ViewState(view))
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
