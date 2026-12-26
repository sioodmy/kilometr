import { useCallback, useRef, useSyncExternalStore } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { AnimationCurve, Image, View, useRootContext, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { useEntrance } from './Motion';
import { useFocusEffect } from './platform/focus';
import { AppState } from './platform/runtime';
import sun from './assets/welcome/sun.svg';
import skyline from './assets/welcome/skyline.svg';
import blocks from './assets/welcome/blocks.svg';
import mast from './assets/welcome/mast.svg';
import track from './assets/welcome/track.svg';
import bridge from './assets/welcome/bridge.svg';
import train from './assets/welcome/train.svg';

function useTravel(x: number, y: number, seconds: number, reverse = false) {
  const ref = useRef<ViewRef>(null);
  useFocusEffect(useCallback(() => {
    const view = ref.current;
    if (!view) return;
    let animation: ReturnType<ViewRef['animate']> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      clearTimeout(timer);
      animation?.stopAnimation(true);
    }
    function run(back = false) {
      if (!view) return;
      stop();
      view.setTranslation(back ? x : 0, back ? y : 0, 0);
      animation = view.animate(seconds, reverse ? AnimationCurve.EaseInOut : AnimationCurve.Linear, () => {
        view.setTranslation(back ? 0 : x, back ? 0 : y, 0);
      });
      animation.startAnimation();
      timer = setTimeout(() => run(reverse && !back), seconds * 1000);
    }
    function start() {
      if (SystemPreferences.motionEnabled()) run();
      else view?.setTranslation(0, 0, 0);
    }
    if (AppState.currentState === 'active') start();
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') start();
      else stop();
    });
    return () => { stop(); listener.remove(); };
  }, [x, y, seconds, reverse]));
  return ref;
}

function Scenery({ image, width, height, seconds, drop = 0 }: {
  image: typeof skyline; width: number; height: number; seconds: number; drop?: number;
}) {
  const ref = useTravel(-width, -drop, seconds);
  return (
    <View ref={ref} layout={{ position: 'absolute', left: 0, top: 0, width: width * 2, height: height + drop }}>
      <Image image={image} layout={{ width, height }} />
      <Image image={image} layout={{ position: 'absolute', left: width, top: drop, width, height }} />
    </View>
  );
}

export function WelcomeTrain({ height }: { height: number }) {
  const root = useRootContext();
  const subscribe = useCallback((update: () => void) => root.addOnSizeChangedListener(update).remove, [root]);
  const width = useSyncExternalStore(subscribe, () => root.view.getFrame().width);
  const k = Math.min(width / 400, height / 354);
  const frame = { position: 'absolute', left: 0, top: 0, width: 400 * k, height: 354 * k } as const;
  const enter = useEntrance(0, 0, 0.985, 0.02, true, true);
  // Przesunięcie w pionie wynika z nachylenia szyn w SVG.
  const railSlope = 0.14;
  const span = 100 * k;
  const spanSeconds = 0.74;
  const viaduct = useTravel(-span, -span * railSlope, spanSeconds);
  const carriage = useTravel(6 * k, 6 * k * railSlope, 4, true);
  const trainFrame = { ...frame, left: -12 * k, width: 424 * k };
  return (
    <View ref={enter} layout={{ height, alignItems: 'center', justifyContent: 'center' }}>
      <View layout={{ width: frame.width, height: frame.height, overflow: 'hidden' }}>
        <Image image={sun} layout={frame} />
        <Scenery image={skyline} width={600 * k} height={frame.height} seconds={57} />
        <Scenery image={blocks} width={frame.width} height={frame.height} seconds={15} />
        <Scenery image={mast} width={frame.width} height={270 * k} seconds={4 * spanSeconds}
          drop={frame.width * railSlope} />
        <View ref={viaduct} layout={{ ...frame, top: 195 * k, width: 500 * k, height: 186 * k }}>
          <Image image={bridge} layout={{ width: 500 * k, height: 186 * k }} />
        </View>
        <Image image={track} layout={frame} />
        <View ref={carriage} layout={trainFrame}>
          <Image image={train} layout={{ width: trainFrame.width, height: trainFrame.height }} />
        </View>
        <View layout={{ ...frame, top: 298 * k, height: 56 * k }} style={{
          background: { type: 'linear-gradient', colors: ['#00000000', scheme.surface],
            start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } },
        }} />
      </View>
    </View>
  );
}
