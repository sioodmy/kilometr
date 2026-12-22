package com.margelo.nitro.app.systempreferences

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PathMeasure
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.animation.LinearInterpolator
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

private class TransitCanvas(context: Context) : NitroViewGroup(context) {
  companion object {
    private const val SCENE_W = 390f
    private const val SCENE_H = 290f
    private const val HUB_X = 195f
    private const val HUB_Y = 146f
    private const val CYCLE_MS = 5800f
    private const val FEEDER_MS = 7400f
    private const val TELEMETRY_MS = 4600f
  }

  var route = Color.parseColor("#5CDBBE")
    set(value) {
      if (field != value) {
        field = value
        shadersDirty = true
        invalidate()
      }
    }
  var branch = Color.parseColor("#A5CCE8")
    set(value) {
      if (field != value) {
        field = value
        shadersDirty = true
        invalidate()
      }
    }
  var surface = Color.parseColor("#111414")
    set(value) {
      if (field != value) {
        field = value
        shadersDirty = true
        invalidate()
      }
    }

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
  }
  private val glowPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val vignettePaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val headlightPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val orbitRect = RectF(HUB_X - 24.5f, HUB_Y - 24.5f, HUB_X + 24.5f, HUB_Y + 24.5f)

  // Cztery korytarze sieci transportowej z ciągłymi stycznymi w węźle centralnym i przesiadkowych.
  private val mainTrack = PathMeasure(Path().apply {
    moveTo(-40f, 232f)
    lineTo(68f, 232f)
    cubicTo(126f, 232f, 142f, 180f, HUB_X, HUB_Y)
    cubicTo(248f, 112f, 264f, 60f, 322f, 60f)
    lineTo(430f, 60f)
  }, false)

  private val crossTrack = PathMeasure(Path().apply {
    moveTo(-40f, 70f)
    lineTo(78f, 70f)
    cubicTo(132f, 70f, 146f, 114f, HUB_X, HUB_Y)
    cubicTo(244f, 178f, 258f, 222f, 312f, 222f)
    lineTo(430f, 222f)
  }, false)

  private val northArc = PathMeasure(Path().apply {
    moveTo(-40f, 144f)
    cubicTo(38f, 144f, 94f, 44f, 195f, 44f)
    cubicTo(246f, 44f, 286f, 60f, 322f, 60f)
    cubicTo(362f, 60f, 392f, 114f, 430f, 114f)
  }, false)

  private val southArc = PathMeasure(Path().apply {
    moveTo(-40f, 186f)
    cubicTo(4f, 186f, 30f, 232f, 68f, 232f)
    cubicTo(114f, 232f, 142f, 250f, 195f, 250f)
    cubicTo(248f, 250f, 276f, 222f, 312f, 222f)
    cubicTo(356f, 222f, 390f, 168f, 430f, 168f)
  }, false)

  private val segment = Path()
  private val headlightPath = Path().apply {
    moveTo(13f, -2.2f)
    lineTo(39f, -9.2f)
    lineTo(39f, 9.2f)
    lineTo(13f, 2.2f)
    close()
  }
  private val point = FloatArray(2)
  private val tangent = FloatArray(2)

  private var shadersDirty = true
  private var lastW = 0
  private var lastH = 0
  private var hubAmbientShader: RadialGradient? = null
  private var leftAmbientShader: RadialGradient? = null
  private var rightAmbientShader: RadialGradient? = null
  private var leftVignetteShader: LinearGradient? = null
  private var rightVignetteShader: LinearGradient? = null
  private var topVignetteShader: LinearGradient? = null
  private var bottomVignetteShader: LinearGradient? = null
  private var headlightRouteShader: LinearGradient? = null
  private var headlightBranchShader: LinearGradient? = null

  private var startUptimeMs = 0L
  private var pausedElapsedMs = 0f
  private var elapsedMs = 2600f
  private var motionEnabled = true

  private var tapX = HUB_X
  private var tapY = HUB_Y
  private var tapElapsedMs = -10000f

  private val ticker = ValueAnimator.ofFloat(0f, 1f).apply {
    duration = 1000L
    repeatCount = ValueAnimator.INFINITE
    interpolator = LinearInterpolator()
    addUpdateListener {
      elapsedMs = (SystemClock.uptimeMillis() - startUptimeMs).toFloat()
      invalidate()
    }
  }

  private fun isDarkSurface(): Boolean {
    val lum = 0.299f * Color.red(surface) + 0.587f * Color.green(surface) + 0.114f * Color.blue(surface)
    return lum < 128f
  }

  private fun blendColor(a: Int, b: Int, ratio: Float): Int {
    val t = ratio.coerceIn(0f, 1f)
    val r = (Color.red(a) * (1f - t) + Color.red(b) * t).toInt()
    val g = (Color.green(a) * (1f - t) + Color.green(b) * t).toInt()
    val bl = (Color.blue(a) * (1f - t) + Color.blue(b) * t).toInt()
    return Color.rgb(r, g, bl)
  }

  private fun withAlpha(color: Int, alpha: Int): Int {
    return Color.argb(alpha.coerceIn(0, 255), Color.red(color), Color.green(color), Color.blue(color))
  }

  private fun rebuildShadersIfNeeded() {
    if (!shadersDirty && lastW == width && lastH == height) return
    lastW = width
    lastH = height
    shadersDirty = false

    val dark = isDarkSurface()
    val hubAlpha = if (dark) 44 else 28
    val sideAlpha = if (dark) 24 else 16

    hubAmbientShader = RadialGradient(
      HUB_X, HUB_Y, 182f,
      intArrayOf(withAlpha(route, hubAlpha), withAlpha(route, hubAlpha / 3), withAlpha(route, 0)),
      floatArrayOf(0f, 0.50f, 1f),
      Shader.TileMode.CLAMP,
    )
    leftAmbientShader = RadialGradient(
      92f, 84f, 132f,
      intArrayOf(withAlpha(branch, sideAlpha), withAlpha(branch, 0)),
      floatArrayOf(0f, 1f),
      Shader.TileMode.CLAMP,
    )
    rightAmbientShader = RadialGradient(
      298f, 208f, 132f,
      intArrayOf(withAlpha(branch, sideAlpha), withAlpha(branch, 0)),
      floatArrayOf(0f, 1f),
      Shader.TileMode.CLAMP,
    )

    val fadeX = max(1f, width * 0.12f)
    leftVignetteShader = LinearGradient(
      0f, 0f, fadeX, 0f,
      intArrayOf(withAlpha(surface, 250), withAlpha(surface, 135), withAlpha(surface, 0)),
      floatArrayOf(0f, 0.45f, 1f),
      Shader.TileMode.CLAMP,
    )
    rightVignetteShader = LinearGradient(
      width - fadeX, 0f, width.toFloat(), 0f,
      intArrayOf(withAlpha(surface, 0), withAlpha(surface, 135), withAlpha(surface, 250)),
      floatArrayOf(0f, 0.55f, 1f),
      Shader.TileMode.CLAMP,
    )
    val fadeY = max(1f, height * 0.11f)
    topVignetteShader = LinearGradient(
      0f, 0f, 0f, fadeY,
      intArrayOf(withAlpha(surface, 235), withAlpha(surface, 0)),
      floatArrayOf(0f, 1f),
      Shader.TileMode.CLAMP,
    )
    bottomVignetteShader = LinearGradient(
      0f, height - fadeY, 0f, height.toFloat(),
      intArrayOf(withAlpha(surface, 0), withAlpha(surface, 235)),
      floatArrayOf(0f, 1f),
      Shader.TileMode.CLAMP,
    )

    headlightRouteShader = LinearGradient(
      13f, 0f, 39f, 0f,
      withAlpha(route, if (dark) 88 else 48),
      withAlpha(route, 0),
      Shader.TileMode.CLAMP,
    )
    headlightBranchShader = LinearGradient(
      13f, 0f, 39f, 0f,
      withAlpha(branch, if (dark) 82 else 46),
      withAlpha(branch, 0),
      Shader.TileMode.CLAMP,
    )
  }

  private fun startMotion() {
    motionEnabled = ValueAnimator.areAnimatorsEnabled()
    if (!motionEnabled) {
      elapsedMs = 2600f
      invalidate()
      return
    }
    if (!ticker.isStarted) {
      startUptimeMs = SystemClock.uptimeMillis() - pausedElapsedMs.toLong()
      ticker.start()
    }
  }

  private fun stopMotion() {
    if (ticker.isStarted) {
      pausedElapsedMs = elapsedMs
      ticker.cancel()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (visibility == View.VISIBLE) startMotion()
  }

  override fun onDetachedFromWindow() {
    stopMotion()
    super.onDetachedFromWindow()
  }

  override fun onVisibilityChanged(changedView: View, visibility: Int) {
    super.onVisibilityChanged(changedView, visibility)
    if (visibility == View.VISIBLE && isAttachedToWindow) startMotion()
    else stopMotion()
  }

  private fun sceneScale(): Float {
    if (width <= 0 || height <= 0) return 1f
    return minOf(width / SCENE_W, height / (SCENE_H * 0.88f))
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN && motionEnabled) {
      val s = sceneScale().coerceAtLeast(0.01f)
      val sx = (event.x - width / 2f) / s + HUB_X
      val sy = (event.y - height / 2f) / s + HUB_Y
      // Bliskie tapnięcie przyciąga falę do centralnego węzła przesiadkowego.
      if (hypot(sx - HUB_X, sy - HUB_Y) < 62f) {
        tapX = HUB_X
        tapY = HUB_Y
      } else {
        tapX = sx.coerceIn(24f, SCENE_W - 24f)
        tapY = sy.coerceIn(24f, SCENE_H - 24f)
      }
      tapElapsedMs = elapsedMs
      dispatchHaptic(this, "selection")
      return true
    }
    return super.onTouchEvent(event)
  }

  private fun linearProgress(startMs: Float, durationMs: Float): Float {
    return ((elapsedMs - startMs) / durationMs).coerceIn(0f, 1f)
  }

  private fun easeOutCubic(t: Float): Float {
    val inv = 1f - t.coerceIn(0f, 1f)
    return 1f - inv * inv * inv
  }

  private fun easeInOutCubic(t: Float): Float {
    val x = t.coerceIn(0f, 1f)
    return if (x < 0.5f) 4f * x * x * x else 1f - (-2f * x + 2f) * (-2f * x + 2f) * (-2f * x + 2f) / 2f
  }

  private fun easeOutBack(t: Float, overshoot: Float = 1.85f): Float {
    val x = t.coerceIn(0f, 1f) - 1f
    return (1f + (overshoot + 1f) * x * x * x + overshoot * x * x).coerceAtLeast(0f)
  }

  private fun drawAtmosphere(canvas: Canvas, fade: Float) {
    if (fade <= 0.005f) return
    val breathe = 0.88f + 0.12f * sin(elapsedMs * 0.00115f)

    glowPaint.style = Paint.Style.FILL
    glowPaint.shader = leftAmbientShader
    glowPaint.alpha = (255f * fade).toInt()
    canvas.drawCircle(92f, 84f, 132f, glowPaint)

    glowPaint.shader = rightAmbientShader
    canvas.drawCircle(298f, 208f, 132f, glowPaint)

    glowPaint.shader = hubAmbientShader
    glowPaint.alpha = (255f * fade * breathe).toInt()
    canvas.drawCircle(HUB_X, HUB_Y, 182f, glowPaint)
    glowPaint.shader = null
  }

  private fun drawCartographicGrid(canvas: Canvas, fade: Float, transferGlow: Float) {
    if (fade <= 0.005f) return
    val dark = isDarkSurface()
    val dotColor = blendColor(branch, route, 0.45f)
    val maxDotAlpha = if (dark) 34f else 24f

    paint.style = Paint.Style.FILL
    val step = 26f
    var gx = 13f
    while (gx < SCENE_W) {
      var gy = 16f
      while (gy < SCENE_H) {
        val dist = hypot(gx - HUB_X, gy - HUB_Y)
        val radial = (1f - dist / 208f).coerceIn(0f, 1f)
        if (radial > 0.06f) {
          paint.color = withAlpha(dotColor, (maxDotAlpha * radial * radial * fade).toInt())
          canvas.drawCircle(gx, gy, 1.2f, paint)
        }
        gy += step
      }
      gx += step
    }

    // Dwa delikatne kręgi odległości wokół centralnego węzła przesiadkowego.
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = 0.9f
    val ringBase = if (dark) 24f else 20f
    paint.color = withAlpha(route, ((ringBase + transferGlow * 32f) * fade).toInt())
    canvas.drawCircle(HUB_X, HUB_Y, 54f, paint)
    paint.color = withAlpha(branch, ((ringBase * 0.72f + transferGlow * 18f) * fade).toInt())
    canvas.drawCircle(HUB_X, HUB_Y, 108f, paint)
  }

  private fun drawCorridor(
    canvas: Canvas,
    path: PathMeasure,
    color: Int,
    width: Float,
    fraction: Float,
    isPrimary: Boolean,
    baseAlpha: Float = 1f,
  ) {
    if (fraction <= 0.002f) return
    val length = path.length
    segment.rewind()
    path.getSegment(0f, length * fraction, segment, true)
    paint.style = Paint.Style.STROKE

    if (isPrimary) {
      val dark = isDarkSurface()
      paint.color = withAlpha(color, ((if (dark) 22f else 15f) * baseAlpha).toInt())
      paint.strokeWidth = width * 4.0f
      canvas.drawPath(segment, paint)

      paint.color = withAlpha(color, ((if (dark) 46f else 30f) * baseAlpha).toInt())
      paint.strokeWidth = width * 2.0f
      canvas.drawPath(segment, paint)

      paint.color = withAlpha(color, (255f * baseAlpha).toInt())
      paint.strokeWidth = width
      canvas.drawPath(segment, paint)

      val coreHighlight = blendColor(color, Color.WHITE, if (dark) 0.58f else 0.32f)
      paint.color = withAlpha(coreHighlight, ((if (dark) 100f else 70f) * baseAlpha).toInt())
      paint.strokeWidth = width * 0.30f
      canvas.drawPath(segment, paint)

      if (fraction in 0.02f..0.985f) {
        val tipFade = sin(fraction * PI.toFloat()).coerceIn(0f, 1f)
        path.getPosTan(length * fraction, point, tangent)
        paint.style = Paint.Style.FILL
        paint.color = withAlpha(color, (95f * tipFade).toInt())
        canvas.drawCircle(point[0], point[1], width * 2.5f, paint)
        paint.color = withAlpha(coreHighlight, (235f * tipFade).toInt())
        canvas.drawCircle(point[0], point[1], width * 0.9f, paint)
      }
    } else {
      paint.color = withAlpha(color, (30f * baseAlpha).toInt())
      paint.strokeWidth = width * 2.4f
      canvas.drawPath(segment, paint)

      paint.color = withAlpha(color, (118f * baseAlpha).toInt())
      paint.strokeWidth = width
      canvas.drawPath(segment, paint)
    }
  }

  private fun drawTelemetryPulse(canvas: Canvas, path: PathMeasure, color: Int, phase: Float, span: Float) {
    if (phase <= 0f || phase >= 1f) return
    val length = path.length
    val head = length * phase
    val tail = max(0f, head - length * span)
    val env = sin(phase * PI.toFloat()).coerceIn(0f, 1f)
    paint.style = Paint.Style.STROKE
    for (i in 0..3) {
      val fracStart = tail + (head - tail) * (i / 4f)
      segment.rewind()
      if (path.getSegment(fracStart, head, segment, true)) {
        paint.strokeWidth = 1.8f + i * 0.8f
        paint.color = withAlpha(color, ((22 + i * 24) * env).toInt())
        canvas.drawPath(segment, paint)
      }
    }
  }

  private fun drawStation(
    canvas: Canvas,
    x: Float,
    y: Float,
    color: Int,
    radius: Float,
    pop: Float,
    boost: Float,
    isJunction: Boolean,
  ) {
    if (pop <= 0.01f) return
    val r = radius * pop
    paint.style = Paint.Style.FILL

    if (boost > 0.01f || isJunction) {
      val haloAlpha = ((if (isJunction) 28f else 0f) + boost * 82f).coerceAtMost(120f)
      paint.color = withAlpha(color, haloAlpha.toInt())
      canvas.drawCircle(x, y, r * (1.78f + boost * 0.58f), paint)
    }

    paint.color = surface
    canvas.drawCircle(x, y, r + 2.2f, paint)

    paint.color = color
    canvas.drawCircle(x, y, r, paint)

    paint.color = surface
    canvas.drawCircle(x, y, r * 0.56f, paint)

    if (isJunction) {
      paint.color = withAlpha(color, (180 + (boost * 75f).toInt()).coerceAtMost(255))
      canvas.drawCircle(x, y, r * 0.26f, paint)
    }
  }

  private fun drawCentralHub(canvas: Canvas, pop: Float, dwellGlow: Float, ripplePhase: Float) {
    if (pop <= 0.01f) return

    // Podwójna harmoniczna fala przesiadkowa w momencie synchronizacji obu linii.
    if (ripplePhase in 0.001f..0.999f) {
      drawRippleRing(canvas, HUB_X, HUB_Y, route, ripplePhase, 152f, 2.5f, 132f)
      val second = ((ripplePhase - 0.15f) / 0.85f).coerceIn(0f, 1f)
      if (second > 0.001f) {
        drawRippleRing(canvas, HUB_X, HUB_Y, branch, second, 118f, 1.7f, 92f)
      }
    }

    // Dwa delikatne, powoli obracające się łuki orientacyjne wokół węzła centralnego.
    if (pop > 0.8f) {
      val spin = (elapsedMs * 0.022f) % 360f
      paint.style = Paint.Style.STROKE
      paint.strokeWidth = 1.3f
      paint.color = withAlpha(route, (48 + (dwellGlow * 70f).toInt()))
      canvas.drawArc(orbitRect, spin, 38f, false, paint)
      paint.color = withAlpha(branch, (40 + (dwellGlow * 55f).toInt()))
      canvas.drawArc(orbitRect, spin + 180f, 38f, false, paint)
    }

    val r = 15.5f * pop
    paint.style = Paint.Style.FILL
    paint.color = withAlpha(route, (38 + (dwellGlow * 74f).toInt()))
    canvas.drawCircle(HUB_X, HUB_Y, r * (1.72f + dwellGlow * 0.38f), paint)

    paint.color = surface
    canvas.drawCircle(HUB_X, HUB_Y, r + 3.2f, paint)

    paint.color = route
    canvas.drawCircle(HUB_X, HUB_Y, r, paint)

    paint.color = surface
    canvas.drawCircle(HUB_X, HUB_Y, r * 0.64f, paint)

    val coreScale = 0.28f + 0.14f * dwellGlow + 0.035f * sin(elapsedMs * 0.004f)
    paint.color = blendColor(route, Color.WHITE, 0.40f * dwellGlow)
    canvas.drawCircle(HUB_X, HUB_Y, r * coreScale, paint)
  }

  private fun drawRippleRing(
    canvas: Canvas,
    x: Float,
    y: Float,
    color: Int,
    phase: Float,
    maxRadius: Float,
    strokeWidth: Float,
    maxAlpha: Float,
  ) {
    val eased = easeOutCubic(phase)
    val fade = (1f - phase) * (1f - phase)
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = strokeWidth * (1f - 0.45f * eased)
    paint.color = withAlpha(color, (maxAlpha * fade).toInt())
    canvas.drawCircle(x, y, 16f + (maxRadius - 16f) * eased, paint)
  }

  private fun drawVehicle(
    canvas: Canvas,
    path: PathMeasure,
    color: Int,
    position: Float,
    scale: Float,
    speedFactor: Float,
    isRoute: Boolean,
  ) {
    if (position < -0.04f || position > 1.04f) return
    val clamped = position.coerceIn(0f, 1f)
    val length = path.length
    val dist = length * clamped
    val edgeFade = (min(position + 0.04f, 1.04f - position) / 0.08f).coerceIn(0f, 1f)
    if (edgeFade <= 0.01f) return

    // Jedwabista, zakrzywiona smuga świetlna podążająca dokładnie po torze za pojazdem.
    val trailLength = (36f + 62f * speedFactor) * scale
    if (trailLength > 4f && dist > 2f) {
      paint.style = Paint.Style.STROKE
      val steps = 6
      for (i in 0 until steps) {
        val ratio = i.toFloat() / steps
        val segStart = max(0f, dist - trailLength * (1f - ratio))
        segment.rewind()
        if (path.getSegment(segStart, dist, segment, true)) {
          paint.strokeWidth = (2.0f + ratio * 4.0f) * scale
          paint.color = withAlpha(color, ((14f + ratio * 38f) * edgeFade).toInt())
          canvas.drawPath(segment, paint)
        }
      }
    }

    path.getPosTan(dist, point, tangent)
    val angle = atan2(tangent[1], tangent[0]) * (180f / PI.toFloat())
    val dark = isDarkSurface()
    val highlight = blendColor(color, Color.WHITE, if (dark) 0.78f else 0.55f)

    canvas.save()
    canvas.translate(point[0], point[1])
    canvas.rotate(angle)
    canvas.scale(scale, scale)

    // Subtelny stożek światła przed czołem pojazdu.
    if (speedFactor > 0.06f) {
      headlightPaint.shader = if (isRoute) headlightRouteShader else headlightBranchShader
      headlightPaint.alpha = (255f * edgeFade * (0.35f + 0.65f * speedFactor)).toInt()
      canvas.drawPath(headlightPath, headlightPaint)
      headlightPaint.shader = null
    }

    paint.style = Paint.Style.FILL
    paint.color = withAlpha(color, (52f * edgeFade).toInt())
    canvas.drawRoundRect(-19f, -8.8f, 19f, 8.8f, 8.8f, 8.8f, paint)

    // Kontrastowa otoczka w kolorze tła wycina pojazd ponad skrzyżowaniem torów.
    paint.color = withAlpha(surface, (255f * edgeFade).toInt())
    canvas.drawRoundRect(-17.2f, -7.0f, 17.2f, 7.0f, 7.0f, 7.0f, paint)

    // Smukła, aerodynamiczna sylwetka nowoczesnego tramwaju / pociągu.
    paint.color = withAlpha(color, (255f * edgeFade).toInt())
    canvas.drawRoundRect(-15.4f, -5.2f, 15.4f, 5.2f, 5.2f, 5.2f, paint)

    // Trzy delikatne sekcje przeszklonego nadwozia zamiast okrągłych oczek.
    paint.color = withAlpha(surface, (148f * edgeFade).toInt())
    canvas.drawRoundRect(-11.2f, -1.6f, -5.2f, 1.6f, 1.6f, 1.6f, paint)
    canvas.drawRoundRect(-3.4f, -1.6f, 2.6f, 1.6f, 1.6f, 1.6f, paint)
    canvas.drawRoundRect(4.4f, -1.5f, 8.2f, 1.5f, 1.5f, 1.5f, paint)

    // Jasny reflektor na czole pojazdu.
    paint.color = withAlpha(highlight, (245f * edgeFade).toInt())
    canvas.drawCircle(11.6f, 0f, 1.75f, paint)

    canvas.restore()
  }

  // Pojazd dojeżdża płynnie do peronu tuż przed węzłem centralnym, zatrzymuje się bez kolizji z drugą linią i odjeżdża.
  private fun vehicleMotion(
    cycle: Float,
    arriveStart: Float,
    arriveEnd: Float,
    departStart: Float,
    departEnd: Float,
    berthPos: Float,
  ): Pair<Float, Float> {
    return when {
      cycle < arriveStart -> -0.1f to 0f
      cycle < arriveEnd -> {
        val u = (cycle - arriveStart) / (arriveEnd - arriveStart)
        val eased = easeOutCubic(u)
        val pos = -0.02f + (berthPos + 0.02f) * eased
        val speed = (1f - u).coerceIn(0.10f, 1f)
        pos to speed
      }
      cycle < departStart -> berthPos to 0.05f
      cycle < departEnd -> {
        val u = (cycle - departStart) / (departEnd - departStart)
        val eased = easeInOutCubic(u)
        val pos = berthPos + (1.04f - berthPos) * eased
        val speed = sin(u * PI.toFloat()).coerceIn(0.14f, 1f)
        pos to speed
      }
      else -> 1.1f to 0f
    }
  }

  private fun stationWaveBoost(x: Float, y: Float, ripplePhase: Float): Float {
    if (ripplePhase <= 0.01f || ripplePhase >= 0.99f) return 0f
    val ringR = 16f + (152f - 16f) * easeOutCubic(ripplePhase)
    val d = hypot(x - HUB_X, y - HUB_Y)
    val delta = abs(ringR - d)
    return (1f - delta / 36f).coerceIn(0f, 1f) * (1f - ripplePhase)
  }

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    if (width <= 0 || height <= 0) return
    rebuildShadersIfNeeded()

    val scale = sceneScale()
    val introGrid = easeOutCubic(linearProgress(0f, 440f))
    val mainDraw = easeInOutCubic(linearProgress(0f, 920f))
    val northDraw = easeInOutCubic(linearProgress(40f, 840f))
    val crossDraw = easeInOutCubic(linearProgress(80f, 940f))
    val southDraw = easeInOutCubic(linearProgress(90f, 860f))

    val feederColor = blendColor(route, branch, 0.5f)
    val southColor = blendColor(branch, route, 0.3f)

    // Oba pojazdy zatrzymują się równocześnie na peronach dojazdowych (0.425), a potem ruszają z odstępem 330 ms.
    val cycle = if (motionEnabled) {
      if (elapsedMs < 520f) -1f else ((elapsedMs - 520f) % CYCLE_MS) / CYCLE_MS
    } else {
      0.38f
    }
    val ripplePhase = if (cycle in 0.35f..0.73f) (cycle - 0.35f) / 0.38f else 0f
    val introRipple = if (motionEnabled && elapsedMs in 440f..1240f) (elapsedMs - 440f) / 800f else 0f
    val activeRipple = if (ripplePhase > 0f) ripplePhase else introRipple
    val dwellGlow = if (cycle in 0.32f..0.47f) {
      sin(((cycle - 0.32f) / 0.15f) * PI.toFloat()).coerceIn(0f, 1f)
    } else 0f

    canvas.save()
    canvas.translate(width / 2f, height / 2f)
    canvas.scale(scale, scale)
    canvas.translate(-HUB_X, -HUB_Y)

    drawAtmosphere(canvas, introGrid)
    drawCartographicGrid(canvas, introGrid, dwellGlow)

    drawCorridor(canvas, southArc, southColor, 2.3f, southDraw, isPrimary = false, baseAlpha = 0.85f)
    drawCorridor(canvas, northArc, feederColor, 2.5f, northDraw, isPrimary = false, baseAlpha = 0.92f)

    if (motionEnabled && elapsedMs > 960f) {
      val telPhase = ((elapsedMs - 960f) % TELEMETRY_MS) / TELEMETRY_MS
      drawTelemetryPulse(canvas, southArc, branch, telPhase, 0.20f)
    }

    drawCorridor(canvas, crossTrack, branch, 4.0f, crossDraw, isPrimary = true)
    drawCorridor(canvas, mainTrack, route, 5.2f, mainDraw, isPrimary = true)

    val pS1 = easeOutBack(linearProgress(190f, 300f))
    val pS3 = easeOutBack(linearProgress(260f, 300f))
    val pS5 = easeOutBack(linearProgress(390f, 300f))
    val pHub = easeOutBack(linearProgress(410f, 360f))
    val pS6 = easeOutBack(linearProgress(470f, 300f))
    val pS2 = easeOutBack(linearProgress(680f, 300f))
    val pS4 = easeOutBack(linearProgress(740f, 300f))

    drawStation(canvas, 68f, 232f, route, 6.8f, pS1, stationWaveBoost(68f, 232f, activeRipple), true)
    drawStation(canvas, 322f, 60f, route, 6.8f, pS2, stationWaveBoost(322f, 60f, activeRipple), true)
    drawStation(canvas, 78f, 70f, branch, 5.8f, pS3, stationWaveBoost(78f, 70f, activeRipple), false)
    drawStation(canvas, 312f, 222f, branch, 6.4f, pS4, stationWaveBoost(312f, 222f, activeRipple), true)
    drawStation(canvas, 195f, 44f, feederColor, 5.0f, pS5, stationWaveBoost(195f, 44f, activeRipple), false)
    drawStation(canvas, 195f, 250f, southColor, 4.8f, pS6, stationWaveBoost(195f, 250f, activeRipple), false)

    drawCentralHub(canvas, pHub, dwellGlow, activeRipple)

    val tapAge = elapsedMs - tapElapsedMs
    if (motionEnabled && tapAge in 0f..950f) {
      val tp = tapAge / 950f
      drawRippleRing(canvas, tapX, tapY, route, tp, 134f, 2.3f, 135f)
      val tp2 = ((tp - 0.14f) / 0.86f).coerceIn(0f, 1f)
      if (tp2 > 0.001f) {
        drawRippleRing(canvas, tapX, tapY, branch, tp2, 96f, 1.5f, 86f)
      }
    }

    if (motionEnabled && elapsedMs > 760f) {
      val feederPhase = ((elapsedMs - 760f) % FEEDER_MS) / FEEDER_MS
      val feederPos = easeInOutCubic(feederPhase)
      val feederSpeed = sin(feederPhase * PI.toFloat()).coerceIn(0.22f, 1f)
      drawVehicle(canvas, northArc, feederColor, feederPos, 0.72f, feederSpeed, isRoute = false)
    }

    if (cycle >= 0f) {
      if (motionEnabled) {
        val (mainPos, mainSpeed) = vehicleMotion(cycle, 0.00f, 0.33f, 0.42f, 0.79f, 0.425f)
        val (crossPos, crossSpeed) = vehicleMotion(cycle, 0.05f, 0.36f, 0.48f, 0.86f, 0.425f)
        drawVehicle(canvas, crossTrack, branch, crossPos, 0.90f, crossSpeed, isRoute = false)
        drawVehicle(canvas, mainTrack, route, mainPos, 1.00f, mainSpeed, isRoute = true)
      } else {
        drawVehicle(canvas, crossTrack, branch, 0.72f, 0.90f, 0.55f, isRoute = false)
        drawVehicle(canvas, mainTrack, route, 0.28f, 1.00f, 0.55f, isRoute = true)
      }
    }

    canvas.restore()

    // Miękkie wtopienie wszystkich czterech krawędzi sceny w powierzchnię ekranu.
    val fadeX = width * 0.12f
    val fadeY = height * 0.11f
    vignettePaint.shader = leftVignetteShader
    canvas.drawRect(0f, 0f, fadeX, height.toFloat(), vignettePaint)
    vignettePaint.shader = rightVignetteShader
    canvas.drawRect(width - fadeX, 0f, width.toFloat(), height.toFloat(), vignettePaint)
    vignettePaint.shader = topVignetteShader
    canvas.drawRect(0f, 0f, width.toFloat(), fadeY, vignettePaint)
    vignettePaint.shader = bottomVignetteShader
    canvas.drawRect(0f, height - fadeY, width.toFloat(), height.toFloat(), vignettePaint)
    vignettePaint.shader = null
  }
}

class HybridTransitScene private constructor(
  private val scene: TransitCanvas,
  override val nativeState: ViewState,
) : HybridTransitSceneSpec(), NativeView, ViewOperations by nativeState {
  init { nativeState.bind(this) }

  override var routeColor: String = ""
    set(value) { field = value; scene.route = Color.parseColor(value) }
  override var branchColor: String = ""
    set(value) { field = value; scene.branch = Color.parseColor(value) }
  override var surfaceColor: String = ""
    set(value) { field = value; scene.surface = Color.parseColor(value) }

  companion object : HybridTransitSceneSpec.Companion {
    override fun constructor(): HybridTransitScene {
      val scene = TransitCanvas(AndroidHost.context)
      return HybridTransitScene(scene, ViewState(scene))
    }
  }
}
