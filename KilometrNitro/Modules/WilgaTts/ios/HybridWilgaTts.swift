import AVFoundation
import CryptoKit
import Foundation
import JavaScriptCore
import NitroModules
#if canImport(onnxruntime)
import onnxruntime
#endif

final class HybridWilgaTts: HybridWilgaTtsSpec {
  private static let sampleRate: Double = 24_000
  private static let voiceMartaId: Int64 = 1
  private static let maxTokens = 500
  private static let maxRamBytes = 24 * 1024 * 1024

  private static let synthQueue = DispatchQueue(label: "app.kilometr.wilga.synth", qos: .utility)
  private static let stateLock = NSLock()
  private static let frontendLock = NSLock()
  private static let audioLock = NSLock()

  private static var jsContext: JSContext?
  private static var activeProvider = "uninitialized"
  private static var loadedModelPath: String?
  private static var loadedWasmPath: String?
  private static var synthCount = 0
  private static var synthTotalMs: Double = 0

  private static var ramCache: [String: Data] = [:]
  private static var ramOrder: [String] = []
  private static var ramBytes = 0

  private static var audioEngine: AVAudioEngine?
  private static var playerNode: AVAudioPlayerNode?
  private static var speechGeneration = 0
  private static var playbackSequence = 0

  #if canImport(onnxruntime)
  private static var ortEnv: OpaquePointer?
  private static var ortSession: OpaquePointer?
  #endif

  private struct Phonemes {
    let ids: [Int64]
    let stress: [Int64]
  }

  private struct SynthClip {
    let pcm16: Data
    let synthMs: Double
    let audioMs: Double
    let cached: Bool
  }

  private static func cleanPath(_ raw: String) -> String {
    if raw.hasPrefix("file://"), let u = URL(string: raw) {
      return u.path
    }
    return raw
  }

