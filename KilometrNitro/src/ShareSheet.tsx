import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { JourneyLinks } from 'app-journeylinks';
import { OfflineFiles } from 'app-offlinefiles';
import { SystemPreferences } from 'app-systempreferences';
import { GestureRecognizerState, Image, PanGestureRecognizer, ScrollView, ScrollViewContent, Text, View,
  useSafeAreaInsets, type ViewRef } from 'nitro-ui-renderer';
import { getLocaleSync } from '../../src/i18n/locale';
import { resolveLineBadgeIdentity } from '../../src/services/lineIdentity';
import { buildShareUrl, formatShareTime, shareDomain, shareMessage, type SharedConnection } from '../../src/sharing/connection';
import { journeyCardModel } from '../../src/sharing/journeyCardModel';
import { scheme } from '../../src/theme/scheme';
import { shape } from '../../src/theme/material';
import { useKilometrNavigation } from './navigation';
import { IconButton, Pressable } from './layout';
import { useStrings } from './locale';
import { RouteLineBadge } from './ConnectionVisuals';
import { Icon, type IconName } from './icons';
import { useEntrance } from './Motion';
import brand from '../../assets/android-icon-monochrome.png';
import arrow from './assets/route-arrow.svg';

function Step({ time, second, before, after, end, node, children }: {
  time: string; second?: string; before?: string; after?: string; end?: boolean; node?: boolean; children: ReactNode;
}) {
  return (
    <View layout={{ flexDirection: 'row', gap: 8 }}>
      <View layout={{ width: 44, alignItems: 'flex-end', paddingTop: 1 }}>
        <Text fontSize={node ? 14 : 11.5} fontWeight="bold" numberOfLines={1}
          color={end ? scheme.primary : node ? scheme.onSurface : scheme.onSurfaceVariant}>{time}</Text>
        {second && <Text fontSize={11} color={scheme.onSurfaceVariant}>{second}</Text>}
      </View>
      <View layout={{ width: 16, alignItems: 'center' }}>
        <View layout={{ width: 3, height: node ? 5 : 10 }} style={{ background: before }} />
        {node && <View layout={{ width: 10, height: 10, borderWidth: 2.5 }}
          style={{ background: end ? scheme.primary : scheme.surfaceContainerLow, cornerRadius: 5,
            borderColor: end ? scheme.primary : before && after ? scheme.onSurfaceVariant : after }} />}
        <View layout={{ flex: 1, width: 3 }} style={{ background: after }} />
      </View>
      <View layout={{ flex: 1, gap: 4, paddingBottom: end ? 0 : 9 }}>{children}</View>
    </View>
  );
}

