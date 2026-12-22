import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useStrings } from '../i18n';
import { parseRailPlatformTrack } from '../services/platformLabel';
import { elev } from '../theme/tokens';

// Granat kolejowy inspirowany tablicami PKP PLK (RAL 5003), lekko rozjaśniony dla czytelności na ciemnym tle.
// Zapis rgb() chroni stałe barwy znaku przed przemalowaniem przez hook dynamicznego motywu.
const PKP_SIGN_BG = 'rgb(22, 70, 122)';
const PKP_SIGN_BORDER = 'rgba(186, 217, 255, 0.30)';
const PKP_SIGN_INK = 'rgb(255, 255, 255)';
const PKP_SIGN_LABEL = 'rgba(255, 255, 255, 0.94)';
const PKP_SIGN_DIVIDER = 'rgba(255, 255, 255, 0.90)';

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
    backgroundColor: PKP_SIGN_BG,
    borderWidth: 1,
    borderColor: PKP_SIGN_BORDER,
    borderRadius: 6,
    paddingVertical: 5,
    paddingLeft: 10,
    paddingRight: 12,
    ...elev.level1,
  },
  signCompact: {
    borderRadius: 5,
    paddingVertical: 4,
    paddingLeft: 8,
    paddingRight: 10,
  },
  numCol: {
    minWidth: 22,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  numColCompact: {
    minWidth: 18,
    gap: 1,
  },
  numText: {
    fontSize: 16.5,
    lineHeight: 20,
    fontWeight: '800',
    letterSpacing: -0.3,
    color: PKP_SIGN_INK,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  numTextCompact: {
    fontSize: 13.5,
    lineHeight: 16,
    letterSpacing: -0.2,
  },
  divider: {
    width: 1.5,
    borderRadius: 1,
    backgroundColor: PKP_SIGN_DIVIDER,
    marginHorizontal: 8,
    marginVertical: 1,
  },
  dividerCompact: {
    width: 1.25,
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
    lineHeight: 20,
    fontWeight: '600',
    letterSpacing: -0.1,
    color: PKP_SIGN_LABEL,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  labelTextCompact: {
    fontSize: 11,
    lineHeight: 16,
    letterSpacing: -0.05,
  },
});
