internal import NitroModules
internal import NitroUIRenderer
internal import UIKit

private final class TransitCanvas: UIView {
  var route = UIColor.black
  var branch = UIColor.gray
  var surface = UIColor.white
  private let drawing = CALayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    drawing.bounds = CGRect(x: 0, y: 0, width: 360, height: 260)
    layer.addSublayer(drawing)
  }

  required init?(coder: NSCoder) { nil }

  override func layoutSubviews() {
    super.layoutSubviews()
    let scale = min(bounds.width / 360, bounds.height / 260)
    drawing.position = CGPoint(x: bounds.midX, y: bounds.midY)
    drawing.setAffineTransform(CGAffineTransform(scaleX: scale, y: scale))
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    redraw()
  }

  func redraw() {
    drawing.sublayers = nil
    guard window != nil else { return }
    let now = CACurrentMediaTime()
    let motion = !UIAccessibility.isReduceMotionEnabled
    func animate(_ layer: CALayer, _ key: String, _ start: Double, _ duration: Double, from: Double = 0, to: Double = 1) {
      guard motion else { return }
      let animation = CABasicAnimation(keyPath: key)
      animation.fromValue = from
      animation.toValue = to
      animation.beginTime = now + start
      animation.duration = duration
      animation.fillMode = .backwards
      animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      layer.add(animation, forKey: key)
    }
    let hub = CGPoint(x: 180, y: 130)
    func track(_ x: CGFloat, _ y: CGFloat, _ bend: CGFloat, _ approach: CGFloat, _ color: UIColor, _ width: CGFloat,
               _ delay: Double, _ duration: Double) -> UIBezierPath {
      let path = UIBezierPath()
      path.move(to: CGPoint(x: -32, y: y))
      path.addLine(to: CGPoint(x: x, y: y))
      path.addCurve(to: hub, controlPoint1: CGPoint(x: x + bend, y: y),
                    controlPoint2: CGPoint(x: 180 - approach, y: 130))
      path.addCurve(to: CGPoint(x: 360 - x, y: 260 - y),
                    controlPoint1: CGPoint(x: 180 + approach, y: 130),
                    controlPoint2: CGPoint(x: 360 - x - bend, y: 260 - y))
      let journey = UIBezierPath(cgPath: path.cgPath)
      path.addLine(to: CGPoint(x: 392, y: 260 - y))
      for halo in [true, false] {
        let line = CAShapeLayer()
        line.path = path.cgPath
        line.fillColor = nil
        line.strokeColor = color.withAlphaComponent(halo ? 0.12 : 1).cgColor
        line.lineWidth = halo ? width * 4 : width
        line.lineCap = .round
        drawing.addSublayer(line)
        animate(line, "strokeEnd", delay, duration)
      }
      return journey
    }
    let cross = track(64, 60, 60, 60, branch, 4, 0.12, 0.94)
    let main = track(40, 218, 66, 70, route, 6, 0, 0.9)
    func stop(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ color: UIColor, _ delay: Double) {
      let node = CALayer()
      node.bounds = CGRect(x: 0, y: 0, width: radius * 2, height: radius * 2)
      node.cornerRadius = radius
      node.position = CGPoint(x: x, y: y)
      node.backgroundColor = surface.cgColor
      node.borderColor = color.cgColor
      node.borderWidth = radius * 0.38
      drawing.addSublayer(node)
      animate(node, "transform.scale", delay, 0.26)
    }
    stop(40, 218, 8, route, 0.21)
    stop(320, 42, 8, route, 0.65)
    stop(64, 60, 7, branch, 0.4)
    stop(296, 200, 7, branch, 0.78)
    let pulse = CALayer()
    pulse.bounds = CGRect(x: 0, y: 0, width: 96, height: 96)
    pulse.cornerRadius = 48
    pulse.position = hub
    pulse.backgroundColor = route.cgColor
    pulse.opacity = 0
    drawing.addSublayer(pulse)
    animate(pulse, "transform.scale", 1.51, 0.85)
    animate(pulse, "opacity", 1.51, 0.85, from: 0.24, to: 0)
    stop(180, 130, 15, route, 0.44)

    func vehicle(_ path: UIBezierPath, _ color: UIColor, _ delay: Double, _ duration: Double, _ arrival: NSNumber) {
      let car = CALayer()
      car.bounds = CGRect(x: 0, y: 0, width: 42, height: 22)
      car.cornerRadius = 11
      car.borderWidth = 2
      car.borderColor = surface.cgColor
      car.backgroundColor = color.cgColor
      for x: CGFloat in [9, 23] {
        let window = CALayer()
        window.frame = CGRect(x: x, y: 8, width: 10, height: 6)
        window.cornerRadius = 3
        window.backgroundColor = surface.cgColor
        car.addSublayer(window)
      }
      car.position = path.currentPoint
      drawing.addSublayer(car)
      guard motion else { return }
      let move = CAKeyframeAnimation(keyPath: "position")
      move.path = path.cgPath
      move.rotationMode = .rotateAuto
      move.keyTimes = [0, 0.15, arrival, 1]
      move.timingFunctions = [
        CAMediaTimingFunction(name: .easeIn),
        CAMediaTimingFunction(name: .easeOut),
        CAMediaTimingFunction(name: .easeInEaseOut),
      ]
      move.beginTime = now + delay
      move.duration = duration
      move.fillMode = .backwards
      car.add(move, forKey: "journey")
    }
    vehicle(cross, branch, 0.53, 2.41, 0.407)
    vehicle(main, route, 0.85, 2.75, 0.545)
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