function JourneyCard({ journey }: { journey: SharedConnection }) {
  const { share: s, city } = useStrings();
  const { date, arrivalDay, totalMin, transitLegs, allWalk, transfersLabel, leadingWalk, trailingWalk,
    steps, showDetailedSteps, totalWalkM } = journeyCardModel(journey, s);
  const first = steps[0];
  const last = steps.at(-1);
  const start = showDetailedSteps ? first.leg : journey;
  const finish = showDetailedSteps && last ? last.leg : journey;
  const walk = (meters?: number) => meters ? s.walkDistance(meters) : s.walk;
  return (
    <View layout={{ padding: 18, gap: 14, borderWidth: 1 }}
      style={{ background: scheme.surfaceContainer, borderColor: scheme.outlineVariant, cornerRadius: 28 }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View layout={{ width: 24, height: 24, alignItems: 'center', justifyContent: 'center' }}
          style={{ background: scheme.primary, cornerRadius: 6 }}>
          <Image image={brand} layout={{ width: 24, height: 24 }} style={{ tintColor: scheme.onPrimary }} />
        </View>
        <Text fontSize={15} fontWeight="bold" color={scheme.onSurface} layout={{ flex: 1 }}>{s.brand}</Text>
        <Text fontSize={11} fontWeight="semibold" numberOfLines={1} layout={{ flexShrink: 1, paddingHorizontal: 10, paddingVertical: 5 }}
          style={{ background: scheme.surfaceContainerHigh, cornerRadius: 14 }}
          color={scheme.onSurfaceVariant}>{city.name(journey.city)} · {date}</Text>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View layout={{ flexDirection: 'row', gap: 5, paddingHorizontal: 12, paddingVertical: 6, alignItems: 'center' }}
          style={{ background: scheme.secondaryContainer, cornerRadius: 16 }}>
          <Icon name="schedule" size={13} color={scheme.onSecondaryContainer} />
          <Text fontSize={12} fontWeight="bold" color={scheme.onSecondaryContainer}>{s.duration(totalMin)}</Text>
        </View>
        <Text fontSize={11} fontWeight="bold" layout={{ paddingHorizontal: 10, paddingVertical: 6 }}
          style={{ background: scheme.surfaceContainerLow, cornerRadius: 16 }} color={scheme.onSurfaceVariant}>{transfersLabel}</Text>
      </View>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View layout={{ flexShrink: 1 }}>
          <Text fontSize={11} fontWeight="bold" color={scheme.onSurfaceVariant}>{s.departure.toUpperCase()}</Text>
          <Text fontSize={36} lineHeight={42} fontWeight="bold" color={scheme.onSurface}>{formatShareTime(journey.departure)}</Text>
        </View>
        <Image image={arrow} layout={{ width: 30, height: 20, marginTop: 14 }} style={{ tintColor: scheme.primary }} />
        <View layout={{ flexShrink: 1, alignItems: 'flex-end' }}>
          <Text fontSize={11} fontWeight="bold" color={scheme.primary}>{s.arrival.toUpperCase()}</Text>
          <Text fontSize={36} lineHeight={42} fontWeight="bold" color={scheme.primary}>{formatShareTime(journey.arrival)}</Text>
          {arrivalDay > 0 && <Text fontSize={11} color={scheme.primary}>{s.dayLater(arrivalDay)}</Text>}
        </View>
      </View>
      <View layout={{ flexDirection: 'row', gap: 4 }}>
        {journey.legs.map((leg, index) => <View key={index} layout={{ flex: Math.max(1, leg.arrival - leg.departure), height: 6 }}
          style={{ cornerRadius: 3, background: leg.mode === 'walk' ? scheme.surfaceContainerHighest
            : resolveLineBadgeIdentity({ mode: leg.mode, line: leg.line, cityId: journey.city, compact: true }).bg }} />)}
      </View>
      <View layout={{ paddingHorizontal: 14, paddingVertical: 16, borderWidth: 0.5 }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: 20, borderColor: scheme.outlineVariant }}>
        {showDetailedSteps && leadingWalk && <Step time={s.duration(Math.max(1, leadingWalk.arrival - leadingWalk.departure))}
          after={scheme.outlineVariant}>
          <View layout={{ flexDirection: 'row', gap: 4 }}>
            <Icon name="directions-walk" size={14} />
            <Text fontSize={12} numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
              {walk(leadingWalk.walk)} · {journey.from}
            </Text>
          </View>
        </Step>}
        <Step node time={formatShareTime(start.departure)} after={showDetailedSteps ? first.railColor : scheme.outlineVariant}
          before={leadingWalk && showDetailedSteps ? scheme.outlineVariant : undefined}>
          <Text fontSize={14} lineHeight={18} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>{start.from}</Text>
          {showDetailedSteps && first.platformText && <Text fontSize={11} fontWeight="bold" color={scheme.onSecondaryContainer}
            layout={{ alignSelf: 'flex-start', paddingHorizontal: 7, paddingVertical: 3 }}
            style={{ background: scheme.secondaryContainer, cornerRadius: 6 }}>{first.platformText}</Text>}
        </Step>
        {showDetailedSteps ? steps.map(({ leg, durationMin, railColor, transferAfter }, index) => (
          <Fragment key={index}>
            <Step time={s.duration(durationMin)} before={railColor} after={railColor}>
              <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <RouteLineBadge leg={leg} compact cityId={journey.city} />
                <Text fontSize={12.5} fontWeight="semibold" layout={{ flex: 1 }} numberOfLines={1}
                  color={scheme.onSurfaceVariant}>{leg.direction || leg.to}</Text>
              </View>
            </Step>
            {transferAfter && <Step node time={transferAfter.arriveTime}
              second={transferAfter.departTime !== transferAfter.arriveTime ? transferAfter.departTime : undefined}
              before={railColor} after={steps[index + 1].railColor}>
              <Text fontSize={13} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>{transferAfter.stopName}</Text>
              <Text fontSize={11.5} numberOfLines={1} color={scheme.onSurfaceVariant}>
                {[s.transferLabel, transferAfter.waitMin ? s.duration(transferAfter.waitMin) : null,
                  transferAfter.walkM ? walk(transferAfter.walkM) : null, transferAfter.nextPlatformText].filter(Boolean).join(' · ')}
              </Text>
            </Step>}
          </Fragment>
        )) : <Step time={s.duration(totalMin)} before={scheme.outlineVariant} after={scheme.outlineVariant}>
          {allWalk ? <Text color={scheme.onSurfaceVariant}>{walk(totalWalkM)}</Text>
            : <View layout={{ flexDirection: 'row', gap: 5, flexWrap: 'wrap' }}>
              {transitLegs.map((leg, index) => <RouteLineBadge key={index} leg={leg} compact cityId={journey.city} />)}
            </View>}
        </Step>}
        <Step node end time={formatShareTime(finish.arrival)} before={showDetailedSteps ? last?.railColor : scheme.outlineVariant}>
          <Text fontSize={14} lineHeight={18} fontWeight="bold" numberOfLines={2} color={scheme.onSurface}>{finish.to}</Text>
          {showDetailedSteps && trailingWalk && <Text fontSize={12} color={scheme.onSurfaceVariant}>
            {walk(trailingWalk.walk)} · {s.duration(Math.max(1, trailingWalk.arrival - trailingWalk.departure))} · {journey.to}
          </Text>}
        </Step>
      </View>
      <Text fontSize={11} fontWeight="semibold" textAlign="end" color={scheme.onSurfaceVariant}>{shareDomain}</Text>
    </View>
  );
}

