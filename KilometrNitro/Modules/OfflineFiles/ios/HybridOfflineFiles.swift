internal import Foundation
internal import NitroModules
internal import zlib

final class HybridOfflineFiles: HybridOfflineFilesSpec {
  private static let files = FileManager.default

  static var documentDirectory: String {
    files.urls(for: .documentDirectory, in: .userDomainMask)[0].absoluteString
  }

  static var cacheDirectory: String {
    files.urls(for: .cachesDirectory, in: .userDomainMask)[0].absoluteString
  }

  private static func url(_ path: String) throws -> URL {
    if path.hasPrefix("/") { return URL(fileURLWithPath: path) }
    guard let url = URL(string: path), url.isFileURL else {
      throw CocoaError(.fileReadUnsupportedScheme)
    }
    return url
  }

  static func info(path: String) throws -> any Promise<FileInfo> {
    .parallel {
      do {
        let attrs = try files.attributesOfItem(atPath: url(path).path)
        return FileInfo(
          exists: true,
          isDirectory: attrs[.type] as? FileAttributeType == .typeDirectory,
          size: (attrs[.size] as? NSNumber)?.doubleValue ?? 0,
          modificationTime: (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        )
      } catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {
        return FileInfo(exists: false, isDirectory: false, size: 0, modificationTime: 0)
      }
    }
  }

  static func list(path: String) throws -> any Promise<[String]> {
    .parallel { try files.contentsOfDirectory(atPath: url(path).path) }
  }

  static func mkdir(path: String, intermediates: Bool) throws -> any Promise<Void> {
    .parallel {
      try files.createDirectory(at: url(path), withIntermediateDirectories: intermediates)
    }
  }

  private static func readBytes(path: String, offset: Double?, length: Double?) throws -> ArrayBuffer {
    let handle = try FileHandle(forReadingFrom: url(path))
    defer { try? handle.close() }
    if let offset {
      guard let byteOffset = UInt64(exactly: offset) else { throw CocoaError(.fileReadCorruptFile) }
      try handle.seek(toOffset: byteOffset)
    }
    if let length {
      guard let count = Int(exactly: length), count >= 0 else { throw CocoaError(.fileReadCorruptFile) }
      return try ArrayBuffer.copy(data: handle.read(upToCount: count) ?? Data())
    }
    return try ArrayBuffer.copy(data: handle.readToEnd() ?? Data())
  }

  static func read(path: String, offset: Double?, length: Double?) throws -> any Promise<ArrayBuffer> {
    .parallel { try readBytes(path: path, offset: offset, length: length) }
  }

  static func readSync(path: String, offset: Double, length: Double) throws -> ArrayBuffer {
    try readBytes(path: path, offset: offset, length: length)
  }

  static func write(path: String, bytes: ArrayBuffer, append: Bool) throws -> any Promise<Void> {
    let data = bytes.toData(copyIfNeeded: true)
    return .parallel {
      let destination = try url(path)
      if append {
        let file = try FileHandle(forWritingTo: destination)
        defer { try? file.close() }
        try file.seekToEnd()
        try file.write(contentsOf: data)
      } else {
        try data.write(to: destination, options: .atomic)
      }
    }
  }

  static func remove(path: String, idempotent: Bool) throws -> any Promise<Void> {
    .parallel {
      do {
        try files.removeItem(at: url(path))
      } catch let error as CocoaError where idempotent && error.code == .fileNoSuchFile {
        return
      }
    }
  }

  static func move(from: String, to: String) throws -> any Promise<Void> {
    .parallel { try replace(try url(from), at: url(to)) }
  }

  private static func replace(_ source: URL, at destination: URL) throws {
    if files.fileExists(atPath: destination.path) {
      _ = try files.replaceItemAt(destination, withItemAt: source)
    } else {
      try files.moveItem(at: source, to: destination)
    }
  }

  static func copy(from: String, to: String) throws -> any Promise<Void> {
    .parallel { try files.copyItem(at: url(from), to: url(to)) }
  }

  static func gunzip(from: String, to: String) throws -> any Promise<Bool> {
    .parallel {
      let source = try url(from)
      let destination = try url(to)
      let temporary = destination.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
      guard let input = gzopen(source.path, "rb") else { return false }
      defer {
        gzclose(input)
        try? files.removeItem(at: temporary)
      }
      guard files.createFile(atPath: temporary.path, contents: nil) else { return false }
      let output = try FileHandle(forWritingTo: temporary)
      defer { try? output.close() }
      var buffer = [UInt8](repeating: 0, count: 65_536)
      while true {
        let count = buffer.withUnsafeMutableBytes { raw in
          gzread(input, raw.baseAddress, UInt32(raw.count))
        }
        guard count >= 0 else { return false }
        if count == 0 { break }
        try output.write(contentsOf: Data(buffer.prefix(Int(count))))
      }
      var error: Int32 = 0
      _ = gzerror(input, &error)
      guard error == Z_OK || error == Z_STREAM_END else { return false }
      try output.synchronize()
      try replace(temporary, at: destination)
      return true
    }
  }
}
