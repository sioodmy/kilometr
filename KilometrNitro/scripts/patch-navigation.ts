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
const screenViewPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/NavigationStackScreenView.kt',
);
const modalPath = join(
  navigationRoot,
  'android/src/main/java/com/margelo/nitro/navigation/ModalSheet.kt',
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
        android:duration="270"
        android:interpolator="@interpolator/kilometr_emphasized_decelerate"
        android:fromXDelta="10%p"
        android:toXDelta="0" />
    <alpha
        android:duration="135"
        android:interpolator="@android:interpolator/fast_out_slow_in"
        android:fromAlpha="0.0"
        android:toAlpha="1.0" />
</set>
`,
  kilometr_push_exit: hold(270),
  kilometr_pop_enter: hold(210),
  kilometr_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <translate
        android:duration="210"
        android:interpolator="@interpolator/kilometr_emphasized_accelerate"
        android:fromXDelta="0"
        android:toXDelta="10%p" />
    <alpha
        android:duration="155"
        android:interpolator="@android:interpolator/fast_out_linear_in"
        android:fromAlpha="1.0"
        android:toAlpha="0.0" />
</set>
`,
  // Czysty fade dla przejść z morphingiem karty, aby poziomy ruch nie kolidował z lotem karty.
  kilometr_shared_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <alpha
        android:startOffset="35"
        android:duration="210"
        android:interpolator="@interpolator/kilometr_emphasized_decelerate"
        android:fromAlpha="0.0"
        android:toAlpha="1.0" />
</set>
`,
  kilometr_shared_exit: hold(245),
  kilometr_shared_pop_enter: hold(165),
  kilometr_shared_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:shareInterpolator="false">
    <alpha
        android:duration="165"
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
const newSharedTransitionBlock = `    if (!android.animation.ValueAnimator.areAnimatorsEnabled()) return null
    transaction.addSharedElement(source, destinationName)
    val transition = TransitionSet()
    val popping = previous !in screens
    transition.duration = if (popping) 270L else 340L
    transition.interpolator = android.view.animation.PathInterpolator(0.2f, 0f, 0f, 1f)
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
  if (stack.includes(previousSharedTransitionBlock)) {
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
writeFileSync(stackPath, stack);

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
console.log('Patched NitroUI screen transitions and dark surfaces.');
