import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
function bunPackage(name: string): string {
  const store = join(root, 'node_modules/.bun');
  const entry = readdirSync(store).find((item) => item === name || item.startsWith(`${name}@`));
  if (!entry) throw new Error(`Missing ${name} in node_modules/.bun`);
  return realpathSync(join(store, entry, 'node_modules', name));
}
const runtimeRoot = bunPackage('nitro-ui-runtime');
const navigationRoot = bunPackage('nitro-ui-navigation');
const stackPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/HybridNavigationStack.kt',
);
const sharedBoundsPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/SharedElementChangeBounds.kt',
);
const screenViewPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/NavigationStackScreenView.kt',
);
const modalPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/ModalSheet.kt',
);
const iosStackPath = join(
  navigationRoot,
  'Sources/NitroUINavigation/HybridNavigationStack.swift',
);
const iosScreenPath = join(
  navigationRoot,
  'Sources/NitroUINavigation/HybridNavigationScreen.swift',
);
const animDir = join(runtimeRoot, 'android/src/main/res/anim');
const interpolatorDir = join(runtimeRoot, 'android/src/main/res/interpolator');
mkdirSync(animDir, { recursive: true });
mkdirSync(interpolatorDir, { recursive: true });

const header = '<?xml version="1.0" encoding="utf-8"?>\n';
const interpolators: Record<string, string> = {
  kilometr_emphasized_decelerate: `${header}<pathInterpolator xmlns:android="http://schemas.android.com/apk/res/android"
    android:controlX1="0.05"
    android:controlY1="0.7"
    android:controlX2="0.1"
    android:controlY2="1.0" />
`,
  kilometr_emphasized_accelerate: `${header}<pathInterpolator xmlns:android="http://schemas.android.com/apk/res/android"
    android:controlX1="0.3"
    android:controlY1="0.0"
    android:controlX2="0.8"
    android:controlY2="0.15" />
`,
};
for (const [name, xml] of Object.entries(interpolators)) {
  writeFileSync(join(interpolatorDir, `${name}.xml`), xml);
}

// Podczas przesuwania górnej karty dolny ekran musi zasłaniać całe okno.
function hold(duration: number) {
  return `${header}<alpha xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="${duration}" android:fromAlpha="1.0" android:toAlpha="1.0" />
`;
}

const animations: Record<string, string> = {
  kilometr_push_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <translate
        android:duration="200"
        android:interpolator="@interpolator/kilometr_emphasized_decelerate"
        android:fromXDelta="10%p"
        android:toXDelta="0" />
    <alpha
        android:duration="105"
        android:interpolator="@android:interpolator/fast_out_slow_in"
        android:fromAlpha="0.0"
        android:toAlpha="1.0" />
</set>
`,
  kilometr_push_exit: hold(200),
  kilometr_pop_enter: hold(155),
  kilometr_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <translate
        android:duration="155"
        android:interpolator="@interpolator/kilometr_emphasized_accelerate"
        android:fromXDelta="0"
        android:toXDelta="10%p" />
    <alpha
        android:duration="115"
        android:interpolator="@android:interpolator/fast_out_linear_in"
        android:fromAlpha="1.0"
        android:toAlpha="0.0" />
</set>
`,
  // Czysty fade dla przejść z morphingiem karty, aby poziomy ruch nie kolidował z lotem karty.
  kilometr_shared_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <alpha
        android:startOffset="15"
        android:duration="155"
        android:interpolator="@interpolator/kilometr_emphasized_decelerate"
        android:fromAlpha="0.0"
        android:toAlpha="1.0" />
</set>
`,
  kilometr_shared_exit: hold(170),
  kilometr_shared_pop_enter: hold(135),
  kilometr_shared_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <alpha
        android:duration="130"
        android:interpolator="@interpolator/kilometr_emphasized_accelerate"
        android:fromAlpha="1.0"
        android:toAlpha="0.0" />
</set>
`,
};
for (const [name, xml] of Object.entries(animations)) {
  writeFileSync(join(animDir, `${name}.xml`), xml);
}

const oldStackBlock = `    if (animated && content.isAttachedToWindow)
      transaction.setCustomAnimations(android.R.anim.fade_in, android.R.anim.fade_out)`;
