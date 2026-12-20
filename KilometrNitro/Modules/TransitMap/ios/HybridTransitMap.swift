internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import WebKit

private final class MapBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
  var onMessage: (any Callback<String, Void>)?
  var baseURL: URL?

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let data = message.body as? String else { return }
    onMessage?(data)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    guard let url = action.request.url else { decisionHandler(.cancel); return }
    let matchesBase = url.host == baseURL?.host && url.scheme == baseURL?.scheme && url.port == baseURL?.port
    let initial = action.navigationType == .other && (url.absoluteString == "about:blank" || matchesBase)
    decisionHandler(initial ? .allow : .cancel)
  }
}

final class HybridTransitMap: HybridTransitMapSpec {
  typealias AllowedChildrenType = Never
  private static let server = KilometrTileServer()

  let view: WKWebView
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []
  private let bridge = MapBridge()

  var onMessage: (any Callback<String, Void>)? {
    get { bridge.onMessage }
    set { bridge.onMessage = newValue }
  }

  override init() throws {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let content = configuration.userContentController
    content.add(bridge, name: "kilometrMap")
    let source = "window.ReactNativeWebView={postMessage:function(text){window.webkit.messageHandlers.kilometrMap.postMessage(text)}};"
    content.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    view = WKWebView(frame: .zero, configuration: configuration)
    view.navigationDelegate = bridge
    view.isOpaque = false
    view.backgroundColor = .clear
    view.scrollView.backgroundColor = .clear
    view.scrollView.isScrollEnabled = false
    try super.init()
  }

  func load(html: String, localOrigin: String?) throws {
    let url = localOrigin.flatMap(URL.init(string:)) ?? URL(string: "https://kilometr.app/")
    bridge.baseURL = url
    view.loadHTMLString(html, baseURL: url)
  }

  func preload(html: String, width: Double, height: Double, localOrigin: String?) throws {
    view.frame.size = CGSize(width: width, height: height)
    try load(html: html, localOrigin: localOrigin)
  }

  func discardPreload() throws {
    onMessage = nil
    view.stopLoading()
  }

  func evaluate(source: String) throws {
    view.evaluateJavaScript(source)
  }

  static func startTileServer() throws -> any Promise<String?> {
    let promise: any Promise<String?> = .pending()
    server.start { promise.resolve(result: $0) }
    return promise
  }

  static func stopTileServer() throws -> any Promise<Void> {
    let promise: any Promise<Void> = .pending()
    server.stop { promise.resolve() }
    return promise
  }
}