function ShareAction({ icon, title, primary, disabled, onPress }: {
  icon: IconName; title: string; primary?: boolean; disabled: boolean; onPress: () => void;
}) {
  const color = primary ? scheme.onPrimary : scheme.onSecondaryContainer;
  return (
    <Pressable label={title} disabled={disabled} onPress={onPress}
      layout={{ flex: primary ? undefined : 1, minHeight: primary ? 50 : 46,
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, paddingHorizontal: 10 }}
      style={{ background: primary ? scheme.primary : scheme.secondaryContainer, cornerRadius: shape.full, opacity: disabled ? 0.55 : 1 }}>
      <Icon name={icon} size={19} color={color} />
      <Text fontSize={14} fontWeight="bold" layout={{ flexShrink: 1 }} textAlign="center" color={color}>{title}</Text>
    </Pressable>
  );
}

export function ShareSheet({ journey, onClose }: { journey: SharedConnection; onClose: () => void }) {
  const s = useStrings().share;
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const sheet = useEntrance(0, 420);
  const card = useRef<ViewRef>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const close = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);
  useEffect(() => {
    nav.setOptions({ onAndroidBackPress: close });
    return () => nav.setOptions({ onAndroidBackPress: undefined });
  }, [nav, close]);
  useEffect(() => {
    const handle = requestAnimationFrame(() => {
      try { setUrl(buildShareUrl(journey, getLocaleSync())); } catch { setError(s.error); }
    });
    return () => cancelAnimationFrame(handle);
  }, [journey, s]);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2400);
    return () => clearTimeout(timeout);
  }, [copied]);
  const pan = useMemo(() => {
    const gesture = new PanGestureRecognizer();
    gesture.onPan = (recognizer, view) => {
      const current = sheet.current;
      if (!current || busy) return;
      const dy = recognizer.translation(view).y;
      if (recognizer.state === GestureRecognizerState.Changed) current.setTranslation(0, Math.max(0, dy), 0);
      if (recognizer.state === GestureRecognizerState.Ended || recognizer.state === GestureRecognizerState.Cancelled) {
        if (recognizer.state === GestureRecognizerState.Ended && (dy > 96 || recognizer.velocity(view).y > 760)) close();
        else current.animateSpring(0.3, 0.9, () => { current.setTranslation(0, 0, 0); }).startAnimation();
      }
    };
    return gesture;
  }, [busy, close, sheet]);

  async function send(kind: 'link' | 'card' | 'both') {
    if (busy || !url || !card.current) return;
    setBusy(true);
    setError('');
    try {
      const message = shareMessage(journey, s) + '\n' + url;
      if (kind === 'link') await JourneyLinks.share(message);
      else {
        const png = await SystemPreferences.capturePng(card.current);
        const dir = OfflineFiles.cacheDirectory + 'graphics/';
        await OfflineFiles.mkdir(dir, true);
        const uri = dir + 'kilometr-' + Date.now() + '.png';
        await OfflineFiles.write(uri, png, false);
        await JourneyLinks.shareDocument(uri, 'image/png', kind === 'both' ? message : undefined);
      }
    } catch { setError(kind === 'card' ? s.saveError : s.error); }
    finally { setBusy(false); }
  }
  const link = url.replace(/^https:\/\//, '');
  return (
    <View layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'flex-end' }}>
      <Pressable label={s.close} onPress={close} layout={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: '#000000', opacity: 0.6 }} />
      <View ref={sheet} layout={{ height: '90%', maxHeight: '96%', marginTop: insets.top + 16,
        paddingBottom: insets.bottom, flexShrink: 1, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerLow, cornerRadius: 32, maskedCorners: ['topLeft', 'topRight'] }}>
        <View gestureRecognizers={[pan]} layout={{ alignItems: 'center', height: 24, justifyContent: 'center' }}>
          <View layout={{ height: 4, width: 36 }} style={{ background: scheme.outline, cornerRadius: 2 }} />
        </View>
        <View layout={{ paddingHorizontal: 20, paddingBottom: 14, flexDirection: 'row', gap: 12 }}>
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={20} fontWeight="bold" color={scheme.onSurface}>{s.title}</Text>
            <Text fontSize={12.5} lineHeight={18} color={scheme.onSurfaceVariant}>{s.subtitle}</Text>
          </View>
          <IconButton icon="close" label={s.close} onPress={close} />
        </View>
        <ScrollView layout={{ flex: 1 }} contentInsetAdjustmentBehavior="never">
          <ScrollViewContent layout={{ paddingHorizontal: 18, paddingBottom: 16, gap: 12 }}>
            <View ref={card}><JourneyCard journey={journey} /></View>
            <Text fontSize={12.5} lineHeight={18} color={scheme.onSurfaceVariant}>{s.nativeHint}</Text>
            <Text fontSize={12.5} lineHeight={18} color={scheme.onSurfaceVariant}>{s.privacy}</Text>
          </ScrollViewContent>
        </ScrollView>
        <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant }} />
        <View layout={{ paddingHorizontal: 18, paddingVertical: 14, gap: 10 }}>
          {error && <Text fontSize={13} color={scheme.error}>{error}</Text>}
          <Pressable label={copied ? s.copied : s.copy} disabled={!url} onPress={() => {
            try { JourneyLinks.copy(url); setCopied(true); } catch { setError(s.error); }
          }} layout={{ flexDirection: 'row', gap: 10, paddingLeft: 14, paddingRight: 8, minHeight: 46, alignItems: 'center' }}
            style={{ background: scheme.surfaceContainer, cornerRadius: 18 }}>
            <Icon name="link" size={16} color={scheme.primary} />
            <Text fontSize={12} numberOfLines={1} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>
              {link.length > 35 ? link.slice(0, 20) + '…' + link.slice(-14) : link}
            </Text>
            <View layout={{ flexDirection: 'row', gap: 5, paddingHorizontal: 11, paddingVertical: 9 }}
              style={{ background: copied ? scheme.successContainer : scheme.secondaryContainer, cornerRadius: 18 }}>
              <Icon name={copied ? 'check' : 'content-copy'} size={15} color={scheme.onSecondaryContainer} />
              <Text fontSize={11.5} fontWeight="bold" color={scheme.onSecondaryContainer}>{copied ? s.copied : s.copy}</Text>
            </View>
          </Pressable>
          <ShareAction primary icon="add-photo-alternate" title={busy ? s.preparing : s.imageAndLink} disabled={busy || !url}
            onPress={() => { void send('both'); }} />
          <View layout={{ flexDirection: 'row', gap: 10 }}>
            <ShareAction icon="download" title={s.download} disabled={busy || !url} onPress={() => { void send('card'); }} />
            <ShareAction icon="link" title={s.linkOnly} disabled={busy || !url} onPress={() => { void send('link'); }} />
          </View>
        </View>
      </View>
    </View>
  );
}
