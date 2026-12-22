import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useStrings } from '../i18n';
import { parseRailPlatformTrack } from '../services/platformLabel';
import { elev } from '../theme/tokens';

// Autentyczny granat kolejowy z systemu informacji pasażerskiej PKP PLK (RAL 5003).
// Zapis rgb() chroni stałe barwy znaku przed przemalowaniem przez hook dynamicznego motywu.
const PKP_SIGN_BG = 'rgb(20, 63, 112)';
const PKP_SIGN_BORDER = 'rgba(186, 217, 255, 0.28)';
const PKP_SIGN_INK = 'rgb(255, 255, 255)';
const PKP_SIGN_LABEL = 'rgba(255, 255, 255, 0.94)';
const PKP_SIGN_DIVIDER = 'rgba(255, 255, 255, 0.88)';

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
    paddingLeft: 9,
    paddingRight: 12,
    ...elev.level1,
  },
  signCompact: {
    borderRadius: 5,
    paddingVertical: 4,
    paddingLeft: 7,
    paddingRight: 10,
  },
  numCol: {
    minWidth: 20,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  numColCompact: {
    minWidth: 16,
    gap: 1,
  },
  numText: {
    fontSize: 15,
    lineHeight: 18,
    fontWeight: '800',
    letterSpacing: -0.3,
    color: PKP_SIGN_INK,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  numTextCompact: {
    fontSize: 12.5,
    lineHeight: 15,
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
    fontSize: 12.5,
    lineHeight: 18,
    fontWeight: '600',
    letterSpacing: -0.1,
    color: PKP_SIGN_LABEL,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  labelTextCompact: {
    fontSize: 10.5,
    lineHeight: 15,
    letterSpacing: -0.05,
  },
});
