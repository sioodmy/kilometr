internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private final class AccessibleControl: UIControl {
  var press: (any Callback<(), Void>)?
  var haptic: String?
  var preview: (any Callback<String, Void>)? {
    didSet { if preview != nil || oldValue != nil { hold.isEnabled = preview != nil } }
  }
  private var initialY: CGFloat = 0
  private var armed = false
  private lazy var hold: UILongPressGestureRecognizer = {
    let recognizer = UILongPressGestureRecognizer(target: self, action: #selector(handleHold(_:)))
    recognizer.minimumPressDuration = 0.4
    addGestureRecognizer(recognizer)
    return recognizer
  }()

  private func pressedScale() -> CGFloat {
    let maxDim = max(bounds.width, bounds.height)
    if maxDim <= 64 { return 0.925 }
    if maxDim <= 160 { return 0.955 }
    return 0.978
  }

  @objc private func handleHold(_ recognizer: UILongPressGestureRecognizer) {
    let y = recognizer.location(in: window).y
    switch recognizer.state {
    case .began:
      initialY = y
      armed = false
      NativeHaptics.trigger("medium")
      NativeHaptics.prepare("threshold")
      preview?("show")
    case .changed:
      let next = initialY - y >= (armed ? 58 : 72)
      if next != armed {
        armed = next
        NativeHaptics.trigger(armed ? "threshold" : "thresholdReset")
        preview?(armed ? "arm" : "show")
      }
    case .ended:
      if armed { NativeHaptics.trigger("confirm") }
      preview?(armed ? "open" : "close")
    case .cancelled, .failed:
      preview?("close")
    default: break
    }
  }

  override var isHighlighted: Bool {
    didSet {
      guard oldValue != isHighlighted else { return }
      if isHighlighted { NativeHaptics.prepare(haptic) }
      guard !UIAccessibility.isReduceMotionEnabled else { return }
      let scale: CGFloat = isHighlighted ? pressedScale() : 1
      UIView.animate(
        withDuration: isHighlighted ? 0.06 : 0.21,
        delay: 0,
        usingSpringWithDamping: isHighlighted ? 1 : 0.66,
        initialSpringVelocity: isHighlighted ? 0 : 0.4,
        options: [.beginFromCurrentState, .allowUserInteraction]
      ) {
        self.transform = CGAffineTransform(scaleX: scale, y: scale)
      }
    }
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    super.hitTest(point, with: event).map { _ in self }
  }

  override func accessibilityActivate() -> Bool {
    guard isEnabled, let press else { return false }
    if let haptic { NativeHaptics.trigger(haptic) }
    press()
    return true
  }

  @objc func activate() {
    guard isEnabled else { return }
    if let haptic { NativeHaptics.trigger(haptic) }
    press?()
  }
}

final class HybridActionControl: HybridActionControlSpec {
  typealias AllowedChildrenType = any View

  private let control = AccessibleControl()
  var view: UIView { control }
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var label: String {
    get { control.accessibilityLabel ?? "" }
    set { control.accessibilityLabel = newValue }
  }

  var selected = false {
    didSet { updateTraits() }
  }

  var enabled = true {
    didSet {
      control.isEnabled = enabled
      updateTraits()
    }
  }

  var haptic: String? {
    get { control.haptic }
    set { control.haptic = newValue }
  }

  var onPress: (any Callback<(), Void>)? {
    get { control.press }
    set { control.press = newValue }
  }

  var onPreview: (any Callback<String, Void>)? {
    get { control.preview }
    set { control.preview = newValue }
  }

  override init() throws {
    try super.init()
    control.isAccessibilityElement = true
    updateTraits()
    control.addTarget(control, action: #selector(AccessibleControl.activate), for: .touchUpInside)
  }

  private func updateTraits() {
    var traits: UIAccessibilityTraits = .button
    if selected { traits.insert(.selected) }
    if !enabled { traits.insert(.notEnabled) }
    control.accessibilityTraits = traits
  }
}
