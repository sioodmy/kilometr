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

private class RouteLogoView(context: Context) : NitroViewGroup(context) {
  var foreground = Color.BLACK
  var fill = Color.TRANSPARENT
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val track = PathMeasure(Path().apply { moveTo(352f, 180f); lineTo(352f, 794f) }, false)
  private val up = PathMeasure(Path().apply { moveTo(352f, 512f); cubicTo(390f, 380f, 480f, 300f, 600f, 220f) }, false)
  private val down = PathMeasure(Path().apply { moveTo(352f, 512f); cubicTo(400f, 664f, 510f, 754f, 672f, 754f) }, false)
  private val arrow = Path().apply {
    moveTo(-18f, -68f); lineTo(96f, 0f); lineTo(-18f, 68f); lineTo(8f, 0f); close()
  }
  private val segment = Path()
  private var time = 800f
  private val animator = ValueAnimator.ofFloat(0f, 800f).apply {
    duration = 800L
    interpolator = LinearInterpolator()
    addUpdateListener { time = it.animatedValue as Float; invalidate() }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (ValueAnimator.areAnimatorsEnabled()) animator.start() else time = 800f
  }

  override fun onDetachedFromWindow() {
    animator.cancel()
    super.onDetachedFromWindow()
  }

  private fun progress(start: Int, duration: Int): Float {
    val t = ((time - start) / duration).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
  }

  private fun drawTrack(canvas: Canvas, path: PathMeasure, fraction: Float) {
    segment.rewind()
    if (path.getSegment(0f, path.length * fraction, segment, true)) canvas.drawPath(segment, paint)
  }

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    val scale = minOf(width, height) * 0.84f / 1024f
    canvas.save()
    canvas.translate(width / 2f, height / 2f)
    canvas.scale(scale, scale)
    canvas.translate(-512f, -512f)
    paint.color = foreground
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = 80f
    drawTrack(canvas, track, progress(100, 380))
    drawTrack(canvas, up, progress(240, 340))
    drawTrack(canvas, down, progress(360, 340))
    canvas.save()
    canvas.translate(605f, 215f)
    canvas.rotate(-35f)
    paint.style = Paint.Style.FILL_AND_STROKE
    paint.strokeWidth = 40f
    paint.alpha = (255 * progress(480, 220)).toInt()
    canvas.drawPath(arrow, paint)
    canvas.restore()
    paint.style = Paint.Style.FILL
    paint.color = foreground
    val node = progress(220, 200)
    canvas.drawCircle(352f, 512f, 102f * node, paint)
    canvas.drawCircle(672f, 754f, 32f * progress(580, 200), paint)
    paint.color = fill
    canvas.drawCircle(352f, 512f, 50f * node, paint)
    canvas.restore()
  }
}

class HybridRouteLogo private constructor(
  private val logo: RouteLogoView,
  override val nativeState: ViewState,
) : HybridRouteLogoSpec(), NativeView, ViewOperations by nativeState {
  init { nativeState.bind(this) }

  override var ink: String = ""
    set(value) { field = value; logo.foreground = Color.parseColor(value); logo.invalidate() }
  override var badge: String = ""
    set(value) { field = value; logo.fill = Color.parseColor(value); logo.invalidate() }

  companion object : HybridRouteLogoSpec.Companion {
    override fun constructor(): HybridRouteLogo {
      val logo = RouteLogoView(AndroidHost.context)
      return HybridRouteLogo(logo, ViewState(logo))
    }
  }
}
