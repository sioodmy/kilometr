package com.margelo.nitro.app.wilgatts

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.util.Log
import com.margelo.nitro.core.Promise
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.nio.LongBuffer
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Mostek JNI do fonemizera Wilga (`wilga_pl.wasm` z SIMD128) działającego w natywnym Rust (`wasmi`).
 * Nazwa klasy i sygnatury metod są chronione w proguard-rules.pro.
 */
object WilgaNativeBridge {
  val isLoaded: Boolean = try {
    System.loadLibrary("kilometr_raptor")
    true
  } catch (err: Throwable) {
    Log.e("WilgaTts", "Nie udało się załadować libkilometr_raptor: ${err.message}", err)
    false
  }

  @JvmStatic external fun nativeLoadFrontend(wasmBytes: ByteArray): ByteArray?
  @JvmStatic external fun nativeCallFrontend(fnName: ByteArray, input: ByteArray): ByteArray?
}

/**
 * Inicjalizator modułu Wilga TTS (polski, wyłącznie głos Marta, voiceId = 1).
 * Dostarcza kontekst aplikacji do AudioManager, dyskowego cache i preferencji benchmarku SoC.
 */
object WilgaTtsInitializer : NitroActivityInitializer {
  internal lateinit var context: Context
    private set

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
  }
}

/**
 * Natywny, w pełni lokalny silnik syntezy mowy Wilga dla Androida.
 *
 * Optymalizacje pod Google Tensor (Pixel 7a/7/8/9) i pozostałe układy ARM64:
 * 1. Automatyczny dobór najszybszego backendu przy pierwszym rozruchu: wielowątkowy XNNPACK NEON
 *    kontra CPU. Zwycięski backend zostaje zapisany per układ SoC.
 * 2. Front-end fonemizujący `wilga_pl.wasm` (SIMD128) w natywnym runtime Rust (`wasmi` w libkilometr_raptor.so)
 *    utrzymywany w pamięci bez narzutu GC i bez ponownego ładowania słowników.
 * 3. Dwupoziomowy cache (RAM + dysk PCM16 24 kHz) oraz dedykowany wątek pre-generowania w tle
 *    z deduplikacją zleceń w locie.
 * 4. Odtwarzanie przez AudioTrack (USAGE_ASSISTANCE_NAVIGATION_GUIDANCE) z duckingiem muzyki.
 */
class HybridWilgaTts : HybridWilgaTtsSpec() {

  companion object : HybridWilgaTtsSpec.Companion {
    private const val TAG = "WilgaTts"
    private const val SAMPLE_RATE = 24_000
    private const val VOICE_MARTA_ID = 1L
    private const val MAX_TOKENS = 500
    private const val MAX_RAM_BYTES = 24 * 1024 * 1024 // ~8 min mowy 24 kHz PCM16
    private const val PREFS_NAME = "kilometr-wilga-tts"

    private val engineLock = Any()
    private val frontendLock = Any()
    private val playbackLock = Any()
    private var speechGeneration = 0

    private val prewarmExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread({
        Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
        runnable.run()
      }, "wilga-prewarm").apply { isDaemon = true }
    }

