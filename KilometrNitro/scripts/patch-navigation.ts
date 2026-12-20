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
const stackPath = join(
  bunPackage('nitro-ui-navigation'),
  'android/src/main/java/com/margelo/nitro/navigation/HybridNavigationStack.kt',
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
    <alpha android:fromAlpha="1" android:toAlpha="0" />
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
    <alpha android:fromAlpha="1" android:toAlpha="0" />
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

const oldBlock = `    if (animated && content.isAttachedToWindow)
      transaction.setCustomAnimations(android.R.anim.fade_in, android.R.anim.fade_out)`;
const newBlock = `    if (animated && content.isAttachedToWindow) {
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
const source = readFileSync(stackPath, 'utf8');
if (source.includes('kilometr_push_enter')) {
  console.log('Navigation transitions already patched.');
} else if (!source.includes(oldBlock)) {
  throw new Error('NitroUI navigation stack layout changed; update scripts/patch-navigation.ts.');
} else {
  writeFileSync(stackPath, source.replace(oldBlock, newBlock));
  console.log('Patched NitroUI screen transitions.');
}
