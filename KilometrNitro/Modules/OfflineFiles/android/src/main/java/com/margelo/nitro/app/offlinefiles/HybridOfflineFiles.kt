package com.margelo.nitro.app.offlinefiles

import android.content.Context
import android.net.Uri
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Promise
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.zip.GZIPInputStream

object OfflineFilesInitializer : NitroActivityInitializer {
  internal lateinit var context: Context
    private set

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
  }
}

class HybridOfflineFiles : HybridOfflineFilesSpec() {
  companion object : HybridOfflineFilesSpec.Companion {
    override val documentDirectory: String
      get() = Uri.fromFile(OfflineFilesInitializer.context.filesDir).toString() + "/"

    override val cacheDirectory: String
      get() = Uri.fromFile(OfflineFilesInitializer.context.cacheDir).toString() + "/"

    private fun file(path: String): File {
      if (path.startsWith("/")) return File(path)
      val uri = Uri.parse(path)
      require(uri.scheme == "file" && uri.authority.isNullOrEmpty())
      return File(requireNotNull(uri.path))
    }

    override fun info(path: String): Promise<FileInfo> = Promise.parallel {
      val entry = file(path)
      FileInfo(entry.exists(), entry.isDirectory, entry.length().toDouble(), entry.lastModified() / 1000.0)
    }

    override fun list(path: String): Promise<Array<String>> = Promise.parallel {
      file(path).list() ?: throw IOException("Cannot list directory")
    }

    override fun mkdir(path: String, intermediates: Boolean): Promise<Unit> = Promise.parallel {
      val directory = file(path)
      val made = if (intermediates) directory.mkdirs() else directory.mkdir()
      if (!made && !directory.isDirectory) throw IOException("Cannot create directory")
    }

    private fun readBytes(path: String, offset: Double?, length: Double?): ArrayBuffer {
      if (offset == null && length == null) {
        return ArrayBuffer.copy(ByteBuffer.wrap(file(path).readBytes()))
      }
      return RandomAccessFile(file(path), "r").use { input ->
        val start = offset?.toLong() ?: 0L
        require(start >= 0 && (offset == null || start.toDouble() == offset))
        val available = (input.length() - start).coerceAtLeast(0)
        val requested = length?.toLong() ?: available
        require(requested >= 0 && (length == null || requested.toDouble() == length))
        val bytes = ByteArray(minOf(requested, available, Int.MAX_VALUE.toLong()).toInt())
        input.seek(start)
        input.readFully(bytes)
        ArrayBuffer.copy(ByteBuffer.wrap(bytes))
      }
    }

    override fun read(path: String, offset: Double?, length: Double?): Promise<ArrayBuffer> =
      Promise.parallel { readBytes(path, offset, length) }

    override fun readSync(path: String, offset: Double, length: Double): ArrayBuffer =
      readBytes(path, offset, length)

    override fun write(path: String, bytes: ArrayBuffer, append: Boolean): Promise<Unit> {
      val data = bytes.toByteArray()
      return Promise.parallel {
        val destination = file(path)
        if (append) destination.appendBytes(data)
        else replace(destination) { it.writeBytes(data) }
      }
    }

    private fun replace(destination: File, write: (File) -> Unit) {
      val temporary = File.createTempFile("kilometr-", ".tmp", destination.parentFile)
      try {
        write(temporary)
        Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
      } finally {
        temporary.delete()
      }
    }

    override fun remove(path: String, idempotent: Boolean): Promise<Unit> = Promise.parallel {
      val entry = file(path)
      if (entry.exists()) {
        if (!entry.deleteRecursively()) throw IOException("Cannot remove file")
      } else if (!idempotent) {
        throw IOException("File does not exist")
      }
    }

    override fun move(from: String, to: String): Promise<Unit> = Promise.parallel {
      Files.move(file(from).toPath(), file(to).toPath(), StandardCopyOption.REPLACE_EXISTING)
    }

    override fun copy(from: String, to: String): Promise<Unit> = Promise.parallel {
      Files.copy(file(from).toPath(), file(to).toPath(), StandardCopyOption.REPLACE_EXISTING)
    }

    override fun gunzip(from: String, to: String): Promise<Boolean> = Promise.parallel {
      replace(file(to)) { temporary ->
        GZIPInputStream(file(from).inputStream().buffered()).use { input ->
          temporary.outputStream().buffered().use { output -> input.copyTo(output) }
        }
      }
      true
    }
  }
}