const animationGuard = '    if (animated && content.isAttachedToWindow && android.animation.ValueAnimator.areAnimatorsEnabled()) {';
const previousStackBlock = `${animationGuard}
      val popping = previous != null && next != null && previous !in cards && next.fragment.isAdded
      if (popping) {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_exit,
        )
      } else {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_push_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_push_exit,
        )
      }
    }`;
const previousNewStackBlock = `${animationGuard}
      val popping = previous != null && next != null && previous !in cards && next.fragment.isAdded
      if (sharedTransition != null) {
        if (popping) {
          transaction.setCustomAnimations(
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_pop_enter,
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_pop_exit,
          )
        } else {
          transaction.setCustomAnimations(
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_enter,
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_exit,
          )
        }
      } else if (popping) {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_exit,
        )
      } else {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_push_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_push_exit,
        )
      }
    }`;
// Przy resecie stosu (np. wyjście z onboardingu do ekranu głównego) używamy czystego fade bez ruchu w poziomie.
const newStackBlock = `${animationGuard}
      val popping = previous != null && next != null && previous !in cards && next.fragment.isAdded
      val resettingRoot = previous != null && next != null && previous !in cards && !next.fragment.isAdded && cards.size == 1
      if (sharedTransition != null) {
        if (popping) {
          transaction.setCustomAnimations(
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_pop_enter,
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_pop_exit,
          )
        } else {
          transaction.setCustomAnimations(
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_enter,
            com.margelo.nitroui.runtime.R.anim.kilometr_shared_exit,
          )
        }
      } else if (resettingRoot) {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_shared_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_shared_exit,
        )
      } else if (popping) {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_pop_exit,
        )
      } else {
        transaction.setCustomAnimations(
          com.margelo.nitroui.runtime.R.anim.kilometr_push_enter,
          com.margelo.nitroui.runtime.R.anim.kilometr_push_exit,
        )
      }
    }`;
const oldSharedTransitionBlock = `    transaction.addSharedElement(source, destinationName)
    val transition = TransitionSet()
    val bounds = SharedElementChangeBounds()`;
const previousSharedTransitionBlock = `    transaction.addSharedElement(source, destinationName)
    if (!android.animation.ValueAnimator.areAnimatorsEnabled()) return null
    val transition = TransitionSet()
    val popping = previous !in screens
    transition.duration = if (popping) 270L else 340L
    transition.interpolator = android.view.animation.PathInterpolator(0.2f, 0f, 0f, 1f)
    val bounds = SharedElementChangeBounds()`;
const previousSharedTransitionBlockV2 = `    if (!android.animation.ValueAnimator.areAnimatorsEnabled()) return null
    transaction.addSharedElement(source, destinationName)
    val transition = TransitionSet()
    val popping = previous !in screens
    transition.duration = if (popping) 270L else 340L
    transition.interpolator = android.view.animation.PathInterpolator(0.2f, 0f, 0f, 1f)
    val bounds = SharedElementChangeBounds()`;
const newSharedTransitionBlock = `    if (!android.animation.ValueAnimator.areAnimatorsEnabled()) return null
    transaction.addSharedElement(source, destinationName)
    val transition = TransitionSet()
    val popping = previous !in screens
    transition.duration = if (popping) 175L else 230L
    transition.interpolator = android.view.animation.PathInterpolator(0.05f, 0.7f, 0.1f, 1f)
    val bounds = SharedElementChangeBounds()`;
const oldConstructor = `    override fun constructor(): HybridNavigationStack {
      val content = FragmentContainerView(AndroidHost.context)
      content.id = View.generateViewId()
      return HybridNavigationStack(content, ViewState(content))
    }`;
const newConstructor = `    override fun constructor(): HybridNavigationStack {
      val content = FragmentContainerView(AndroidHost.context)
      content.id = View.generateViewId()
      content.setBackgroundColor(
        com.google.android.material.color.MaterialColors.getColor(
          AndroidHost.context, android.R.attr.colorBackground, "NavigationStack",
        ),
      )
      return HybridNavigationStack(content, ViewState(content))
    }`;

