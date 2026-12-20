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
const animDir = join(runtimeRoot, 'android/src/main/res/anim');
mkdirSync(animDir, { recursive: true });

const header = '<?xml version="1.0" encoding="utf-8"?>\n';
const animations: Record<string, string> = {
  kilometr_push_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="340"
    android:interpolator="@android:interpolator/fast_out_slow_in">
    <alpha android:fromAlpha="0" android:toAlpha="1" />
    <translate android:fromXDelta="14%p" android:toXDelta="0" />
    <scale android:fromXScale="0.985" android:toXScale="1"
        android:fromYScale="0.985" android:toYScale="1"
        android:pivotX="50%" android:pivotY="50%" />
</set>
`,
  kilometr_push_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="280"
    android:interpolator="@android:interpolator/fast_out_linear_in">
    <translate android:fromXDelta="0" android:toXDelta="-8%p" />
    <scale android:fromXScale="1" android:toXScale="0.992"
        android:fromYScale="1" android:toYScale="0.992"
        android:pivotX="50%" android:pivotY="50%" />
</set>
`,
  kilometr_pop_enter: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="340"
    android:interpolator="@android:interpolator/fast_out_slow_in">
    <alpha android:fromAlpha="0" android:toAlpha="1" />
    <translate android:fromXDelta="-10%p" android:toXDelta="0" />
    <scale android:fromXScale="0.985" android:toXScale="1"
        android:fromYScale="0.985" android:toYScale="1"
        android:pivotX="50%" android:pivotY="50%" />
</set>
`,
  kilometr_pop_exit: `${header}<set xmlns:android="http://schemas.android.com/apk/res/android"
    android:duration="270"
    android:interpolator="@android:interpolator/fast_out_linear_in">
    <translate android:fromXDelta="0" android:toXDelta="14%p" />
    <scale android:fromXScale="1" android:toXScale="0.985"
        android:fromYScale="1" android:toYScale="0.985"
        android:pivotX="50%" android:pivotY="50%" />
</set>
`,
};
for (const [name, xml] of Object.entries(animations)) {
  writeFileSync(join(animDir, `${name}.xml`), xml);
}

const oldStackBlock = `    if (animated && content.isAttachedToWindow)
      transaction.setCustomAnimations(android.R.anim.fade_in, android.R.anim.fade_out)`;
const newStackBlock = `    if (animated && content.isAttachedToWindow) {
      val fromIndex = previous?.let { cards.indexOf(it) } ?: -1
      val toIndex = next?.let { cards.indexOf(it) } ?: -1
      val popping = fromIndex >= 0 && toIndex >= 0 && toIndex < fromIndex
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
if (!stack.includes('"NavigationStack",')) {
  if (!stack.includes(oldConstructor)) {
    throw new Error('NitroUI navigation stack constructor changed; update scripts/patch-navigation.ts.');
  }
  stack = stack.replace(oldConstructor, newConstructor);
}
writeFileSync(stackPath, stack);

let screenView = readFileSync(screenViewPath, 'utf8');
screenView = screenView.replace(
  /    val visibility = if \(shown\) VISIBLE else GONE\n    if \(toolbar\.visibility == visibility\) return false\n    toolbar\.visibility = visibility\n(?:    if \(shown\) setBackgroundColor\(headerBackground\) else background = null\n|    setBackgroundColor\(headerBackground\)\n)    updatePadding\(\)/,
  `    setBackgroundColor(headerBackground)\n    val visibility = if (shown) VISIBLE else GONE\n    if (toolbar.visibility == visibility) return false\n    toolbar.visibility = visibility\n    updatePadding()`,
);
if (!screenView.includes('setBackgroundColor(headerBackground)\n    val visibility')) {
  throw new Error('NitroUI navigation screen view changed; update scripts/patch-navigation.ts.');
}
writeFileSync(screenViewPath, screenView);
console.log('Patched NitroUI screen transitions and dark surfaces.');
