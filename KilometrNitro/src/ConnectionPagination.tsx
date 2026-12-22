import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, PanGestureRecognizer, Text, View, type ViewRef } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { Icon } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { haptic, KineticRail } from './Motion';

type Edge = 'earlier' | 'later';
type Status = 'idle' | 'loading' | 'failed';
type Props = {
  children: ReactNode;
  enabled: boolean;
  earlier?: Status;
  later?: Status;
  arriveBy: boolean;
  onLoad: (edge: Edge) => void;
  onScroll: (offset: number) => void;
};

const ARM_DISTANCE = 86;
const RELEASE_DISTANCE = 68;

export function ConnectionPagination(props: Props) {
  const { children, enabled, earlier, later, arriveBy, onScroll } = props;
  const s = useStrings();
  const [pull, setPull] = useState<{ edge: Edge; armed: boolean }>();
  const latest = useRef(props);
  latest.current = props;
  const viewport = useRef<ViewRef>(null);
  const body = useRef<ViewRef>(null);
  const content = useRef<Pick<ViewRef, 'getFrame'>>(null);
  const indicator = useRef<ViewRef>(null);
  const offset = useRef(0);
  const spring = useRef<ReturnType<ViewRef['animateSpring']> | undefined>(undefined);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    spring.current?.stopAnimation(true);
    clearTimeout(settle.current);
  }, []);

  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    let candidateEdge: Edge;
    let activeEdge: Edge | undefined;
    let armed = false;
    const available = (edge: Edge) => latest.current.enabled && latest.current[edge] !== undefined &&
      latest.current.earlier !== 'loading' && latest.current.later !== 'loading';
    gesture.gestureRecognizerShouldBegin = (recognizer, view) => {
      const { x, y } = recognizer.translation(view);
      if (Math.abs(y) < Math.abs(x) * 1.35) return false;
      candidateEdge = y > 0 ? 'earlier' : 'later';
      if (y > 0) return offset.current <= 2 && available('earlier');
      const height = viewport.current?.getFrame().height ?? 0;
      const contentHeight = content.current?.getFrame().height ?? 0;
      return height > 0 && contentHeight > 0 && offset.current + height >= contentHeight - 3 && available('later');
    };
    gesture.onPan = (recognizer, view) => {
      const state = recognizer.state;
      const page = body.current;
      if (!page) return;
      if (state === GestureRecognizerState.Began) {
        activeEdge = candidateEdge;
        spring.current?.stopAnimation(true);
        clearTimeout(settle.current);
        armed = false;
        if (indicator.current) indicator.current.opacity = 0;
        setPull({ edge: activeEdge, armed: false });
      } else if (state === GestureRecognizerState.Changed && activeEdge) {
        const sign = activeEdge === 'earlier' ? 1 : -1;
        const distance = Math.max(0, sign * recognizer.translation(view).y);
        const next = distance >= (armed ? RELEASE_DISTANCE : ARM_DISTANCE);
        if (available(activeEdge) && next !== armed) {
          armed = next;
          haptic(armed ? 'threshold' : 'thresholdReset');
          setPull({ edge: activeEdge, armed });
        }
        const displacement = 92 * (1 - Math.exp(-distance / 83));
        page.setTranslation(0, sign * displacement, 0);
        if (indicator.current) indicator.current.opacity = Math.min(1, displacement / 34);
      } else if (state === GestureRecognizerState.Ended || state === GestureRecognizerState.Cancelled) {
        const edge = activeEdge;
        activeEdge = undefined;
        const reset = () => {
          page.setTranslation(0, 0, 0);
          if (indicator.current) indicator.current.opacity = 0;
        };
        if (SystemPreferences.motionEnabled()) {
          spring.current = page.animateSpring(0.32, 0.83, reset);
          spring.current.startAnimation();
          settle.current = setTimeout(() => setPull(undefined), 320);
        } else {
          reset();
          setPull(undefined);
        }
        if (edge && armed && state === GestureRecognizerState.Ended && available(edge)) latest.current.onLoad(edge);
        armed = false;
      }
    };
    return gesture;
  }, []);

  function edgeLabel(edge: Edge) {
    return edge === 'earlier' || arriveBy ? s.routes.earlierAction : s.leg.swapLater;
  }

  function edgeControl(edge: Edge, status?: Status) {
    if (!status || (edge === 'earlier' && status === 'idle')) return null;
    const loading = status === 'loading';
    const failed = status === 'failed';
    const title = loading ? (edge === 'earlier' ? s.routes.earlierLoading : s.routes.loadingMore)
      : failed ? s.common.retry : edgeLabel(edge);
    return (
      <Pressable label={title} onPress={() => props.onLoad(edge)} haptic="selection"
        disabled={!enabled || earlier === 'loading' || later === 'loading'}
        layout={{ minWidth: 44, minHeight: 44, alignSelf: 'center', flexDirection: 'row', gap: 7,
          alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 }}>
        {loading ? <View layout={{ width: 26 }}><KineticRail active height={2} /></View>
          : <Icon name={failed ? 'refresh' : edge === 'earlier' ? 'keyboard-double-arrow-up' : 'keyboard-double-arrow-down'}
            size={18} color={failed ? scheme.error : scheme.onSurfaceVariant} />}
        {(loading || failed) && <Text fontSize={12.5} color={scheme.onSurfaceVariant}>{title}</Text>}
      </Pressable>
    );
  }

  return (
    <View ref={viewport} gestureRecognizers={enabled ? [pan] : undefined}
      layout={{ flex: 1, overflow: 'hidden' }} style={{ background: scheme.surface }}>
      {pull && (
        <View ref={indicator} layout={{ position: 'absolute', left: 0, right: 0,
          ...(pull.edge === 'earlier' ? { top: 0 } : { bottom: 0 }),
          height: 54, flexDirection: 'row', gap: 7, alignItems: 'center', justifyContent: 'center' }}
          style={{ opacity: 0 }}>
          <View layout={{ width: 29, height: 29, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: pull.armed ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
            <Icon name={pull.armed ? 'check' : pull.edge === 'earlier' ? 'arrow-downward' : 'arrow-upward'}
              size={17} color={pull.armed ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
          </View>
          <Text fontSize={13} fontWeight="semibold" color={pull.armed ? scheme.primary : scheme.onSurfaceVariant}>
            {pull.armed ? s.routes.pullRelease : edgeLabel(pull.edge)}
          </Text>
        </View>
      )}
      <View ref={body} layout={{ flex: 1 }}>
        <Page horizontal={14} gap={10} top={2} showsVerticalScrollIndicator={false}
          contentRef={(view) => { content.current = view; }}
          onScroll={(event) => {
            offset.current = event.contentOffset.y;
            onScroll(offset.current);
          }}>
          {edgeControl('earlier', earlier)}
          {children}
          {edgeControl('later', later)}
        </Page>
      </View>
    </View>
  );
}
