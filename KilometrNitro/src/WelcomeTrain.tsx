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

function Scenery({ image, width, height, seconds }: {
  image: typeof skyline; width: number; height: number; seconds: number;
}) {
  const ref = useTravel(-width, 0, seconds);
  return (
    <View ref={ref} layout={{ position: 'absolute', left: 0, top: 0, width: width * 2, height, flexDirection: 'row' }}>
      <Image image={image} layout={{ width, height }} />
      <Image image={image} layout={{ width, height }} />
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
  // Przęsło powtarza się co 100 jednostek, a tor wznosi się o 10 na tej długości.
  const viaduct = useTravel(-100 * k, 10 * k, 0.65);
  const carriage = useTravel(-7 * k, 0.7 * k, 4, true);
  return (
    <View ref={enter} layout={{ height, alignItems: 'center', justifyContent: 'center' }}>
      <View layout={{ width: frame.width, height: frame.height, overflow: 'hidden' }}>
        <Image image={sun} layout={frame} />
        <Scenery image={skyline} width={600 * k} height={frame.height} seconds={57} />
        <Scenery image={blocks} width={frame.width} height={frame.height} seconds={15} />
        <Scenery image={mast} width={frame.width} height={230 * k} seconds={4.2} />
        <Image image={track} layout={frame} />
        <View ref={viaduct} layout={{ ...frame, top: 252 * k, width: 500 * k, height: 105 * k }}>
          <Image image={bridge} layout={{ width: 500 * k, height: 105 * k }} />
        </View>
        <View ref={carriage} layout={frame}><Image image={train} layout={frame} /></View>
        <View layout={{ ...frame, top: 268 * k, height: 86 * k }} style={{
          background: { type: 'linear-gradient', colors: ['#00000000', scheme.surface],
            start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } },
        }} />
      </View>
    </View>
  );
}
