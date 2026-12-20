internal import Foundation
internal import NitroModules
internal import UIKit
internal import UniformTypeIdentifiers

public enum JourneyUrlInbox {
  fileprivate static var pending: [String] = []
  fileprivate static var listeners: [UUID: any Callback<String, Void>] = [:]

  public static func receive(_ value: String) {
    guard value.utf8.count <= 50_000 else { return }
    if listeners.isEmpty {
      if pending.count >= 8 { pending.removeFirst() }
      pending.append(value)
    } else {
      for listener in Array(listeners.values) { listener(value) }
    }
  }
}

private final class DocumentPicker: NSObject, UIDocumentPickerDelegate {
  let result: any Promise<PickedDocument?>

  init(result: any Promise<PickedDocument?>) {
    self.result = result
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    defer { HybridJourneyLinks.documentPicker = nil }
    guard let url = urls.first else {
      result.resolve(result: nil)
      return
    }
    do {
      let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
      guard size <= 64 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
      result.resolve(result: PickedDocument(uri: url.absoluteString, name: url.lastPathComponent, size: Double(size)))
    } catch {
      result.reject(error: error)
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    HybridJourneyLinks.documentPicker = nil
    result.resolve(result: nil)
  }
}

final class HybridJourneyLinks: HybridJourneyLinksSpec {
  fileprivate static var documentPicker: DocumentPicker?

  static func observe(listener: any Callback<String, Void>) throws -> any Callback<(), Void> {
    let id = UUID()
    JourneyUrlInbox.listeners[id] = listener
    let pending = JourneyUrlInbox.pending
    JourneyUrlInbox.pending.removeAll()
    for url in pending { listener(url) }
    return .native { _ = JourneyUrlInbox.listeners.removeValue(forKey: id) }
  }

  static func share(text: String) throws -> any Promise<Void> {
    MainActor.assumeIsolated {
      shareItems([text])
    }
  }

  static func pickDocument(types: [String]) throws -> any Promise<PickedDocument?> {
    MainActor.assumeIsolated {
      guard documentPicker == nil, let presenter = presenter() else {
        return .rejected(with: CocoaError(.userCancelled))
      }
      let result: any Promise<PickedDocument?> = .pending()
      let observer = DocumentPicker(result: result)
      let contentTypes = types.compactMap { UTType(mimeType: $0) }
      let picker = UIDocumentPickerViewController(
        forOpeningContentTypes: contentTypes.isEmpty ? [.data] : contentTypes, asCopy: true
      )
      documentPicker = observer
      picker.delegate = observer
      presenter.present(picker, animated: true)
      return result
    }
  }

  static func shareDocument(uri: String, mimeType: String, message: String?) throws -> any Promise<Void> {
    MainActor.assumeIsolated {
      guard let url = URL(string: uri), url.isFileURL, FileManager.default.fileExists(atPath: url.path) else {
        return .rejected(with: CocoaError(.fileNoSuchFile))
      }
      var items: [Any] = [url]
      if let message { items.append(message) }
      return shareItems(items)
    }
  }

  static func copy(text: String) throws {
    MainActor.assumeIsolated { UIPasteboard.general.string = text }
  }

  @MainActor private static func presenter() -> UIViewController? {
    guard var current = UIApplication.shared.connectedScenes
      .compactMap({ $0 as? UIWindowScene })
      .first(where: { $0.activationState == .foregroundActive })?.keyWindow?.rootViewController else {
      return nil
    }
    while let presented = current.presentedViewController { current = presented }
    return current
  }

  @MainActor private static func shareItems(_ items: [Any]) -> any Promise<Void> {
    guard let presenter = presenter() else { return .rejected(with: CocoaError(.userCancelled)) }
    let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
    sheet.popoverPresentationController?.sourceView = presenter.view
    sheet.popoverPresentationController?.sourceRect = CGRect(
      x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1
    )
    presenter.present(sheet, animated: true)
    return .resolved()
  }
}
