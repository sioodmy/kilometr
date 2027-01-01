import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { AltRoute, BusFront, CableCar, DirectionsBike, TrainFront, TramFront } from './icons';
import { DirectionsWalk } from './DirectionsWalk';
import { scheme, shape, type } from '../theme/tokens';
import type { Leg, LegMode } from '../types/models';
import { resolveLineBadgeIdentity } from '../services/lineIdentity';
import { getActiveCityIdSync, useActiveCityId } from '../services/cityStore';
import { inferRailAgency, railBadgeLine } from '../services/railIdentity';
import { RailIcon, isRailAgency } from './RailIcon';

// Kolor i typ linii żyją w serwisie: korzysta z nich również silnik
// powiadomień, a serwis nie może importować komponentu.
;

export function resolveLegBadgeColors({
  leg,
  mode,
  line,
  compact,
  cityId = getActiveCityIdSync(),
}: {
  leg?: Leg;
  mode?: LegMode;
  line?: string;
  compact?: boolean;
  cityId?: string;
}): { bg: string; fg: string } {
  const resolvedMode = leg?.mode ?? mode;
  const displayLine = leg ? railBadgeLine(leg) : line;
  const { bg, fg } = resolveLineBadgeIdentity({
    mode: resolvedMode,
    line: displayLine,
    compact,
    cityId,
    railAgencyOverride: leg ? inferRailAgency(leg, cityId) : undefined,
    railColorOverride: leg?.railColor,
    bikeColorOverride: leg?.bikeSystemColor,
  });
  return { bg, fg };
}

export const LineBadge = memo(function LineBadge({
  mode,
  line,
  leg,
  compact,
  active,
  maxWidth,
  size = 'medium',
}: {
  mode?: LegMode;
  line?: string;
  leg?: Leg;
  compact?: boolean;
  active?: boolean;
  maxWidth?: number;
  size?: 'small' | 'medium' | 'large';
}) {
  // Miasto tylko dla heurystyki numerów, gdy brak trybu (np. badge newsów).
  const cityId = useActiveCityId();
  const inputMode = leg?.mode ?? mode;
  const displayLine = leg ? railBadgeLine(leg) : line;
  const {
    bg,
    fg,
    resolvedMode: resolved,
    normalizedLine,
    railAgency,
  } = resolveLineBadgeIdentity({
    mode: inputMode,
    line: displayLine,
    compact,
    cityId,
    railAgencyOverride: leg ? inferRailAgency(leg, cityId) : undefined,
    railColorOverride: leg?.railColor,
    bikeColorOverride: leg?.bikeSystemColor,
  });
  if (resolved === 'walk') {
    return (
      <View
        style={[
          styles.badge,
          styles.walk,
          compact && styles.compactWalk,
          active && styles.walkActive,
        ]}
      >
        <DirectionsWalk
          size={compact ? 13 : 16}
          color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}
        />
      </View>
    );
  }

  // Przewoźnik kolejowy jedzie własną ikoną zamiast glifu pociągu; barwa
  // dopasowana do brandingu przewoźnika lub z tablicy zbiorkom.live.
  // Zestaw ikon nie ma osobnego glifu trolejbusu ani metra, więc trolejbus
  // jedzie ikoną autobusu na własnym zielonym tle, a metro ikoną pociągu
  // na barwie linii ze schematu (M1/M2): kolor niesie tożsamość.
  const Icon =
    resolved === 'bike'
      ? DirectionsBike
      : resolved === 'cable'
        ? CableCar
        : resolved === 'train' || resolved === 'subway'
          ? TrainFront
          : resolved === 'tram'
            ? TramFront
            : BusFront;

  const charCount = (normalizedLine || '').length;
  const small = size === 'small';
  const isSmallText = (compact || small) && charCount >= 4;
  const isTinyText = (compact || small) && charCount >= 6;
  const large = size === 'large' && !compact && !small;

  const iconSize = small ? 9.5 : compact ? 11 : large ? 18 : 13;

  return (
    <View
      style={[
        styles.badge,
        large && styles.large,
        compact && styles.compact,
        small && styles.smallBadge,
        maxWidth != null && { maxWidth },
        { backgroundColor: bg },
      ]}
    >
      {railAgency && isRailAgency(railAgency) ? (
        <RailIcon agency={railAgency} size={iconSize} color={fg} />
      ) : (
        <Icon size={iconSize} color={fg} />
      )}
      <Text
        style={[
          styles.text,
          large && styles.largeText,
          compact && styles.compactText,
          small && styles.smallBadgeText,
          isSmallText && styles.smallText,
          isTinyText && styles.tinyText,
          small && isSmallText && styles.smallBadgeNarrowText,
          { color: fg },
        ]}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {normalizedLine}
      </Text>
      {leg?.detour ? (
        <AltRoute
          size={Math.max(9, iconSize - 1)}
          color={fg}
          style={{ opacity: 0.85 }}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: shape.small,
    minWidth: 38,
    minHeight: 28,
    justifyContent: 'center',
  },
  walk: { backgroundColor: scheme.surfaceContainerHighest, minWidth: 28 },
  compactWalk: { minWidth: 24, paddingHorizontal: 4, minHeight: 26 },
  walkActive: { backgroundColor: scheme.secondaryContainer },
  compact: { paddingHorizontal: 5, minWidth: 28, minHeight: 26, gap: 3 },
  smallBadge: {
    paddingHorizontal: 4.5,
    paddingVertical: 2,
    borderRadius: 6,
    minWidth: 23,
    minHeight: 20,
    gap: 2.5,
  },
  text: { ...type.labelLarge, fontWeight: '700', flexShrink: 1 },
  large: {
    minWidth: 64,
    minHeight: 40,
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: shape.medium,
    gap: 6,
  },
  largeText: {
    fontSize: 20,
    lineHeight: 24,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    flexShrink: 1,
  },
  compactText: { fontSize: 12, lineHeight: 14, fontWeight: '700' },
  smallBadgeText: { fontSize: 10.5, lineHeight: 12, fontWeight: '700' },
  smallBadgeNarrowText: { fontSize: 9.5, lineHeight: 11, letterSpacing: -0.3 },
  smallText: { fontSize: 11, lineHeight: 13, letterSpacing: -0.3 },
  tinyText: { fontSize: 10, lineHeight: 12, letterSpacing: -0.5 },
});
