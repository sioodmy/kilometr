package com.margelo.nitro.app.systempreferences

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PathMeasure
import android.view.animation.LinearInterpolator
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.PI
import kotlin.math.atan2

private class TransitCanvas(context: Context) : NitroViewGroup(context) {
  var route = Color.BLACK
  var branch = Color.GRAY
  var surface = Color.WHITE
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
  private val main = PathMeasure(Path().apply {
    moveTo(-32f, 218f)
    lineTo(40f, 218f)
    cubicTo(106f, 218f, 110f, 130f, 180f, 130f)
    cubicTo(250f, 130f, 254f, 42f, 320f, 42f)
    lineTo(392f, 42f)
  }, false)
  private val cross = PathMeasure(Path().apply {
    moveTo(-32f, 60f)
    lineTo(64f, 60f)
    cubicTo(124f, 60f, 120f, 130f, 180f, 130f)
    cubicTo(240f, 130f, 236f, 200f, 296f, 200f)
    lineTo(392f, 200f)
  }, false)
  private val segment = Path()
  private val point = FloatArray(2)
  private val tangent = FloatArray(2)
  private var time = 3600f
  private val animator = ValueAnimator.ofFloat(0f, 3600f).apply {
    duration = 3600
    interpolator = LinearInterpolator()
    addUpdateListener { time = it.animatedValue as Float; invalidate() }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (ValueAnimator.areAnimatorsEnabled()) animator.start() else time = 3600f
  }

  override fun onDetachedFromWindow() {
    animator.cancel()
    super.onDetachedFromWindow()
  }

  private fun progress(start: Int, duration: Int): Float {
    val t = ((time - start) / duration).coerceIn(0f, 1f)
    return t * t * (3 - 2 * t)
  }

  private fun line(canvas: Canvas, path: PathMeasure, color: Int, width: Float, fraction: Float) {
    segment.rewind()
    path.getSegment(0f, path.length * fraction, segment, true)
    paint.color = color
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = width * 4
    paint.alpha = 30
    canvas.drawPath(segment, paint)
    paint.strokeWidth = width
    paint.alpha = 255
    canvas.drawPath(segment, paint)
  }

  private fun stop(canvas: Canvas, x: Float, y: Float, color: Int, radius: Float) {
    paint.style = Paint.Style.FILL
    paint.color = color
    canvas.drawCircle(x, y, radius, paint)
    paint.color = surface
    canvas.drawCircle(x, y, radius * 0.62f, paint)
  }

  private fun vehicle(canvas: Canvas, path: PathMeasure, color: Int, position: Float) {
    path.getPosTan(path.length * position, point, tangent)
    canvas.save()
    canvas.translate(point[0], point[1])
    canvas.rotate(atan2(tangent[1], tangent[0]) * (180f / PI.toFloat()))
    paint.style = Paint.Style.FILL
    paint.color = surface
    canvas.drawRoundRect(-21f, -11f, 21f, 11f, 11f, 11f, paint)
    paint.color = color
    canvas.drawRoundRect(-19f, -9f, 19f, 9f, 9f, 9f, paint)
    paint.color = surface
    canvas.drawRoundRect(-12f, -3f, -2f, 3f, 3f, 3f, paint)
    canvas.drawRoundRect(2f, -3f, 12f, 3f, 3f, 3f, paint)
    canvas.restore()
  }

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    val scale = minOf(width / 360f, height / 260f)
    canvas.save()
    canvas.translate(width / 2f, height / 2f)
    canvas.scale(scale, scale)
    canvas.translate(-180f, -130f)
    val a = progress(0, 900)
    val b = progress(120, 940)
    line(canvas, cross, branch, 4f, b)
    line(canvas, main, route, 6f, a)
    stop(canvas, 40f, 218f, route, 8f * progress(210, 240))
    stop(canvas, 320f, 42f, route, 8f * progress(650, 240))
    stop(canvas, 64f, 60f, branch, 7f * progress(400, 240))
    stop(canvas, 296f, 200f, branch, 7f * progress(780, 240))
    val pulse = progress(1510, 850)
    paint.color = route
    paint.alpha = (60 * (1 - pulse)).toInt()
    canvas.drawCircle(180f, 130f, 48f * pulse, paint)
    stop(canvas, 180f, 130f, route, 15f * progress(440, 300))
    // Chwila postoju na wspólnym przystanku rozdziela przyjazd od odjazdu.
    vehicle(canvas, cross, branch, 0.5f * progress(530, 980) + (0.5f - 96f / cross.length) * progress(1640, 1300))
    vehicle(canvas, main, route, 0.5f * progress(850, 1500) + (0.5f - 72f / main.length) * progress(2470, 1130))
    canvas.restore()
  }
}

class HybridTransitScene private constructor(
  private val scene: TransitCanvas,
  override val nativeState: ViewState,
) : HybridTransitSceneSpec(), NativeView, ViewOperations by nativeState {
  init { nativeState.bind(this) }

  override var routeColor: String = ""
    set(value) { field = value; scene.route = Color.parseColor(value); scene.invalidate() }
  override var branchColor: String = ""
    set(value) { field = value; scene.branch = Color.parseColor(value); scene.invalidate() }
  override var surfaceColor: String = ""
    set(value) { field = value; scene.surface = Color.parseColor(value); scene.invalidate() }

  companion object : HybridTransitSceneSpec.Companion {
    override fun constructor(): HybridTransitScene {
      val scene = TransitCanvas(AndroidHost.context)
      return HybridTransitScene(scene, ViewState(scene))
    }
  }
}
