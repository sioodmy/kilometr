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
 * kolumna numerów po lewej, ciągła biała kreska w środku, etykiety po prawej.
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
      <View style={[s.numCol, isCompact && s.numColCompact]}>
        {parsed.platform ? (
          <Text style={[s.numText, isCompact && s.numTextCompact]} numberOfLines={1}>
            {parsed.platform}
          </Text>
        ) : null}
        {parsed.track ? (
          <Text style={[s.numText, isCompact && s.numTextCompact]} numberOfLines={1}>
            {parsed.track}
          </Text>
        ) : null}
      </View>

      <View style={[s.divider, isCompact && s.dividerCompact]} />

      <View style={[s.labelCol, isCompact && s.labelColCompact]}>
        {parsed.platform ? (
          <Text style={[s.labelText, isCompact && s.labelTextCompact]} numberOfLines={1}>
            {t.leg.railPlatformWord}
          </Text>
        ) : null}
        {parsed.track ? (
          <Text style={[s.labelText, isCompact && s.labelTextCompact]} numberOfLines={1}>
            {t.leg.railTrackWord}
          </Text>
        ) : null}
      </View>
    </View>
  );
});

const s = StyleSheet.create({
  sign: {
    flexDirection: 'row',
    alignItems: 'stretch',
    alignSelf: 'flex-start',
    backgroundColor: railSign.background,
    borderWidth: 1,
    borderColor: railSign.border,
    borderRadius: shape.medium,
    paddingVertical: 6,
    paddingLeft: 11,
    paddingRight: 13,
  },
  signCompact: {
    borderRadius: shape.small,
    paddingVertical: 4,
    paddingLeft: 8,
    paddingRight: 10,
  },
  numCol: {
    minWidth: 25,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  numColCompact: {
    minWidth: 19,
    gap: 1,
  },
  numText: {
    fontSize: 20,
    lineHeight: 23,
    fontWeight: '800',
    letterSpacing: -0.3,
    color: railSign.text,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  numTextCompact: {
    fontSize: 15,
    lineHeight: 18,
    letterSpacing: -0.2,
  },
  divider: {
    width: 1,
    borderRadius: 1,
    backgroundColor: railSign.separator,
    marginHorizontal: 8,
    marginVertical: 1,
  },
  dividerCompact: {
    marginHorizontal: 6,
    marginVertical: 1,
  },
  labelCol: {
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 2,
  },
  labelColCompact: {
    gap: 1,
  },
  labelText: {
    fontSize: 13,
    lineHeight: 23,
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
