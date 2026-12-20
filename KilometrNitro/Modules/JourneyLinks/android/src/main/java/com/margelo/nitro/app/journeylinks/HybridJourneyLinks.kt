package com.margelo.nitro.app.journeylinks

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer
import java.io.File

object JourneyLinksInitializer : NitroActivityInitializer {
  internal lateinit var context: Context
    private set
  private val pending = ArrayDeque<String>()
  private val listeners = mutableSetOf<Callback<(String) -> Unit>>()
  private var picker: ActivityResultLauncher<Array<String>>? = null
  private var pendingPick: Promise<PickedDocument?>? = null

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
    val launcher = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      val result = pendingPick
      pendingPick = null
      if (result != null) {
        if (uri == null) result.resolve(null)
        else Promise.parallel { copyDocument(uri) }
          .then { result.resolve(it) }
          .catch { result.reject(it) }
      }
    }
    picker = launcher
    activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onDestroy(owner: LifecycleOwner) {
        if (picker !== launcher) return
        picker = null
        pendingPick?.resolve(null)
        pendingPick = null
      }
    })
    if (activity.intent?.data != null) {
      val intent = activity.intent
      receive(intent)
      activity.intent = Intent(intent).setData(null)
    }
  }

  internal fun pick(types: Array<String>): Promise<PickedDocument?> {
    val launcher = picker ?: return Promise.rejected(IllegalStateException("Activity unavailable"))
    if (pendingPick != null) return Promise.rejected(IllegalStateException("File picker already open"))
    val result = Promise<PickedDocument?>()
    pendingPick = result
    try {
      launcher.launch(types)
    } catch (error: RuntimeException) {
      pendingPick = null
      result.reject(error)
    }
    return result
  }

  private fun copyDocument(uri: Uri): PickedDocument {
    val resolver = context.contentResolver
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      if (it.moveToFirst()) it.getString(0) else null
    } ?: "document"
    val file = File.createTempFile("kilometr-", ".import", context.cacheDir)
    try {
      val input = checkNotNull(resolver.openInputStream(uri))
      input.use { source ->
        file.outputStream().use { target ->
          val buffer = ByteArray(64 * 1024)
          var size = 0L
          while (true) {
            val count = source.read(buffer)
            if (count < 0) break
            size += count
            require(size <= 64 * 1024 * 1024) { "Document exceeds the import limit" }
            target.write(buffer, 0, count)
          }
        }
      }
      return PickedDocument(Uri.fromFile(file).toString(), name, file.length().toDouble())
    } catch (error: Exception) {
      file.delete()
      throw error
    }
  }

  fun receive(intent: Intent) {
    val value = intent.dataString ?: return
    if (value.length > 50_000) return
    if (listeners.isEmpty()) {
      if (pending.size >= 8) pending.removeFirst()
      pending.addLast(value)
    } else {
      listeners.toList().forEach { it.callAndForget(value) }
    }
  }

  internal fun observe(listener: Callback<(String) -> Unit>): Callback<() -> Unit> {
    listeners.add(listener)
    while (pending.isNotEmpty()) listener.callAndForget(pending.removeFirst())
    return Callback.native {
      listeners.remove(listener)
      Unit
    }
  }
}

class HybridJourneyLinks : HybridJourneyLinksSpec() {
  companion object : HybridJourneyLinksSpec.Companion {
    override fun observe(listener: Callback<(String) -> Unit>): Callback<() -> Unit> =
      JourneyLinksInitializer.observe(listener)

    override fun share(text: String): Promise<Unit> = try {
      val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
      val chooser = Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      JourneyLinksInitializer.context.startActivity(chooser)
      Promise.resolved(Unit)
    } catch (error: Exception) {
      Promise.rejected(error)
    }

    override fun copy(text: String) {
      val clipboard = checkNotNull(JourneyLinksInitializer.context.getSystemService(ClipboardManager::class.java))
      clipboard.setPrimaryClip(ClipData.newPlainText(null, text))
    }

    override fun pickDocument(types: Array<String>): Promise<PickedDocument?> = JourneyLinksInitializer.pick(types)

    override fun shareDocument(uri: String, mimeType: String, message: String?): Promise<Unit> = try {
      val context = JourneyLinksInitializer.context
      val path = checkNotNull(Uri.parse(uri).path)
      val file = File(path).canonicalFile
      val shareUri = FileProvider.getUriForFile(context, "${context.packageName}.exports", file)
      val send = if (mimeType == "application/pdf" && file.parentFile == File(context.filesDir, "tickets")) {
        Intent(Intent.ACTION_VIEW).setDataAndType(shareUri, mimeType)
      } else {
        Intent(Intent.ACTION_SEND).setType(mimeType).putExtra(Intent.EXTRA_STREAM, shareUri)
      }
      send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (message != null) send.putExtra(Intent.EXTRA_TEXT, message)
      context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      Promise.resolved(Unit)
    } catch (error: Exception) {
      Promise.rejected(error)
    }
  }
}
