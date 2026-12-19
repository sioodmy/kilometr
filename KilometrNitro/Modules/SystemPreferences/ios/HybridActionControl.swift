internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private final class AccessibleControl: UIControl {
  var press: (any Callback<(), Void>)?

  override var isHighlighted: Bool {
    didSet {
      guard oldValue != isHighlighted, !UIAccessibility.isReduceMotionEnabled else { return }
      let scale: CGFloat = isHighlighted ? 0.975 : 1
      UIView.animate(
        withDuration: isHighlighted ? 0.095 : 0.18,
        delay: 0,
        usingSpringWithDamping: isHighlighted ? 1 : 0.7,
        initialSpringVelocity: 0,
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
    press()
    return true
  }

  @objc func activate() {
    if isEnabled { press?() }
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

  var onPress: (any Callback<(), Void>)? {
    get { control.press }
    set { control.press = newValue }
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
