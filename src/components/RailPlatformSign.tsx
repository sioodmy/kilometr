import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useStrings } from '../i18n';
import { parseRailPlatformTrack } from '../services/platformLabel';
import { railSign, shape } from '../theme/material';

interface RailPlatformSignProps {
  platform?: string | null;
  track?: string | null;
  size?: 'default' | 'compact';
}

/**
 * Granatowo-biała tablica peronu i toru inspirowana oznakowaniem dworców PKP PLK:
 * peron i tor ułożone poziomo obok siebie z pionowym separatorem pośrodku.
 */
export const RailPlatformSign = memo(function RailPlatformSign({
  platform,
  track,
  size = 'default',
}: RailPlatformSignProps) {
  const t = useStrings();
  const parsed = parseRailPlatformTrack(platform, track);
  if (!parsed) return null;

  const isCompact = size === 'compact';
  const a11yLabel =
    parsed.platform && parsed.track
      ? t.leg.platformPeronTrack(parsed.platform, parsed.track)
      : parsed.platform
        ? t.leg.platformPeron(parsed.platform)
        : t.leg.platformTrack(parsed.track!);

  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={a11yLabel}
      style={[s.sign, isCompact && s.signCompact]}
    >
      {parsed.platform ? (
        <View style={[s.segment, isCompact && s.segmentCompact]}>
          <Text style={[s.labelText, isCompact && s.labelTextCompact]} numberOfLines={1}>
            {t.leg.railPlatformWord}
          </Text>
          <Text style={[s.numText, isCompact && s.numTextCompact]} numberOfLines={1}>
            {parsed.platform}
          </Text>
        </View>
      ) : null}

      {parsed.platform && parsed.track ? (
        <View style={[s.divider, isCompact && s.dividerCompact]} />
      ) : null}

      {parsed.track ? (
        <View style={[s.segment, isCompact && s.segmentCompact]}>
          <Text style={[s.labelText, isCompact && s.labelTextCompact]} numberOfLines={1}>
            {t.leg.railTrackWord}
          </Text>
          <Text style={[s.numText, isCompact && s.numTextCompact]} numberOfLines={1}>
            {parsed.track}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const s = StyleSheet.create({
  sign: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: railSign.background,
    borderWidth: 1,
    borderColor: railSign.border,
    borderRadius: shape.medium,
    paddingVertical: 5,
    paddingHorizontal: 11,
  },
  signCompact: {
    borderRadius: shape.small,
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  segment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  segmentCompact: {
    gap: 4,
  },
  numText: {
    fontSize: 18,
    lineHeight: 22,
    fontWeight: '800',
    letterSpacing: -0.3,
    color: railSign.text,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  numTextCompact: {
    fontSize: 14,
    lineHeight: 18,
    letterSpacing: -0.2,
  },
  divider: {
    width: 1,
    height: 18,
    borderRadius: 1,
    backgroundColor: railSign.separator,
    marginHorizontal: 10,
  },
  dividerCompact: {
    height: 14,
    marginHorizontal: 7,
  },
  labelText: {
    fontSize: 13,
    lineHeight: 22,
    fontWeight: '600',
    letterSpacing: -0.1,
    color: railSign.text,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  labelTextCompact: {
    fontSize: 11,
    lineHeight: 18,
    letterSpacing: -0.05,
  },
});