    private val speakExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread({
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        runnable.run()
      }, "wilga-speak").apply { isDaemon = true }
    }

    @Volatile private var ortEnv: OrtEnvironment? = null
    @Volatile private var ortSession: OrtSession? = null
    @Volatile private var activeProvider: String = "uninitialized"
    @Volatile private var loadedModelPath: String? = null
    @Volatile private var loadedWasmPath: String? = null
    @Volatile private var frontendReady: Boolean = false
    @Volatile private var activeTrack: AudioTrack? = null
    @Volatile private var activeFocus: AudioFocusRequest? = null
    @Volatile private var activeWakeLock: PowerManager.WakeLock? = null
    @Volatile private var activePlaybackLatch: CountDownLatch? = null
    @Volatile private var activePlaybackEndAtMs: Long = 0L
    @Volatile private var fallbackTts: TextToSpeech? = null
    @Volatile private var fallbackReady = false

    private val ramCache = ConcurrentHashMap<String, ByteArray>()
    private val ramOrder = ArrayDeque<String>()
    private val ramBytes = AtomicLong(0L)
    private val inflight = ConcurrentHashMap<String, CompletableFuture<SynthClip>>()

    private val synthCount = AtomicInteger(0)
    private val synthTotalMs = AtomicLong(0L)

    private data class SynthClip(
      val pcm16: ByteArray,
      val synthMs: Double,
      val audioMs: Double,
      val cached: Boolean,
    )

    private data class Phonemes(
      val ids: LongArray,
      val stress: LongArray,
    )

    private fun cacheDir(): File {
      val dir = File(WilgaTtsInitializer.context.cacheDir, "wilga-marta-pcm")
      if (!dir.exists()) dir.mkdirs()
      return dir
    }

    private fun safeDiskFile(key: String): File {
      val digest = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
      val hex = digest.take(12).joinToString("") { "%02x".format(it) }
      return File(cacheDir(), "$hex.pcm")
    }

    private fun readFromCache(key: String): ByteArray? {
      ramCache[key]?.let { return it }
      val file = safeDiskFile(key)
      if (!file.exists() || file.length() < 128L) return null
      val bytes = runCatching { file.readBytes() }.getOrNull() ?: return null
      putInRam(key, bytes)
      return bytes
    }

    private fun putInRam(key: String, pcm: ByteArray) {
      synchronized(ramOrder) {
        if (ramCache.containsKey(key)) return
        while (ramBytes.get() + pcm.size > MAX_RAM_BYTES && ramOrder.isNotEmpty()) {
          val evictedKey = ramOrder.removeFirst()
          val evicted = ramCache.remove(evictedKey)
          if (evicted != null) ramBytes.addAndGet(-evicted.size.toLong())
        }
        ramCache[key] = pcm
        ramOrder.addLast(key)
        ramBytes.addAndGet(pcm.size.toLong())
      }
    }

    private fun persistCache(key: String, pcm: ByteArray) {
      putInRam(key, pcm)
      runCatching {
        val file = safeDiskFile(key)
        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeBytes(pcm)
        tmp.renameTo(file)
      }
    }

    private fun callWasmStringFn(fnName: String, input: String): String {
      synchronized(frontendLock) {
        if (!frontendReady) error("Front-end fonemizujący Wilga nie został załadowany")
        val raw = WilgaNativeBridge.nativeCallFrontend(
          fnName.toByteArray(Charsets.UTF_8),
          input.toByteArray(Charsets.UTF_8),
        ) ?: error("Brak odpowiedzi natywnego fonemizera Wilga")
        if (raw.isEmpty()) error("Pusta odpowiedź fonemizera Wilga")
        val payload = String(raw, 1, raw.size - 1, Charsets.UTF_8)
        if (raw[0].toInt() != 0) error(payload)
        return payload
      }
    }

    private fun normalizeAndPhonemize(text: String): List<Phonemes> {
      val normalizedJson = JSONObject(callWasmStringFn("normalize", text))
      val normalized = normalizedJson.optString("text", text).trim()
      if (normalized.isEmpty()) return emptyList()

      val sentences = splitPolishSentences(normalized)
      val out = ArrayList<Phonemes>(sentences.size)
      for (sentence in sentences) {
        appendPhonemizedPiece(sentence, out)
      }
      return out
    }

    private fun appendPhonemizedPiece(piece: String, out: MutableList<Phonemes>) {
      val json = JSONObject(callWasmStringFn("phonemize", piece))
      if (json.has("error")) return
      val idsArr = json.getJSONArray("ids")
      val stressArr = json.getJSONArray("stress")
      if (idsArr.length() <= MAX_TOKENS) {
        val ids = LongArray(idsArr.length()) { idsArr.getLong(it) }
        val stress = LongArray(stressArr.length()) { stressArr.getLong(it) }
        out.add(Phonemes(ids, stress))
        return
      }
      val words = piece.split(' ').filter { it.isNotBlank() }
      if (words.size < 2) return
      val mid = words.size / 2
      appendPhonemizedPiece(words.subList(0, mid).joinToString(" "), out)
      appendPhonemizedPiece(words.subList(mid, words.size).joinToString(" "), out)
    }

    private fun splitPolishSentences(text: String): List<String> {
      val clean = text.replace(Regex("\\s+"), " ").trim()
      if (clean.isEmpty()) return emptyList()
      val finished = if (clean.last() in ".!?…") clean else "$clean."
      return finished
        .split(Regex("(?<=[.!?…])\\s+(?=[A-ZĄĆĘŁŃÓŚŹŻ0-9])"))
        .map { it.trim() }
        .filter { it.any(Char::isLetterOrDigit) }
    }

    private fun buildSessionOptions(provider: String): OrtSession.SessionOptions {
      val opts = OrtSession.SessionOptions()
      opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
      opts.setExecutionMode(OrtSession.SessionOptions.ExecutionMode.SEQUENTIAL)
      val threads = max(2, min(4, Runtime.getRuntime().availableProcessors() / 2))
      // Przy XNNPACK pula wątków ORT powinna mieć 1 wątek, żeby nie konkurować z pulą XNNPACK na ARM64.
      opts.setIntraOpNumThreads(if (provider == "xnnpack") 1 else threads)
      opts.setInterOpNumThreads(1)
      // Zapobiega ciągłemu kręceniu wątków między komunikatami (oszczędność baterii).
      opts.addConfigEntry("session.intra_op.allow_spinning", "0")

      when (provider) {
        "xnnpack" -> {
          opts.addXnnpack(mapOf("intra_op_num_threads" to threads.toString()))
        }
      }
      return opts
    }

    private fun ensureFallbackTts(): TextToSpeech? {
      fallbackTts?.let { if (fallbackReady) return it }
      val latch = CountDownLatch(1)
      var created: TextToSpeech? = null
      created = TextToSpeech(WilgaTtsInitializer.context) { status ->
        if (status == TextToSpeech.SUCCESS) {
          runCatching {
            created?.language = Locale("pl", "PL")
            created?.setAudioAttributes(
              AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build(),
            )
            fallbackReady = true
          }
        }
        latch.countDown()
      }
      fallbackTts = created
      runCatching { latch.await(1500L, TimeUnit.MILLISECONDS) }
      return if (fallbackReady) fallbackTts else null
    }

    private fun speakSystemFallback(text: String, speed: Float, interrupt: Boolean) {
      val tts = ensureFallbackTts() ?: return
      synchronized(playbackLock) {
        stopPlaybackLocked()
        runCatching {
          tts.setSpeechRate(speed.coerceIn(0.8f, 1.3f))
          tts.speak(
            text,
            if (interrupt) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD,
            null,
            "kilometr-nav-${SystemClock.elapsedRealtime()}",
          )
        }
      }
    }

    private fun runUtterance(session: OrtSession, env: OrtEnvironment, ph: Phonemes, speed: Float): FloatArray {
      val n = ph.ids.size.toLong()
      val inputs = HashMap<String, OnnxTensor>(7)
      try {
        inputs["tokens"] = OnnxTensor.createTensor(env, LongBuffer.wrap(ph.ids), longArrayOf(1L, n))
        inputs["stress"] = OnnxTensor.createTensor(env, LongBuffer.wrap(ph.stress), longArrayOf(1L, n))
        inputs["voice"] = OnnxTensor.createTensor(env, LongBuffer.wrap(longArrayOf(VOICE_MARTA_ID)), longArrayOf(1L))
        inputs["speed"] = OnnxTensor.createTensor(env, FloatBuffer.wrap(floatArrayOf(speed)), longArrayOf(1L))
        inputs["pitch_shift"] = OnnxTensor.createTensor(env, FloatBuffer.wrap(floatArrayOf(0f)), longArrayOf(1L))
        inputs["pitch_range"] = OnnxTensor.createTensor(env, FloatBuffer.wrap(floatArrayOf(1f)), longArrayOf(1L))
        if (session.inputNames.contains("express")) {
          inputs["express"] = OnnxTensor.createTensor(env, FloatBuffer.wrap(floatArrayOf(0f, 0f)), longArrayOf(1L, 2L))
        }
        session.run(inputs).use { result ->
          val audioVal = result.get("audio").orElse(null) as? OnnxTensor ?: return FloatArray(0)
          val fb = audioVal.floatBuffer
          val samples = FloatArray(fb.remaining())
          fb.get(samples)
          return samples
        }
      } finally {
        for (tensor in inputs.values) runCatching { tensor.close() }
      }
    }

    private fun floatToPcm16(chunks: List<FloatArray>): ByteArray {
      var totalSamples = 0
      var peak = 0.0001f
      for (c in chunks) {
        totalSamples += c.size
        for (v in c) {
          val a = abs(v)
          if (a > peak) peak = a
        }
      }
      val scale = if (peak > 0.99f) 0.99f / peak else 1.0f
      val out = ByteBuffer.allocate(totalSamples * 2).order(ByteOrder.LITTLE_ENDIAN)
      for (c in chunks) {
        for (v in c) {
          val s = max(-1f, min(1f, v * scale))
          out.putShort((s * 32767f).roundToInt().toShort())
        }
      }
      return out.array()
    }

    private fun synthesizeSync(key: String, text: String, speed: Float): SynthClip {
      readFromCache(key)?.let { cachedPcm ->
        val audioMs = (cachedPcm.size / 2.0) * 1000.0 / SAMPLE_RATE
        return SynthClip(cachedPcm, 0.0, audioMs, cached = true)
      }

      val future = inflight.computeIfAbsent(key) {
        CompletableFuture.supplyAsync({
          try {
            val t0 = SystemClock.elapsedRealtime()
            val env = ortEnv ?: error("Wilga ONNX Runtime nie jest zainicjalizowany")
            val session = ortSession ?: error("Sesja modelu Wilga nie jest załadowana")
            val pieces = normalizeAndPhonemize(text)
            val waves = ArrayList<FloatArray>(pieces.size)
            for (ph in pieces) {
              val w = synchronized(engineLock) { runUtterance(session, env, ph, speed) }
              if (w.isNotEmpty()) waves.add(w)
            }
            val pcm = floatToPcm16(waves)
            val elapsed = (SystemClock.elapsedRealtime() - t0).toDouble()
            if (pcm.isNotEmpty()) {
              persistCache(key, pcm)
              synthCount.incrementAndGet()
              synthTotalMs.addAndGet(elapsed.toLong())
            }
            val audioMs = (pcm.size / 2.0) * 1000.0 / SAMPLE_RATE
            SynthClip(pcm, elapsed, audioMs, cached = false)
          } finally {
            inflight.remove(key)
          }
        }, prewarmExecutor)
      }
      return future.get()
    }

    private fun playPcm16(pcm: ByteArray, generation: Int, interrupt: Boolean) {
      if (pcm.isEmpty()) return

      // Jeśli komunikat nie przerywa (interrupt = false), czekamy aż obecna wypowiedź dobiegnie końca,
      // żeby nie urywać głosu Marty w pół zdania.
      if (!interrupt) {
        val pendingLatch: CountDownLatch?
        val waitMs: Long
        synchronized(playbackLock) {
          if (generation != speechGeneration) return
          pendingLatch = activePlaybackLatch
          waitMs = max(250L, activePlaybackEndAtMs - SystemClock.elapsedRealtime() + 650L)
        }
        if (pendingLatch != null) {
          runCatching { pendingLatch.await(min(waitMs, 14_000L), TimeUnit.MILLISECONDS) }
          synchronized(playbackLock) {
            if (generation != speechGeneration) return
          }
          // Krótki naturalny oddech między kolejkowanymi komunikatami.
          runCatching { Thread.sleep(180L) }
        }
      }

      synchronized(playbackLock) {
        if (generation != speechGeneration) return
        stopPlaybackLocked()
        val ctx = WilgaTtsInitializer.context
        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()

        var focusReq: AudioFocusRequest? = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioManager != null) {
          focusReq = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setAudioAttributes(attrs)
            .setWillPauseWhenDucked(false)
            .build()
          audioManager.requestAudioFocus(focusReq)
          activeFocus = focusReq
        }

        val format = AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(SAMPLE_RATE)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build()

        val minBuf = AudioTrack.getMinBufferSize(
          SAMPLE_RATE,
          AudioFormat.CHANNEL_OUT_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
        )
        val track = AudioTrack.Builder()
          .setAudioAttributes(attrs)
          .setAudioFormat(format)
          .setBufferSizeInBytes(max(minBuf, pcm.size))
          .setTransferMode(AudioTrack.MODE_STATIC)
          .build()

        val latch = CountDownLatch(1)
        val durationMs = ((pcm.size / 2L) * 1000L / SAMPLE_RATE).coerceAtLeast(120L)
        activeTrack = track
        activePlaybackLatch = latch
        activePlaybackEndAtMs = SystemClock.elapsedRealtime() + durationMs
        // Krótki WakeLock z twardym limitem czasu chroni komunikat przed ucięciem w Doze na zablokowanym ekranie.
        runCatching {
          val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
          val lock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "${ctx.packageName}:wilgaNav")
          lock?.setReferenceCounted(false)
          lock?.acquire((durationMs + 2_500L).coerceAtMost(20_000L))
          activeWakeLock = lock
        }

        track.write(pcm, 0, pcm.size)
        track.setNotificationMarkerPosition(pcm.size / 2)
        track.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
          override fun onMarkerReached(t: AudioTrack?) {
            synchronized(playbackLock) {
              if (activeTrack === t) {
                releaseFocusLocked()
                releaseWakeLockLocked()
                runCatching { t?.release() }
                activeTrack = null
                activePlaybackEndAtMs = 0L
                activePlaybackLatch?.countDown()
                activePlaybackLatch = null
              }
            }
          }
          override fun onPeriodicNotification(t: AudioTrack?) = Unit
        })
        track.play()
      }
    }

    private fun releaseFocusLocked() {
      val req = activeFocus ?: return
      activeFocus = null
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val am = WilgaTtsInitializer.context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        runCatching { am?.abandonAudioFocusRequest(req) }
      }
    }

    private fun releaseWakeLockLocked() {
      val lock = activeWakeLock ?: return
      activeWakeLock = null
      runCatching {
        if (lock.isHeld) lock.release()
      }
    }

    private fun stopPlaybackLocked() {
      val track = activeTrack
      activeTrack = null
      activePlaybackEndAtMs = 0L
      activePlaybackLatch?.countDown()
      activePlaybackLatch = null
      if (track != null) {
        runCatching {
          if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.stop()
          track.release()
        }
      }
      runCatching { fallbackTts?.stop() }
      releaseFocusLocked()
      releaseWakeLockLocked()
    }

    override fun getStatus(): WilgaStatus {
      val count = synthCount.get()
      val avg = if (count > 0) synthTotalMs.get().toDouble() / count else 0.0
      return WilgaStatus(
        ready = ortSession != null && frontendReady,
        provider = activeProvider,
        cachedItems = ramCache.size.toDouble(),
        avgSynthMs = avg,
      )
    }

    override fun sha256(path: String): Promise<String> = Promise.parallel {
      val digest = MessageDigest.getInstance("SHA-256")
      File(path.removePrefix("file://")).inputStream().use { input ->
        val buffer = ByteArray(256 * 1024)
        var size = input.read(buffer)
        while (size != -1) {
          digest.update(buffer, 0, size)
          size = input.read(buffer)
        }
      }
      digest.digest().joinToString("") { "%02x".format(it) }
    }

    override fun initialize(modelPath: String, frontendWasmPath: String): Promise<WilgaInitResult> {
      return Promise.parallel {
        val t0 = SystemClock.elapsedRealtime()
        synchronized(engineLock) {
          if (ortSession != null && frontendReady && loadedModelPath == modelPath && loadedWasmPath == frontendWasmPath) {
            return@parallel WilgaInitResult(
              ready = true,
              provider = activeProvider,
              warmupMs = (SystemClock.elapsedRealtime() - t0).toDouble(),
              error = null,
            )
          }
        }

        val modelFile = File(modelPath.removePrefix("file://"))
        val wasmFile = File(frontendWasmPath.removePrefix("file://"))
        if (!modelFile.exists() || !wasmFile.exists()) {
          Log.w(TAG, "Brak lokalnych plików modelu Wilga (model=${modelFile.exists()}, wasm=${wasmFile.exists()})")
          return@parallel WilgaInitResult(
            ready = false,
            provider = "missing",
            warmupMs = 0.0,
            error = "Brak lokalnych plików modelu Wilga.",
          )
        }

        try {
          if (!WilgaNativeBridge.isLoaded) {
            error("Biblioteka natywna kilometr_raptor nie została załadowana")
          }
          synchronized(frontendLock) {
            if (!frontendReady || loadedWasmPath != frontendWasmPath) {
              val wasmBytes = wasmFile.readBytes()
              val errBytes = WilgaNativeBridge.nativeLoadFrontend(wasmBytes)
              if (errBytes == null) {
                error("Natywny loader fonemizera Wilga zwrócił null")
              }
              if (errBytes.isNotEmpty()) {
                error(String(errBytes, Charsets.UTF_8))
              }
              frontendReady = true
            }
          }

          val env = OrtEnvironment.getEnvironment()
          val prefs = WilgaTtsInitializer.context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
          val soc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Build.SOC_MODEL else Build.MODEL
          val socKey = "best_ep_v3_${soc}_${Build.VERSION.SDK_INT}"
          val savedEp = prefs.getString(socKey, null)

          val warmupPhonemes = normalizeAndPhonemize("Teraz w prawo.").first()
          val chosen: Pair<String, OrtSession> = if (savedEp != null && (savedEp == "xnnpack" || savedEp == "cpu")) {
            val session = runCatching {
              buildSessionOptions(savedEp).use { env.createSession(modelFile.absolutePath, it) }
            }.getOrNull()
            if (session != null) {
              savedEp to session
            } else {
              "xnnpack" to buildSessionOptions("xnnpack").use { env.createSession(modelFile.absolutePath, it) }
            }
          } else {
            // Jednorazowy mikro-benchmark (1x rozgrzewka + 1x pomiar): XNNPACK NEON vs CPU.
            val candidates = listOf("xnnpack", "cpu")
            var bestName = "cpu"
            var bestSession: OrtSession? = null
            var bestMs = Long.MAX_VALUE

            for (cand in candidates) {
              val sess = runCatching {
                buildSessionOptions(cand).use { env.createSession(modelFile.absolutePath, it) }
              }.onFailure { err ->
                Log.w(TAG, "Nie udało się utworzyć sesji ORT ($cand): ${err.message}")
              }.getOrNull() ?: continue

              val warmed = runCatching { runUtterance(sess, env, warmupPhonemes, 1.0f).isNotEmpty() }.getOrDefault(false)
              val s0 = SystemClock.elapsedRealtimeNanos()
              val ok = warmed && runCatching { runUtterance(sess, env, warmupPhonemes, 1.0f).isNotEmpty() }.getOrDefault(false)
              val dt = if (ok) SystemClock.elapsedRealtimeNanos() - s0 else Long.MAX_VALUE

              if (dt < bestMs) {
                bestSession?.close()
                bestSession = sess
                bestName = cand
                bestMs = dt
              } else {
                sess.close()
              }
            }

            val finalSession = bestSession ?: buildSessionOptions("cpu").use { env.createSession(modelFile.absolutePath, it) }
            prefs.edit().putString(socKey, bestName).apply()
            bestName to finalSession
          }

          synchronized(engineLock) {
            ortSession?.close()
            ortEnv = env
            ortSession = chosen.second
            activeProvider = chosen.first
            loadedModelPath = modelPath
            loadedWasmPath = frontendWasmPath
          }

          val elapsedMs = SystemClock.elapsedRealtime() - t0
          Log.i(TAG, "Wilga gotowa: ep=${chosen.first}, warmup=${elapsedMs}ms")
          WilgaInitResult(
            ready = true,
            provider = chosen.first,
            warmupMs = elapsedMs.toDouble(),
            error = null,
          )
        } catch (err: Throwable) {
          Log.e(TAG, "Błąd inicjalizacji Wilga: ${err.javaClass.simpleName}: ${err.message}", err)
          WilgaInitResult(
            ready = false,
            provider = "error",
            warmupMs = (SystemClock.elapsedRealtime() - t0).toDouble(),
            error = err.message ?: err.javaClass.simpleName,
          )
        }
      }
    }

    override fun prewarm(key: String, text: String, speed: Double): Promise<WilgaSynthResult> {
      return Promise.parallel {
        val clip = synthesizeSync(key, text, speed.toFloat().coerceIn(0.75f, 1.35f))
        WilgaSynthResult(
          cached = clip.cached,
          synthMs = clip.synthMs,
          audioMs = clip.audioMs,
          provider = activeProvider,
        )
      }
    }

    override fun speak(key: String, text: String, speed: Double, interrupt: Boolean): Promise<WilgaSynthResult> {
      val generation = synchronized(playbackLock) {
        if (interrupt) {
          ++speechGeneration
          activePlaybackLatch?.countDown()
          speechGeneration
        } else {
          speechGeneration
        }
      }
      val clampedSpeed = speed.toFloat().coerceIn(0.75f, 1.35f)
      return Promise.parallel {
        val clip = runCatching { synthesizeSync(key, text, clampedSpeed) }.getOrNull()
        if (clip != null && clip.pcm16.isNotEmpty()) {
          speakExecutor.execute {
            playPcm16(clip.pcm16, generation, interrupt)
          }
          WilgaSynthResult(
            cached = clip.cached,
            synthMs = clip.synthMs,
            audioMs = clip.audioMs,
            provider = activeProvider,
          )
        } else {
          speakExecutor.execute {
            if (generation == speechGeneration) {
              speakSystemFallback(text, clampedSpeed, interrupt)
            }
          }
          WilgaSynthResult(
            cached = false,
            synthMs = 0.0,
            audioMs = 0.0,
            provider = "system-tts",
          )
        }
      }
    }

    override fun isCached(key: String): Boolean {
      return ramCache.containsKey(key) || safeDiskFile(key).exists()
    }

    override fun stop() {
      synchronized(playbackLock) {
        ++speechGeneration
        stopPlaybackLocked()
      }
    }

    override fun clearCache() {
      synchronized(ramOrder) {
        ramCache.clear()
        ramOrder.clear()
        ramBytes.set(0L)
      }
      runCatching {
        cacheDir().listFiles()?.forEach { it.delete() }
      }
    }
  }
}