  private static func cacheDirectory() -> URL {
    let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
    let dir = base.appendingPathComponent("wilga-marta-pcm", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private static func diskFile(for key: String) -> URL {
    let digest = SHA256.hash(data: Data(key.utf8))
    let hex = digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    return cacheDirectory().appendingPathComponent("\(hex).pcm")
  }

  private static func readCache(key: String) -> Data? {
    stateLock.lock()
    if let hit = ramCache[key] {
      stateLock.unlock()
      return hit
    }
    stateLock.unlock()

    let url = diskFile(for: key)
    guard let data = try? Data(contentsOf: url), data.count >= 128 else { return nil }
    putRam(key: key, data: data)
    return data
  }

  private static func putRam(key: String, data: Data) {
    stateLock.lock()
    defer { stateLock.unlock() }
    if ramCache[key] != nil { return }
    while ramBytes + data.count > maxRamBytes, !ramOrder.isEmpty {
      let oldKey = ramOrder.removeFirst()
      if let removed = ramCache.removeValue(forKey: oldKey) {
        ramBytes -= removed.count
      }
    }
    ramCache[key] = data
    ramOrder.append(key)
    ramBytes += data.count
  }

  private static func persistCache(key: String, data: Data) {
    putRam(key: key, data: data)
    let url = diskFile(for: key)
    try? data.write(to: url, options: .atomic)
  }

  // MARK: - Front-end WASM w JavaScriptCore (natywny JIT, 0 zewnętrznych bibliotek)

  private static func loadWasmFrontend(path: String) throws {
    let wasmBytes = try Data(contentsOf: URL(fileURLWithPath: path))
    let b64 = wasmBytes.base64EncodedString()
    let ctx = JSContext()!
    let bootstrap = """
    (function(b64) {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const end = b64.length - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
      const bytes = new Uint8Array(Math.floor(end * 6 / 8));
      let bits = 0, acc = 0, offset = 0;
      for (let i = 0; i < end; i++) {
        acc = (acc << 6) | alphabet.indexOf(b64[i]);
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          bytes[offset++] = acc >> bits;
        }
      }
      const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
      const ex = inst.exports;
      function utf8Encode(str) {
        const out = [];
        for (let i = 0; i < str.length; i++) {
          let c = str.charCodeAt(i);
          if (c < 0x80) out.push(c);
          else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
          else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
            const c2 = str.charCodeAt(++i);
            const cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
        return new Uint8Array(out);
      }
      function utf8Decode(arr) {
        let s = '';
        for (let i = 0; i < arr.length; ) {
          const b = arr[i++];
          if (b < 0x80) s += String.fromCharCode(b);
          else if ((b & 0xe0) === 0xc0) s += String.fromCharCode(((b & 0x1f) << 6) | (arr[i++] & 0x3f));
          else if ((b & 0xf0) === 0xe0) s += String.fromCharCode(((b & 0x0f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f));
          else {
            const cp = (((b & 0x07) << 18) | ((arr[i++] & 0x3f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f)) - 0x10000;
            s += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
          }
        }
        return s;
      }
      globalThis.__wilgaCall = function(fnName, text) {
        const bytes = utf8Encode(text);
        const ptr = ex.alloc(bytes.length);
        new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
        const outPtr = ex[fnName](ptr, bytes.length);
        const view = new Uint8Array(ex.memory.buffer, outPtr);
        let end = 0;
        while (view[end] !== 0) end++;
        const json = utf8Decode(view.subarray(0, end));
        ex.free_string(outPtr);
        ex.dealloc(ptr, bytes.length);
        return json;
      };
    })
    """
    ctx.evaluateScript(bootstrap)?.call(withArguments: [b64])
    if let ex = ctx.exception {
      throw NSError(domain: "WilgaTts", code: 2, userInfo: [NSLocalizedDescriptionKey: ex.toString() ?? "WASM init failed"])
    }
    frontendLock.lock()
    jsContext = ctx
    frontendLock.unlock()
  }

  private static func callWasm(_ fnName: String, _ text: String) -> [String: Any]? {
    frontendLock.lock()
    defer { frontendLock.unlock() }
    guard let ctx = jsContext,
          let fn = ctx.objectForKeyedSubscript("__wilgaCall"),
          let raw = fn.call(withArguments: [fnName, text])?.toString(),
          let data = raw.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return obj
  }

  private static func normalizeAndPhonemize(_ text: String) -> [Phonemes] {
    let normObj = callWasm("normalize", text)
    let normalized = (normObj?["text"] as? String ?? text).trimmingCharacters(in: .whitespacesAndNewlines)
    if normalized.isEmpty { return [] }
    let sentences = splitSentences(normalized)
    var out: [Phonemes] = []
    for s in sentences {
      appendPiece(s, into: &out)
    }
    return out
  }

  private static func appendPiece(_ piece: String, into out: inout [Phonemes]) {
    guard let obj = callWasm("phonemize", piece), obj["error"] == nil,
          let rawIds = obj["ids"] as? [NSNumber],
          let rawStress = obj["stress"] as? [NSNumber]
    else { return }
    if rawIds.count <= maxTokens {
      out.append(Phonemes(ids: rawIds.map { $0.int64Value }, stress: rawStress.map { $0.int64Value }))
      return
    }
    let words = piece.split(separator: " ").map(String.init)
    guard words.count >= 2 else { return }
    let mid = words.count / 2
    appendPiece(words[..<mid].joined(separator: " "), into: &out)
    appendPiece(words[mid...].joined(separator: " "), into: &out)
  }

  private static func splitSentences(_ text: String) -> [String] {
    let collapsed = text.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if collapsed.isEmpty { return [] }
    let finished = ".!?…".contains(collapsed.last ?? ".") ? collapsed : "\(collapsed)."
    let parts = finished.components(separatedBy: ". ")
    return parts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  }

  // MARK: - Inferencja ONNX Runtime (CoreML ANE / Accelerate CPU)

  #if canImport(onnxruntime)
  private static func api() -> UnsafePointer<OrtApi> {
    OrtGetApiBase().pointee.GetApi(UInt32(ORT_API_VERSION))!
  }

  private static func createSession(env: OpaquePointer, modelPath: String, useCoreML: Bool) -> OpaquePointer? {
    let ort = api()
    var opts: OpaquePointer?
    guard ort.pointee.CreateSessionOptions(&opts) == nil, let sessionOpts = opts else { return nil }
    defer { ort.pointee.ReleaseSessionOptions(sessionOpts) }

    _ = ort.pointee.SetSessionGraphOptimizationLevel(sessionOpts, ORT_ENABLE_ALL)
    _ = ort.pointee.SetIntraOpNumThreads(sessionOpts, Int32(max(2, min(4, ProcessInfo.processInfo.activeProcessorCount / 2))))
    _ = ort.pointee.SetInterOpNumThreads(sessionOpts, 1)

    if useCoreML {
      // Flaga 0x004 = COREML_FLAG_ENABLE_ON_SUBGRAPH (deleguje warstwy Conv/MatMul na Apple Neural Engine).
      if let status = OrtSessionOptionsAppendExecutionProvider_CoreML(sessionOpts, 0x004) {
        ort.pointee.ReleaseStatus(status)
        return nil
      }
    }

    var sess: OpaquePointer?
    let status = modelPath.withCString { cPath in
      ort.pointee.CreateSession(env, cPath, sessionOpts, &sess)
    }
    if status != nil {
      ort.pointee.ReleaseStatus(status)
      return nil
    }
    return sess
  }

  private static func sessionHasInput(_ session: OpaquePointer, _ name: String) -> Bool {
    let ort = api()
    var count = 0
    if let status = ort.pointee.SessionGetInputCount(session, &count) {
      ort.pointee.ReleaseStatus(status)
      return false
    }
    var allocator: UnsafeMutablePointer<OrtAllocator>?
    if let status = ort.pointee.GetAllocatorWithDefaultOptions(&allocator) {
      ort.pointee.ReleaseStatus(status)
      return false
    }
    guard let alloc = allocator else { return false }
    for index in 0..<count {
      var rawName: UnsafeMutablePointer<CChar>?
      if let status = ort.pointee.SessionGetInputName(session, index, alloc, &rawName) {
        ort.pointee.ReleaseStatus(status)
        continue
      }
      guard let raw = rawName else { continue }
      let matches = String(cString: raw) == name
      if let status = ort.pointee.AllocatorFree(alloc, UnsafeMutableRawPointer(raw)) {
        ort.pointee.ReleaseStatus(status)
      }
      if matches { return true }
    }
    return false
  }

  private static func runUtterance(session: OpaquePointer, ph: Phonemes, speed: Float) -> [Float] {
    let ort = api()
    var memInfo: OpaquePointer?
    guard ort.pointee.CreateCpuMemoryInfo(OrtArenaAllocator, OrtMemTypeDefault, &memInfo) == nil, let mi = memInfo else {
      return []
    }
    defer { ort.pointee.ReleaseMemoryInfo(mi) }

    func ownedBytes<T>(_ values: [T]) -> NSData {
      values.withUnsafeBytes { NSData(bytes: $0.baseAddress, length: $0.count) }
    }
    let intType = ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64
    let floatType = ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT
    let row = [Int64(1), Int64(ph.ids.count)]
    var input: [(name: String, data: NSData, shape: [Int64], type: ONNXTensorElementDataType)] = [
      ("tokens", ownedBytes(ph.ids), row, intType),
      ("stress", ownedBytes(ph.stress), row, intType),
      ("voice", ownedBytes([voiceMartaId]), [1], intType),
      ("speed", ownedBytes([speed]), [1], floatType),
      ("pitch_shift", ownedBytes([Float(0)]), [1], floatType),
      ("pitch_range", ownedBytes([Float(1)]), [1], floatType),
    ]
    if sessionHasInput(session, "express") {
      input.append(("express", ownedBytes([Float(0), Float(0)]), [1, 2], floatType))
    }
    var inVals: [OpaquePointer?] = []
    defer { inVals.forEach { ort.pointee.ReleaseValue($0) } }
    for item in input {
      var tensor: OpaquePointer?
      let status = item.shape.withUnsafeBufferPointer {
        ort.pointee.CreateTensorWithDataAsOrtValue(
          mi, UnsafeMutableRawPointer(mutating: item.data.bytes), item.data.length,
          $0.baseAddress, $0.count, item.type, &tensor
        )
      }
      if let status {
        ort.pointee.ReleaseStatus(status)
        return []
      }
      inVals.append(tensor)
    }

    let inNames = input.map { $0.name }
    let outNames = ["audio"]
    var outVals: [OpaquePointer?] = [nil]

    let cInNames = inNames.map { strdup($0) }
    let cOutNames = outNames.map { strdup($0) }
    defer {
      cInNames.forEach { free($0) }
      cOutNames.forEach { free($0) }
    }
    let inPointers = cInNames.map { $0.map { UnsafePointer($0) } }
    let outPointers = cOutNames.map { $0.map { UnsafePointer($0) } }
    let runStatus = withExtendedLifetime(input) {
      ort.pointee.Run(session, nil, inPointers, &inVals, inNames.count, outPointers, 1, &outVals)
    }
    if runStatus != nil {
      ort.pointee.ReleaseStatus(runStatus)
      return []
    }
    guard let audioOut = outVals[0] else { return [] }
    defer { ort.pointee.ReleaseValue(audioOut) }

    var typeInfo: OpaquePointer?
    guard ort.pointee.GetTensorTypeAndShape(audioOut, &typeInfo) == nil, let ti = typeInfo else { return [] }
    defer { ort.pointee.ReleaseTensorTypeAndShapeInfo(ti) }

    var elemCount: Int = 0
    _ = ort.pointee.GetTensorShapeElementCount(ti, &elemCount)
    guard elemCount > 0 else { return [] }

    var rawPtr: UnsafeMutableRawPointer?
    guard ort.pointee.GetTensorMutableData(audioOut, &rawPtr) == nil, let ptr = rawPtr else { return [] }
    let floatPtr = ptr.assumingMemoryBound(to: Float.self)
    return Array(UnsafeBufferPointer(start: floatPtr, count: elemCount))
  }
  #endif

  private static func floatsToPcm16(_ chunks: [[Float]]) -> Data {
    var total = 0
    var peak: Float = 0.0001
    for c in chunks {
      total += c.count
      for v in c {
        let a = abs(v)
        if a > peak { peak = a }
      }
    }
    let scale: Float = peak > 0.99 ? 0.99 / peak : 1.0
    var data = Data(count: total * 2)
    data.withUnsafeMutableBytes { raw in
      let dst = raw.bindMemory(to: Int16.self)
      var idx = 0
      for c in chunks {
        for v in c {
          let clamped = max(-1.0, min(1.0, v * scale))
          dst[idx] = Int16((clamped * 32767.0).rounded()).littleEndian
          idx += 1
        }
      }
    }
    return data
  }

  private static func synthesizeSync(key: String, text: String, speed: Float) -> SynthClip {
    if let cached = readCache(key: key) {
      let audioMs = Double(cached.count / 2) * 1000.0 / sampleRate
      return SynthClip(pcm16: cached, synthMs: 0, audioMs: audioMs, cached: true)
    }

    #if canImport(onnxruntime)
    let t0 = CFAbsoluteTimeGetCurrent()
    guard let session = ortSession else {
      return SynthClip(pcm16: Data(), synthMs: 0, audioMs: 0, cached: false)
    }
    let pieces = normalizeAndPhonemize(text)
    var waves: [[Float]] = []
    for ph in pieces {
      let w = runUtterance(session: session, ph: ph, speed: speed)
      if !w.isEmpty { waves.append(w) }
    }
    let pcm = floatsToPcm16(waves)
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    if !pcm.isEmpty {
      persistCache(key: key, data: pcm)
      stateLock.lock()
      synthCount += 1
      synthTotalMs += elapsedMs
      stateLock.unlock()
    }
    let audioMs = Double(pcm.count / 2) * 1000.0 / sampleRate
    return SynthClip(pcm16: pcm, synthMs: elapsedMs, audioMs: audioMs, cached: false)
    #else
    return SynthClip(pcm16: Data(), synthMs: 0, audioMs: 0, cached: false)
    #endif
  }

  private static func playPcm16(_ pcm: Data, generation: Int, interrupt: Bool) {
    audioLock.lock()
    defer { audioLock.unlock() }
    guard !pcm.isEmpty, generation == speechGeneration else { return }

    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(
      .playback,
      mode: .voicePrompt,
      options: [.duckOthers, .interruptSpokenAudioAndMixWithOthers, .allowBluetoothA2DP, .allowBluetooth]
    )
    try? session.setActive(true)

    let engine = audioEngine ?? AVAudioEngine()
    let player = playerNode ?? AVAudioPlayerNode()
    if audioEngine == nil {
      engine.attach(player)
      let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!
      engine.connect(player, to: engine.mainMixerNode, format: fmt)
      audioEngine = engine
      playerNode = player
    }
    if !engine.isRunning {
      try? engine.start()
    }
    if interrupt {
      player.stop()
    }

    let padFrames: UInt32 = (!interrupt && player.isPlaying) ? UInt32(sampleRate * 0.16) : 0
    let sampleCount = UInt32(pcm.count / 2)
    let frameCount = padFrames + sampleCount
    guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false),
          let buffer = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: frameCount),
          let dst = buffer.floatChannelData?[0]
    else { return }
    buffer.frameLength = frameCount
    if padFrames > 0 {
      for i in 0..<Int(padFrames) { dst[i] = 0 }
    }
    pcm.withUnsafeBytes { raw in
      let src = raw.bindMemory(to: Int16.self)
      let offset = Int(padFrames)
      for i in 0..<Int(sampleCount) {
        dst[offset + i] = Float(Int16(littleEndian: src[i])) / 32768.0
      }
    }
    playbackSequence += 1
    let sequence = playbackSequence
    player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { _ in
      DispatchQueue.main.async {
        audioLock.lock()
        defer { audioLock.unlock() }
        guard playbackSequence == sequence else { return }
        player.stop()
        engine.pause()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      }
    }
    player.play()
  }

