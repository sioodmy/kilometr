internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private final class LogoCanvas: UIView {
  var ink = UIColor.black {
    didSet { if !oldValue.isEqual(ink) { rebuild(animated: false) } }
  }
  var badge = UIColor.clear {
    didSet { if !oldValue.isEqual(badge) { rebuild(animated: false) } }
  }
  private let drawing = CALayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    drawing.bounds = CGRect(x: 0, y: 0, width: 1024, height: 1024)
    layer.addSublayer(drawing)
  }

  required init?(coder: NSCoder) { nil }

  override func layoutSubviews() {
    super.layoutSubviews()
    let scale = min(bounds.width, bounds.height) * 0.84 / 1024
    drawing.position = CGPoint(x: bounds.midX, y: bounds.midY)
    drawing.setAffineTransform(CGAffineTransform(scaleX: scale, y: scale))
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    rebuild(animated: true)
  }

  private func rebuild(animated: Bool) {
    drawing.sublayers = nil
    guard window != nil else { return }
    func add(_ path: UIBezierPath, _ start: Double, _ duration: Double, fill: UIColor? = nil, width: CGFloat = 80) {
      let shape = CAShapeLayer()
      shape.path = path.cgPath
      shape.fillColor = fill?.cgColor
      shape.strokeColor = width > 0 ? ink.cgColor : nil
      shape.lineWidth = width
      shape.lineCap = .round
      shape.lineJoin = .round
      drawing.addSublayer(shape)
      guard animated, !UIAccessibility.isReduceMotionEnabled else { return }
      let animation = CABasicAnimation(keyPath: fill == nil ? "strokeEnd" : "opacity")
      animation.fromValue = 0
      animation.toValue = 1
      animation.duration = duration
      animation.beginTime = CACurrentMediaTime() + start
      animation.fillMode = .backwards
      animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      shape.add(animation, forKey: "reveal")
    }
    let track = UIBezierPath()
    track.move(to: CGPoint(x: 352, y: 180))
    track.addLine(to: CGPoint(x: 352, y: 794))
    add(track, 0.1, 0.38)
    let up = UIBezierPath()
    up.move(to: CGPoint(x: 352, y: 512))
    up.addCurve(to: CGPoint(x: 600, y: 220), controlPoint1: CGPoint(x: 390, y: 380), controlPoint2: CGPoint(x: 480, y: 300))
    add(up, 0.24, 0.34)
    let down = UIBezierPath()
    down.move(to: CGPoint(x: 352, y: 512))
    down.addCurve(to: CGPoint(x: 672, y: 754), controlPoint1: CGPoint(x: 400, y: 664), controlPoint2: CGPoint(x: 510, y: 754))
    add(down, 0.36, 0.34)
    let arrow = UIBezierPath()
    arrow.move(to: CGPoint(x: -18, y: -68))
    arrow.addLine(to: CGPoint(x: 96, y: 0))
    arrow.addLine(to: CGPoint(x: -18, y: 68))
    arrow.addLine(to: CGPoint(x: 8, y: 0))
    arrow.close()
    arrow.apply(CGAffineTransform(translationX: 605, y: 215).rotated(by: -35 * .pi / 180))
    add(arrow, 0.48, 0.22, fill: ink, width: 40)
    add(UIBezierPath(ovalIn: CGRect(x: 250, y: 410, width: 204, height: 204)), 0.22, 0.2, fill: ink, width: 0)
    add(UIBezierPath(ovalIn: CGRect(x: 302, y: 462, width: 100, height: 100)), 0.22, 0.2, fill: badge, width: 0)
    add(UIBezierPath(ovalIn: CGRect(x: 640, y: 722, width: 64, height: 64)), 0.58, 0.2, fill: ink, width: 0)
  }
}

final class HybridRouteLogo: HybridRouteLogoSpec {
  typealias AllowedChildrenType = any View
  private let logo = LogoCanvas(frame: .zero)
  var view: UIView { logo }
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  private func color(_ hex: String) -> UIColor {
    let value = Int(hex.dropFirst(), radix: 16) ?? 0
    return UIColor(red: CGFloat(value >> 16) / 255, green: CGFloat(value >> 8 & 255) / 255,
                   blue: CGFloat(value & 255) / 255, alpha: 1)
  }

  var ink = "" { didSet { logo.ink = color(ink) } }
  var badge = "" { didSet { logo.badge = color(badge) } }
}