let stack = readFileSync(stackPath, 'utf8');
stack = stack.replace(
  '      val fromIndex = previous?.let { cards.indexOf(it) } ?: -1\n' +
  '      val toIndex = next?.let { cards.indexOf(it) } ?: -1\n' +
  '      val popping = fromIndex >= 0 && toIndex >= 0 && toIndex < fromIndex',
  '      val popping = previous != null && next != null && previous !in cards && next.fragment.isAdded',
);
stack = stack.replace('    if (animated && content.isAttachedToWindow) {\n      val popping',
  `${animationGuard}\n      val popping`);
if (!stack.includes('val resettingRoot =')) {
  if (stack.includes(previousNewStackBlock)) {
    stack = stack.replace(previousNewStackBlock, newStackBlock);
  } else if (stack.includes(previousStackBlock)) {
    stack = stack.replace(previousStackBlock, newStackBlock);
  } else if (stack.includes(oldStackBlock)) {
    stack = stack.replace(oldStackBlock, newStackBlock);
  } else {
    throw new Error('NitroUI navigation transitions changed; update scripts/patch-navigation.ts.');
  }
}
if (!stack.includes(newSharedTransitionBlock)) {
  if (stack.includes(previousSharedTransitionBlockV2)) {
    stack = stack.replace(previousSharedTransitionBlockV2, newSharedTransitionBlock);
  } else if (stack.includes(previousSharedTransitionBlock)) {
    stack = stack.replace(previousSharedTransitionBlock, newSharedTransitionBlock);
  } else if (stack.includes(oldSharedTransitionBlock)) {
    stack = stack.replace(oldSharedTransitionBlock, newSharedTransitionBlock);
  } else {
    throw new Error('NitroUI shared element transition changed; update scripts/patch-navigation.ts.');
  }
}
if (!stack.includes('"NavigationStack",')) {
  if (!stack.includes(oldConstructor)) {
    throw new Error('NitroUI navigation stack constructor changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(oldConstructor, newConstructor);
}
const modalDismissPosition = '    val position = screens.indexOf(sheet.screen)\n';
const modalDismissGuard = '    if (index < 0 || position < 0) return\n';
if (!stack.includes(modalDismissPosition + modalDismissGuard)) {
  if (!stack.includes(modalDismissPosition + '    while (presentedModals.size > index)')) {
    throw new Error('NitroUI modal dismissal changed; update scripts/patch-navigation.ts.');
  }
  // Android może zgłosić anulowanie po usunięciu panelu ze stosu.
  stack = stack.replace(modalDismissPosition, modalDismissPosition + modalDismissGuard);
}

// Scalenie mutacji stosu w jednym ticku zapobiega pustemu stosowi podczas nav.reset (np. koniec onboardingu).
const androidScheduleMarker = 'private var screensUpdateScheduled = false';
if (!stack.includes(androidScheduleMarker)) {
  const listenersAnchor = '  private val onToolbarBack = View.OnClickListener { popTopScreen() }\n';
  const scheduleMembers = `${listenersAnchor}  private var screensUpdateScheduled = false
  private val flushScreensUpdate = Runnable {
    screensUpdateScheduled = false
    updateScreens()
  }

  private fun scheduleUpdateScreens() {
    // Przed podłączeniem do okna nic nie jest widoczne, więc stan aktualizujemy od razu.
    if (!content.isAttachedToWindow) {
      updateScreens()
      return
    }
    if (screensUpdateScheduled) return
    screensUpdateScheduled = true
    content.post(flushScreensUpdate)
  }

  private fun cancelScheduledScreensUpdate() {
    if (!screensUpdateScheduled) return
    screensUpdateScheduled = false
    content.removeCallbacks(flushScreensUpdate)
  }
`;
  if (!stack.includes(listenersAnchor)) {
    throw new Error('NitroUI navigation stack fields changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(listenersAnchor, scheduleMembers);

  const detachAnchor = '  override fun onActivityDetached() {\n    clearBackGesture()\n';
  const removeAnchor = '  override fun removeFromParent() {\n    val parent = parentController ?: return\n    clearBackGesture()\n';
  const updateAnchor = '  private fun updateScreens(animated: Boolean = true) {\n';
  if (!stack.includes(detachAnchor) || !stack.includes(removeAnchor) || !stack.includes(updateAnchor)) {
    throw new Error('NitroUI navigation stack lifecycle changed; update scripts/patch-navigation.ts.');
  }
  stack = stack
    .replace(detachAnchor, `${detachAnchor}    cancelScheduledScreensUpdate()\n`)
    .replace(removeAnchor, `${removeAnchor}    cancelScheduledScreensUpdate()\n`)
    .replace(updateAnchor, `${updateAnchor}    cancelScheduledScreensUpdate()\n`);

  const appendAnchor = '    bindScreen(child)\n    updateScreens()\n  }\n\n  override fun insertBefore(';
  const insertAnchor = '    bindScreen(child)\n    updateScreens()\n  }\n\n  override fun removeChild(';
  const removeChildAnchor = '      releaseScreenSurface(child)\n      updateScreens()\n    }\n  }';
  if (!stack.includes(appendAnchor) || !stack.includes(insertAnchor) || !stack.includes(removeChildAnchor)) {
    throw new Error('NitroUI navigation stack child mutations changed; update scripts/patch-navigation.ts.');
  }
  stack = stack
    .replace(appendAnchor, '    bindScreen(child)\n    scheduleUpdateScreens()\n  }\n\n  override fun insertBefore(')
    .replace(insertAnchor, '    bindScreen(child)\n    scheduleUpdateScreens()\n  }\n\n  override fun removeChild(')
    .replace(removeChildAnchor, '      releaseScreenSurface(child)\n      scheduleUpdateScreens()\n    }\n  }');
}
// AndroidX ChangeTransform z reparent=true oraz przerwane przejścia między ukrywanymi fragmentami
// potrafią zostawić SharedElement (np. kartę wyszukiwania na ekranie głównym) z alpha=0 lub INVISIBLE.
const sharedResetMarker = 'private var activeSharedViews: List<View> = emptyList()';
if (!stack.includes(sharedResetMarker)) {
  const sharedFieldsAnchor = '  private var screensUpdateScheduled = false\n';
  const sharedHelpers = `${sharedFieldsAnchor}  private var activeSharedViews: List<View> = emptyList()
  private var sharedTransitionGeneration = 0

  private fun resetSharedElementView(view: View) {
    if (view.visibility != View.VISIBLE) view.visibility = View.VISIBLE
    if (view.alpha != 1f) view.alpha = 1f
    if (view.translationX != 0f) view.translationX = 0f
    if (view.translationY != 0f) view.translationY = 0f
    if (view.translationZ != 0f) view.translationZ = 0f
    if (view.scaleX != 1f) view.scaleX = 1f
    if (view.scaleY != 1f) view.scaleY = 1f
    if (view.rotation != 0f) view.rotation = 0f
    if (view.rotationX != 0f) view.rotationX = 0f
    if (view.rotationY != 0f) view.rotationY = 0f
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
      if (view.transitionAlpha != 1f) view.transitionAlpha = 1f
      view.setTransitionVisibility(View.VISIBLE)
      view.setAnimationMatrix(null)
    }
  }

  private fun resetSharedElements(screen: HybridNavigationScreen?) {
    val root = screen?.nativeState?.view ?: return
    resetSharedElementsIn(root)
  }

  private fun resetSharedElementsIn(view: View) {
    if (view is FragmentContainerView) return
    if (view is SharedElementView) {
      val child = view.getChildAt(0)
      if (child != null) resetSharedElementView(child)
    }
    if (view is android.view.ViewGroup) {
      for (index in 0 until view.childCount) {
        resetSharedElementsIn(view.getChildAt(index))
      }
    }
  }
`;
  if (!stack.includes(sharedFieldsAnchor)) {
    throw new Error('NitroUI navigation stack fields changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(sharedFieldsAnchor, sharedHelpers);

  const sharedCallAnchor = '    val sharedTransition =\n      if (animated && previous != null && next != null && previous !== next && content.isLaidOut) {';
  const sharedCallPatched = `    val previousSharedViews = activeSharedViews
    activeSharedViews = emptyList()
    if (previousSharedViews.isNotEmpty()) {
      androidx.transition.TransitionManager.endTransitions(content)
      for (view in previousSharedViews) {
        resetSharedElementView(view)
        view.requestLayout()
      }
    }
    if (previous !== next) {
      resetSharedElements(previous)
      resetSharedElements(next)
    }
${sharedCallAnchor}`;
  if (!stack.includes(sharedCallAnchor)) {
    throw new Error('NitroUI navigation shared transition call changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(sharedCallAnchor, sharedCallPatched);

  const sourceAttachAnchor = '    if (source.transitionName == null) return null\n';
  if (!stack.includes(sourceAttachAnchor)) {
    throw new Error('NitroUI shared element source check changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(
    sourceAttachAnchor,
    `${sourceAttachAnchor}    if (!source.isAttachedToWindow) return null\n`,
  );

  const transformAnchor = `    val transform = ChangeTransform()
    transition.addTransition(bounds)
    transition.addTransition(transform)`;
  const transformPatched = `    val transform = ChangeTransform()
    // reparent=true chowa oryginał za GhostView i przy hide/show lub przerwaniu transakcji gubi przywrócenie.
    transform.reparent = false
    transition.addTransition(bounds)
    transition.addTransition(transform)
    val watchedViews = listOf(source, destination)
    val generation = ++sharedTransitionGeneration
    activeSharedViews = watchedViews
    transition.addListener(object : androidx.transition.Transition.TransitionListener {
      private fun restore() {
        for (view in watchedViews) resetSharedElementView(view)
        if (sharedTransitionGeneration == generation) activeSharedViews = emptyList()
      }

      override fun onTransitionStart(transition: androidx.transition.Transition) = Unit
      override fun onTransitionEnd(transition: androidx.transition.Transition) {
        transition.removeListener(this)
        restore()
      }
      override fun onTransitionCancel(transition: androidx.transition.Transition) {
        transition.removeListener(this)
        restore()
      }
      override fun onTransitionPause(transition: androidx.transition.Transition) = Unit
      override fun onTransitionResume(transition: androidx.transition.Transition) = Unit
    })`;
  if (!stack.includes(transformAnchor)) {
    throw new Error('NitroUI shared element transform changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(transformAnchor, transformPatched);
}
writeFileSync(stackPath, stack);

let sharedBounds = readFileSync(sharedBoundsPath, 'utf8');
const oldCaptureChildren = `  private fun captureChildren(values: TransitionValues, capture: (TransitionValues) -> Unit) {
    val parent = values.view as? NitroViewGroup ?: return
    if (parent.childCount == 0) return
    values.values[CHILDREN] = List(parent.childCount) { index ->
      val child = parent.getChildAt(index)
      if (child.visibility != View.VISIBLE) {
        null
      } else {
        TransitionValues(child).also {
          capture(it)
          captureChildren(it, capture)
        }
      }
    }
  }`;
// Ograniczenie rekurencji do obrysu karty eliminuje dziesiątki animatorów ChangeBounds dla ikon i etykiet.
const newCaptureChildren = `  private fun captureChildren(values: TransitionValues, capture: (TransitionValues) -> Unit) =
    captureChildren(values, 0, capture)

  private fun captureChildren(values: TransitionValues, depth: Int, capture: (TransitionValues) -> Unit) {
    if (depth >= 1) return
    val parent = values.view as? NitroViewGroup ?: return
    if (parent.childCount == 0) return
    values.values[CHILDREN] = List(parent.childCount) { index ->
      val child = parent.getChildAt(index)
      if (child.visibility != View.VISIBLE) {
        null
      } else {
        TransitionValues(child).also {
          capture(it)
          captureChildren(it, depth + 1, capture)
        }
      }
    }
  }`;
const brokenCaptureChildren = `  private fun captureChildren(values: TransitionValues, capture: (TransitionValues) -> Unit, depth: Int = 0) {
    if (depth >= 1) return
    val parent = values.view as? NitroViewGroup ?: return
    if (parent.childCount == 0) return
    values.values[CHILDREN] = List(parent.childCount) { index ->
      val child = parent.getChildAt(index)
      if (child.visibility != View.VISIBLE) {
        null
      } else {
        TransitionValues(child).also {
          capture(it)
          captureChildren(it, capture, depth + 1)
        }
      }
    }
  }`;
if (!sharedBounds.includes('captureChildren(values, 0, capture)')) {
  if (sharedBounds.includes(brokenCaptureChildren)) {
    sharedBounds = sharedBounds.replace(brokenCaptureChildren, newCaptureChildren);
  } else if (sharedBounds.includes(oldCaptureChildren)) {
    sharedBounds = sharedBounds.replace(oldCaptureChildren, newCaptureChildren);
  } else {
    throw new Error('NitroUI SharedElementChangeBounds changed; update scripts/patch-navigation.ts.');
  }
  writeFileSync(sharedBoundsPath, sharedBounds);
}

let screenView = readFileSync(screenViewPath, 'utf8');
screenView = screenView.replace(
  /^ {4}(?:if \(shown\) setBackgroundColor\(headerBackground\) else background = null|setBackgroundColor\(headerBackground\))\n/gm,
  '',
);
if (!screenView.includes('  init {\n    orientation = VERTICAL')) {
  throw new Error('NitroUI navigation screen view changed; update scripts/patch-navigation.ts.');
}
screenView = screenView.replace('  init {\n    orientation = VERTICAL',
  '  init {\n    setBackgroundColor(headerBackground)\n    orientation = VERTICAL');
writeFileSync(screenViewPath, screenView);
let modal = readFileSync(modalPath, 'utf8');
const delayedModalColor = `    val color = MaterialColors.getColor(requireActivity(), android.R.attr.colorBackground, "ModalSheet")
    sheet.doOnNextLayout {
      val background = it.background as MaterialShapeDrawable
      background.fillColor = ColorStateList.valueOf(color)
      background.elevation = 0f
      it.elevation = 0f
    }`;
const initialModalColor = `    val color = MaterialColors.getColor(requireActivity(), android.R.attr.colorBackground, "ModalSheet")
    val background = sheet.background as MaterialShapeDrawable
    background.fillColor = ColorStateList.valueOf(color)
    background.elevation = 0f
    sheet.elevation = 0f`;
const oldModalCorners = '    sheet.doOnLayout { updateCorners(it.background as MaterialShapeDrawable) }';
// Material przypisuje tło arkusza podczas układania widoku, już po onStart.
const modalAppearance = `    val color = MaterialColors.getColor(requireActivity(), android.R.attr.colorBackground, "ModalSheet")
    sheet.doOnLayout {
      val background = sheet.background as? MaterialShapeDrawable
        ?: MaterialShapeDrawable().also { sheet.background = it }
      background.fillColor = ColorStateList.valueOf(color)
      background.elevation = 0f
      sheet.elevation = 0f
      updateCorners(background)
    }`;
if (!modal.includes(modalAppearance)) {
  const oldModalColor = modal.includes(initialModalColor) ? initialModalColor : delayedModalColor;
  const oldModalAppearance = `    // The screen inside paints the page color, so the sheet uses it too and looks like one surface.
    // The sheet also sits flat, because Material lightens a raised sheet's color in dark mode.
${oldModalColor}
`;
  if (!modal.includes(oldModalAppearance) || !modal.includes(oldModalCorners)) {
    throw new Error('NitroUI modal sheet changed; update scripts/patch-navigation.ts.');
  }
  modal = modal.replace(oldModalAppearance, '')
    .replace(oldModalCorners, modalAppearance)
    .replace('import androidx.core.view.doOnNextLayout\n', '');
}
writeFileSync(modalPath, modal);

let iosStack = readFileSync(iosStackPath, 'utf8');
const iosStackBgAnchor = '  override init() throws {\n    try super.init()\n';
const iosStackBgPatched = `${iosStackBgAnchor}    let stackBackground = UIColor(named: "LaunchBackground") ?? .systemBackground\n    view.backgroundColor = stackBackground\n    navigationController.view.backgroundColor = stackBackground\n`;
if (!iosStack.includes('let stackBackground =')) {
  if (!iosStack.includes(iosStackBgAnchor)) {
    throw new Error('NitroUI iOS navigation stack init changed; update scripts/patch-navigation.ts.');
  }
  iosStack = iosStack.replace(iosStackBgAnchor, iosStackBgPatched);
}
const iosScheduleMarker = 'private var updatesControllersSoon = false';
if (!iosStack.includes(iosScheduleMarker)) {
  const iosExpectedAnchor = '  private var expectedCount = 0\n';
  if (!iosStack.includes(iosExpectedAnchor)) {
    throw new Error('NitroUI iOS navigation stack fields changed; update scripts/patch-navigation.ts.');
  }
  iosStack = iosStack.replace(iosExpectedAnchor, `${iosExpectedAnchor}  private var updatesControllersSoon = false\n`);

  const iosAppendAnchor = '    screen.parentReference = self\n    updateControllers()\n  }\n\n  func insertBefore(';
  const iosInsertAnchor = '    screen.parentReference = self\n    updateControllers()\n  }\n\n  func removeChild(';
  const iosRemoveAnchor = '    child.parentReference = nil\n    updateControllers()\n  }';
  if (!iosStack.includes(iosAppendAnchor) || !iosStack.includes(iosInsertAnchor) || !iosStack.includes(iosRemoveAnchor)) {
    throw new Error('NitroUI iOS navigation stack child mutations changed; update scripts/patch-navigation.ts.');
  }
  iosStack = iosStack
    .replace(iosAppendAnchor, '    screen.parentReference = self\n    updateControllersSoon()\n  }\n\n  func insertBefore(')
    .replace(iosInsertAnchor, '    screen.parentReference = self\n    updateControllersSoon()\n  }\n\n  func removeChild(')
    .replace(iosRemoveAnchor, '    child.parentReference = nil\n    updateControllersSoon()\n  }');

  const iosUpdateFn = `  private func updateControllers() {
    // The first screen is always pushed, so a modal always has a screen to cover.
    let cards = screens.filter { $0 === screens.first || $0.presentation == .card }
    let controllers = cards.map { $0.viewController.viewController }
    expectedCount = controllers.count
    let animated = navigationController.view.window != nil
    navigationController.setViewControllers(controllers, animated: animated)
    updateModals(animated: animated)
  }`;
  // Scalenie mutacji stosu w jednym ticku zapobiega pustemu UINavigationController podczas nav.reset.
  const iosUpdateFnPatched = `  private func updateControllersSoon() {
    guard navigationController.view.window != nil else {
      updateControllers()
      return
    }
    if updatesControllersSoon { return }
    updatesControllersSoon = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      updatesControllersSoon = false
      updateControllers()
    }
  }

  private func updateControllers() {
    // The first screen is always pushed, so a modal always has a screen to cover.
    let cards = screens.filter { $0 === screens.first || $0.presentation == .card }
    let controllers = cards.map { $0.viewController.viewController }
    let previous = navigationController.viewControllers
    expectedCount = controllers.count
    let animated = navigationController.view.window != nil
    let resettingRoot = animated && !previous.isEmpty && controllers.count == 1
      && !previous.contains(controllers[0])
    if resettingRoot {
      let fade = CATransition()
      fade.type = .fade
      fade.duration = 0.22
      fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
      navigationController.view.layer.add(fade, forKey: "kilometr.rootFade")
      navigationController.setViewControllers(controllers, animated: false)
    } else {
      navigationController.setViewControllers(controllers, animated: animated)
    }
    updateModals(animated: animated)
  }`;
  if (!iosStack.includes(iosUpdateFn)) {
    throw new Error('NitroUI iOS navigation stack updateControllers changed; update scripts/patch-navigation.ts.');
  }
  iosStack = iosStack.replace(iosUpdateFn, iosUpdateFnPatched);
}
writeFileSync(iosStackPath, iosStack);

let iosScreen = readFileSync(iosScreenPath, 'utf8');
const iosScreenBgOld = '    view.backgroundColor = .systemBackground\n';
const iosScreenBgNew = '    view.backgroundColor = UIColor(named: "LaunchBackground") ?? .systemBackground\n';
if (!iosScreen.includes(iosScreenBgNew)) {
  if (!iosScreen.includes(iosScreenBgOld)) {
    throw new Error('NitroUI iOS navigation screen background changed; update scripts/patch-navigation.ts.');
  }
  iosScreen = iosScreen.replace(iosScreenBgOld, iosScreenBgNew);
  writeFileSync(iosScreenPath, iosScreen);
}

console.log('Patched NitroUI screen transitions and dark surfaces.');