  // MARK: - HybridWilgaTtsSpec

  static func getStatus() throws -> WilgaStatus {
    stateLock.lock()
    defer { stateLock.unlock() }
    let avg = synthCount > 0 ? synthTotalMs / Double(synthCount) : 0
    #if canImport(onnxruntime)
    let isReady = ortSession != nil && jsContext != nil
    #else
    let isReady = false
    #endif
    return WilgaStatus(
      ready: isReady,
      provider: activeProvider,
      cachedItems: Double(ramCache.count),
      avgSynthMs: avg
    )
  }

  static func sha256(path: String) throws -> any Promise<String> {
    .parallel {
      let handle = try FileHandle(forReadingFrom: URL(fileURLWithPath: cleanPath(path)))
      defer { try? handle.close() }
      var hash = SHA256()
      while let chunk = try handle.read(upToCount: 256 * 1024), !chunk.isEmpty {
        hash.update(data: chunk)
      }
      return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
  }

  static func initialize(modelPath: String, frontendWasmPath: String) throws -> any Promise<WilgaInitResult> {
    .parallel {
      let t0 = CFAbsoluteTimeGetCurrent()
      let mPath = cleanPath(modelPath)
      let wPath = cleanPath(frontendWasmPath)

      guard FileManager.default.fileExists(atPath: mPath),
            FileManager.default.fileExists(atPath: wPath)
      else {
        return WilgaInitResult(ready: false, provider: "missing", warmupMs: 0, error: "Brak lokalnych plików modelu Wilga.")
      }

      do {
        try loadWasmFrontend(path: wPath)
      } catch {
        return WilgaInitResult(ready: false, provider: "error", warmupMs: 0, error: error.localizedDescription)
      }

      #if canImport(onnxruntime)
      let ort = api()
      if ortEnv == nil {
        var env: OpaquePointer?
        _ = "WilgaTts".withCString { cName in
          ort.pointee.CreateEnv(ORT_LOGGING_LEVEL_WARNING, cName, &env)
        }
        ortEnv = env
      }
      guard let env = ortEnv else {
        return WilgaInitResult(ready: false, provider: "error", warmupMs: 0, error: "Nie udało się utworzyć środowiska ONNX Runtime.")
      }

      let prefKey = "kilometr.wilga.ios.provider.v1"
      let saved = UserDefaults.standard.string(forKey: prefKey)
      guard let warmupPh = normalizeAndPhonemize("Teraz w prawo.").first else {
        return WilgaInitResult(ready: false, provider: "error", warmupMs: 0, error: "Wilga nie zwróciła fonemów.")
      }

      var chosenProvider = "cpu-accelerate"
      var chosenSession: OpaquePointer?

      if let saved {
        chosenProvider = saved
        chosenSession = createSession(env: env, modelPath: mPath, useCoreML: saved == "coreml-ane")
        if chosenSession == nil {
          chosenProvider = "cpu-accelerate"
          chosenSession = createSession(env: env, modelPath: mPath, useCoreML: false)
        }
      } else {
        // Mikro-benchmark CoreML (Apple Neural Engine + GPU) kontra CPU Accelerate.
        var bestMs = Double.greatestFiniteMagnitude
        for (label, useCoreML) in [("coreml-ane", true), ("cpu-accelerate", false)] {
          guard let sess = createSession(env: env, modelPath: mPath, useCoreML: useCoreML) else { continue }
          let s0 = CFAbsoluteTimeGetCurrent()
          let ok = !runUtterance(session: sess, ph: warmupPh, speed: 1.0).isEmpty
          let dt = ok ? (CFAbsoluteTimeGetCurrent() - s0) * 1000.0 : Double.greatestFiniteMagnitude
          if dt < bestMs {
            if let prev = chosenSession { ort.pointee.ReleaseSession(prev) }
            chosenSession = sess
            chosenProvider = label
            bestMs = dt
          } else {
            ort.pointee.ReleaseSession(sess)
          }
        }
        UserDefaults.standard.set(chosenProvider, forKey: prefKey)
      }

      guard let finalSession = chosenSession else {
        return WilgaInitResult(ready: false, provider: "error", warmupMs: 0, error: "Nie udało się załadować modelu Wilga ONNX.")
      }

      stateLock.lock()
      if let old = ortSession { ort.pointee.ReleaseSession(old) }
      ortSession = finalSession
      activeProvider = chosenProvider
      loadedModelPath = mPath
      loadedWasmPath = wPath
      stateLock.unlock()

      return WilgaInitResult(
        ready: true,
        provider: chosenProvider,
        warmupMs: (CFAbsoluteTimeGetCurrent() - t0) * 1000.0,
        error: nil
      )
      #else
      activeProvider = "unavailable"
      return WilgaInitResult(
        ready: false,
        provider: "unavailable",
        warmupMs: (CFAbsoluteTimeGetCurrent() - t0) * 1000.0,
        error: "Brak onnxruntime.xcframework w tym buildzie iOS."
      )
      #endif
    }
  }

  static func prewarm(key: String, text: String, speed: Double) throws -> any Promise<WilgaSynthResult> {
    .parallel {
      let clip = synthQueue.sync { synthesizeSync(key: key, text: text, speed: Float(max(0.75, min(1.35, speed)))) }
      return WilgaSynthResult(cached: clip.cached, synthMs: clip.synthMs, audioMs: clip.audioMs, provider: activeProvider)
    }
  }

  static func speak(key: String, text: String, speed: Double, interrupt: Bool) throws -> any Promise<WilgaSynthResult> {
    audioLock.lock()
    if interrupt { speechGeneration += 1 }
    let generation = speechGeneration
    audioLock.unlock()
    return .parallel {
      let clip = synthQueue.sync { synthesizeSync(key: key, text: text, speed: Float(max(0.75, min(1.35, speed)))) }
      playPcm16(clip.pcm16, generation: generation, interrupt: interrupt)
      return WilgaSynthResult(cached: clip.cached, synthMs: clip.synthMs, audioMs: clip.audioMs, provider: activeProvider)
    }
  }

  static func isCached(key: String) throws -> Bool {
    stateLock.lock()
    let inRam = ramCache[key] != nil
    stateLock.unlock()
    return inRam || FileManager.default.fileExists(atPath: diskFile(for: key).path)
  }

  static func stop() throws {
    audioLock.lock()
    defer { audioLock.unlock() }
    playbackSequence += 1
    playerNode?.stop()
    audioEngine?.pause()
    speechGeneration += 1
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  static func clearCache() throws {
    stateLock.lock()
    ramCache.removeAll()
    ramOrder.removeAll()
    ramBytes = 0
    stateLock.unlock()
    let dir = cacheDirectory()
    if let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
      for f in files { try? FileManager.default.removeItem(at: f) }
    }
  }
}
