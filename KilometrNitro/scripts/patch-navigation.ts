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
mkdirSync(animDir, { recursive: true });

const header = '<?xml version="1.0" encoding="utf-8"?>\n';
// Pełna wysokość obu ekranów zapobiega odsłanianiu krawędzi okna podczas przejścia.
const animations: Record<string, string> = {
  kilometr_push_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="250"
    android:interpolator="@android:interpolator/fast_out_slow_in">
    <translate android:fromXDelta="12%p" android:toXDelta="0" />
</set>
`,
  kilometr_push_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="250">
    <alpha android:fromAlpha="1" android:toAlpha="1" />
</set>
`,
  kilometr_pop_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="205"
    android:interpolator="@android:interpolator/fast_out_slow_in">
    <translate android:fromXDelta="-10%p" android:toXDelta="0" />
</set>
`,
  kilometr_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="205">
    <alpha android:fromAlpha="1" android:toAlpha="1" />
</set>
`,
};
for (const [name, xml] of Object.entries(animations)) {
  writeFileSync(join(animDir, `${name}.xml`), xml);
}

const oldStackBlock = `    if (animated && content.isAttachedToWindow)
      transaction.setCustomAnimations(android.R.anim.fade_in, android.R.anim.fade_out)`;
const animationGuard = '    if (animated && content.isAttachedToWindow && android.animation.ValueAnimator.areAnimatorsEnabled()) {';
const newStackBlock = `${animationGuard}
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
if (!stack.includes('kilometr_push_enter')) {
  if (!stack.includes(oldStackBlock)) {
    throw new Error('NitroUI navigation transitions changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(oldStackBlock, newStackBlock);
}
stack = stack.replace(
  '      val fromIndex = previous?.let { cards.indexOf(it) } ?: -1\n' +
  '      val toIndex = next?.let { cards.indexOf(it) } ?: -1\n' +
  '      val popping = fromIndex >= 0 && toIndex >= 0 && toIndex < fromIndex',
  '      val popping = previous != null && next != null && previous !in cards && next.fragment.isAdded',
);
stack = stack.replace('    if (animated && content.isAttachedToWindow) {\n      val popping',
  `${animationGuard}\n      val popping`);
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
