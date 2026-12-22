internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private final class TransitCanvas: UIView {
  private static let sceneW: CGFloat = 390
  private static let sceneH: CGFloat = 290
  private static let hub = CGPoint(x: 195, y: 146)

  var route = UIColor(red: 0.36, green: 0.86, blue: 0.75, alpha: 1)
  var branch = UIColor(red: 0.65, green: 0.80, blue: 0.91, alpha: 1)
  var surface = UIColor(red: 0.07, green: 0.08, blue: 0.08, alpha: 1)

  private let drawing = CALayer()
  private let leftFade = CAGradientLayer()
  private let rightFade = CAGradientLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    drawing.bounds = CGRect(x: 0, y: 0, width: Self.sceneW, height: Self.sceneH)
    layer.addSublayer(drawing)
    leftFade.startPoint = CGPoint(x: 0, y: 0.5)
    leftFade.endPoint = CGPoint(x: 1, y: 0.5)
    rightFade.startPoint = CGPoint(x: 0, y: 0.5)
    rightFade.endPoint = CGPoint(x: 1, y: 0.5)
    layer.addSublayer(leftFade)
    layer.addSublayer(rightFade)
  }

  required init?(coder: NSCoder) { nil }

  override func layoutSubviews() {
    super.layoutSubviews()
    let scale = min(bounds.width / Self.sceneW, bounds.height / (Self.sceneH * 0.88))
    drawing.position = CGPoint(x: bounds.midX, y: bounds.midY)
    drawing.setAffineTransform(CGAffineTransform(scaleX: scale, y: scale))
    let fadeW = bounds.width * 0.12
    leftFade.frame = CGRect(x: 0, y: 0, width: fadeW, height: bounds.height)
    rightFade.frame = CGRect(x: bounds.width - fadeW, y: 0, width: fadeW, height: bounds.height)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    redraw()
  }

  private func blend(_ a: UIColor, _ b: UIColor, _ ratio: CGFloat) -> UIColor {
    var r1: CGFloat = 0, g1: CGFloat = 0, b1: CGFloat = 0, a1: CGFloat = 1
    var r2: CGFloat = 0, g2: CGFloat = 0, b2: CGFloat = 0, a2: CGFloat = 1
    a.getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
    b.getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
    return UIColor(
      red: r1 * (1 - ratio) + r2 * ratio,
      green: g1 * (1 - ratio) + g2 * ratio,
      blue: b1 * (1 - ratio) + b2 * ratio,
      alpha: 1
    )
  }

  func redraw() {
    drawing.sublayers = nil
    leftFade.colors = [surface.withAlphaComponent(0.96).cgColor, surface.withAlphaComponent(0).cgColor]
    rightFade.colors = [surface.withAlphaComponent(0).cgColor, surface.withAlphaComponent(0.96).cgColor]
    guard window != nil else { return }

    let now = CACurrentMediaTime()
    let motion = !UIAccessibility.isReduceMotionEnabled
    let feederColor = blend(route, branch, 0.5)
    let southColor = blend(branch, route, 0.3)

    func animate(_ layer: CALayer, _ key: String, _ start: Double, _ duration: Double, from: Double = 0, to: Double = 1) {
      guard motion else { return }
      let anim = CABasicAnimation(keyPath: key)
      anim.fromValue = from
      anim.toValue = to
      anim.beginTime = now + start
      anim.duration = duration
      anim.fillMode = .backwards
      anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
      layer.add(anim, forKey: key)
    }

    // Miękka poświata tła i okręgi orientacyjne wokół centralnego węzła.
    let aura = CAGradientLayer()
    aura.type = .radial
    aura.bounds = CGRect(x: 0, y: 0, width: 340, height: 340)
    aura.position = Self.hub
    aura.startPoint = CGPoint(x: 0.5, y: 0.5)
    aura.endPoint = CGPoint(x: 1, y: 1)
    aura.colors = [route.withAlphaComponent(0.15).cgColor, route.withAlphaComponent(0).cgColor]
    drawing.addSublayer(aura)
    animate(aura, "opacity", 0, 0.54)

    for (radius, color, alpha) in [(CGFloat(54), route, CGFloat(0.10)), (CGFloat(108), branch, CGFloat(0.07))] {
      let ring = CAShapeLayer()
      ring.path = UIBezierPath(ovalIn: CGRect(x: Self.hub.x - radius, y: Self.hub.y - radius,
                                              width: radius * 2, height: radius * 2)).cgPath
      ring.fillColor = nil
      ring.strokeColor = color.withAlphaComponent(alpha).cgColor
      ring.lineWidth = 0.9
      drawing.addSublayer(ring)
      animate(ring, "opacity", 0.05, 0.55)
    }

    let mainPath = UIBezierPath()
    mainPath.move(to: CGPoint(x: -40, y: 232))
    mainPath.addLine(to: CGPoint(x: 68, y: 232))
    mainPath.addCurve(to: Self.hub, controlPoint1: CGPoint(x: 126, y: 232), controlPoint2: CGPoint(x: 142, y: 180))
    mainPath.addCurve(to: CGPoint(x: 322, y: 60), controlPoint1: CGPoint(x: 248, y: 112), controlPoint2: CGPoint(x: 264, y: 60))
    mainPath.addLine(to: CGPoint(x: 430, y: 60))

    let crossPath = UIBezierPath()
    crossPath.move(to: CGPoint(x: -40, y: 70))
    crossPath.addLine(to: CGPoint(x: 78, y: 70))
    crossPath.addCurve(to: Self.hub, controlPoint1: CGPoint(x: 132, y: 70), controlPoint2: CGPoint(x: 146, y: 114))
    crossPath.addCurve(to: CGPoint(x: 312, y: 222), controlPoint1: CGPoint(x: 244, y: 178), controlPoint2: CGPoint(x: 258, y: 222))
    crossPath.addLine(to: CGPoint(x: 430, y: 222))

    let northPath = UIBezierPath()
    northPath.move(to: CGPoint(x: -40, y: 144))
    northPath.addCurve(to: CGPoint(x: 195, y: 44), controlPoint1: CGPoint(x: 38, y: 144), controlPoint2: CGPoint(x: 94, y: 44))
    northPath.addCurve(to: CGPoint(x: 322, y: 60), controlPoint1: CGPoint(x: 246, y: 44), controlPoint2: CGPoint(x: 286, y: 60))
    northPath.addCurve(to: CGPoint(x: 430, y: 114), controlPoint1: CGPoint(x: 362, y: 60), controlPoint2: CGPoint(x: 392, y: 114))

    let southPath = UIBezierPath()
    southPath.move(to: CGPoint(x: -40, y: 186))
    southPath.addCurve(to: CGPoint(x: 68, y: 232), controlPoint1: CGPoint(x: 4, y: 186), controlPoint2: CGPoint(x: 30, y: 232))
    southPath.addCurve(to: CGPoint(x: 195, y: 250), controlPoint1: CGPoint(x: 114, y: 232), controlPoint2: CGPoint(x: 142, y: 250))
    southPath.addCurve(to: CGPoint(x: 312, y: 222), controlPoint1: CGPoint(x: 248, y: 250), controlPoint2: CGPoint(x: 276, y: 222))
    southPath.addCurve(to: CGPoint(x: 430, y: 168), controlPoint1: CGPoint(x: 356, y: 222), controlPoint2: CGPoint(x: 390, y: 168))

    func corridor(_ path: UIBezierPath, _ color: UIColor, _ width: CGFloat, _ delay: Double, _ duration: Double, primary: Bool) {
      let passes: [(CGFloat, CGFloat)] = primary
        ? [(width * 3.8, 0.08), (width * 2.0, 0.17), (width, 1.0)]
        : [(width * 2.2, 0.10), (width, 0.45)]
      for (lw, alpha) in passes {
        let line = CAShapeLayer()
        line.path = path.cgPath
        line.fillColor = nil
        line.strokeColor = color.withAlphaComponent(alpha).cgColor
        line.lineWidth = lw
        line.lineCap = .round
        drawing.addSublayer(line)
        animate(line, "strokeEnd", delay, duration)
      }
    }

    corridor(southPath, southColor, 2.3, 0.13, 0.90, primary: false)
    corridor(northPath, feederColor, 2.5, 0.08, 0.88, primary: false)
    corridor(crossPath, branch, 4.0, 0.14, 0.98, primary: true)
    corridor(mainPath, route, 5.2, 0.07, 0.96, primary: true)

    func stop(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ color: UIColor, _ delay: Double) {
      let node = CALayer()
      node.bounds = CGRect(x: 0, y: 0, width: radius * 2, height: radius * 2)
      node.cornerRadius = radius
      node.position = CGPoint(x: x, y: y)
      node.backgroundColor = surface.cgColor
      node.borderColor = color.cgColor
      node.borderWidth = radius * 0.42
      drawing.addSublayer(node)
      animate(node, "transform.scale", delay, 0.30)
    }

    stop(68, 232, 6.8, route, 0.25)
    stop(322, 60, 6.8, route, 0.74)
    stop(78, 70, 5.8, branch, 0.32)
    stop(312, 222, 6.4, branch, 0.80)
    stop(195, 44, 5.0, feederColor, 0.46)
    stop(195, 250, 4.8, southColor, 0.54)

    // Powtarzająca się fala przesiadkowa w węźle centralnym.
    if motion {
      for (idx, color, size) in [(0, route, CGFloat(240)), (1, branch, CGFloat(190))] {
        let ripple = CAShapeLayer()
        ripple.bounds = CGRect(x: 0, y: 0, width: size, height: size)
        ripple.position = Self.hub
        ripple.path = UIBezierPath(ovalIn: ripple.bounds).cgPath
        ripple.fillColor = nil
        ripple.strokeColor = color.cgColor
        ripple.lineWidth = idx == 0 ? 2.2 : 1.5
        ripple.opacity = 0
        drawing.addSublayer(ripple)

        let group = CAAnimationGroup()
        group.duration = 5.6
        group.beginTime = now + 2.64 + Double(idx) * 0.22
        group.repeatCount = .infinity

        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 0.14
        grow.toValue = 1.0
        grow.duration = 1.85
        grow.timingFunction = CAMediaTimingFunction(controlPoints: 0.16, 1.0, 0.3, 1.0)

        let fade = CAKeyframeAnimation(keyPath: "opacity")
        fade.values = [0.0, 0.48, 0.0]
        fade.keyTimes = [0.0, 0.12, 1.0]
        fade.duration = 1.85

        group.animations = [grow, fade]
        ripple.add(group, forKey: "transferRipple")
      }
    }

    stop(Self.hub.x, Self.hub.y, 15.5, route, 0.48)

    func vehicle(_ path: UIBezierPath, _ color: UIColor, _ delay: Double, _ cycle: Double, _ scale: CGFloat) {
      let car = CALayer()
      let w: CGFloat = 34 * scale
      let h: CGFloat = 14 * scale
      car.bounds = CGRect(x: 0, y: 0, width: w, height: h)
      car.cornerRadius = h / 2
      car.borderWidth = 1.8 * scale
      car.borderColor = surface.cgColor
      car.backgroundColor = color.cgColor

      for (offset, widthRatio) in [(CGFloat(0.14), CGFloat(0.18)), (0.37, 0.18), (0.60, 0.12)] {
        let glass = CALayer()
        glass.frame = CGRect(x: w * offset, y: h * 0.38, width: w * widthRatio, height: h * 0.24)
        glass.cornerRadius = h * 0.12
        glass.backgroundColor = surface.withAlphaComponent(0.58).cgColor
        car.addSublayer(glass)
      }

      let nose = CALayer()
      let d = 3.5 * scale
      nose.frame = CGRect(x: w * 0.78, y: (h - d) / 2, width: d, height: d)
      nose.cornerRadius = d / 2
      nose.backgroundColor = UIColor.white.withAlphaComponent(0.95).cgColor
      car.addSublayer(nose)

      car.position = Self.hub
      drawing.addSublayer(car)
      guard motion else { return }

      let move = CAKeyframeAnimation(keyPath: "position")
      move.path = path.cgPath
      move.rotationMode = .rotateAuto
      move.keyTimes = [0.0, 0.34, 0.43, 0.82, 1.0]
      move.timingFunctions = [
        CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0),
        CAMediaTimingFunction(name: .linear),
        CAMediaTimingFunction(name: .easeInEaseOut),
        CAMediaTimingFunction(name: .linear),
      ]
      move.beginTime = now + delay
      move.duration = cycle
      move.repeatCount = .infinity
      move.fillMode = .backwards
      car.add(move, forKey: "journey")
    }

    vehicle(northPath, feederColor, 0.76, 7.4, 0.72)
    vehicle(crossPath, branch, 0.85, 5.8, 0.90)
    vehicle(mainPath, route, 0.52, 5.8, 1.00)
  }
}

final class HybridTransitScene: HybridTransitSceneSpec {
  typealias AllowedChildrenType = any View
  private let scene = TransitCanvas(frame: .zero)
  var view: UIView { scene }
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  private func color(_ hex: String) -> UIColor {
    let value = Int(hex.dropFirst(), radix: 16) ?? 0
    return UIColor(red: CGFloat(value >> 16) / 255, green: CGFloat(value >> 8 & 255) / 255,
                   blue: CGFloat(value & 255) / 255, alpha: 1)
  }

  var routeColor = "" { didSet { scene.route = color(routeColor); scene.redraw() } }
  var branchColor = "" { didSet { scene.branch = color(branchColor); scene.redraw() } }
  var surfaceColor = "" { didSet { scene.surface = color(surfaceColor); scene.redraw() } }
}
