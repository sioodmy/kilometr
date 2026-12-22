import { Text, View } from 'nitro-ui-renderer';
import { parseRailPlatformTrack } from '../../src/services/platformLabel';
import { useStrings } from './locale';

// Granat kolejowy inspirowany tablicami PKP PLK (RAL 5003), lekko rozjaśniony dla czytelności na ciemnym tle.
const PKP_SIGN_BG = 'rgb(22, 70, 122)';
const PKP_SIGN_BORDER = 'rgba(186, 217, 255, 0.30)';
const PKP_SIGN_INK = 'rgb(255, 255, 255)';
const PKP_SIGN_LABEL = 'rgba(255, 255, 255, 0.94)';
const PKP_SIGN_DIVIDER = 'rgba(255, 255, 255, 0.90)';

export function RailPlatformSign({
  platform,
  track,
  size = 'default',
}: {
  platform?: string | null;
  track?: string | null;
  size?: 'default' | 'compact';
}) {
  const s = useStrings();
  const parsed = parseRailPlatformTrack(platform, track);
  if (!parsed) return null;

  const compact = size === 'compact';
  const numFontSize = compact ? 13.5 : 16.5;
  const labelFontSize = compact ? 11 : 13;
  const rowLineHeight = compact ? 16 : 20;
  const rowGap = compact ? 1 : 2;

  return (
    <View
      layout={{
        flexDirection: 'row',
        alignItems: 'stretch',
        alignSelf: 'flex-start',
        borderWidth: 1,
        paddingVertical: compact ? 4 : 5,
        paddingLeft: compact ? 8 : 10,
        paddingRight: compact ? 10 : 12,
      }}
      style={{
        background: PKP_SIGN_BG,
        borderColor: PKP_SIGN_BORDER,
        cornerRadius: compact ? 5 : 6,
        cornerCurve: 'continuous',
      }}
    >
      <View
        layout={{
          minWidth: compact ? 18 : 22,
          alignItems: 'center',
          justifyContent: 'center',
          gap: rowGap,
        }}
      >
        {parsed.platform ? (
          <Text
            fontSize={numFontSize}
            lineHeight={rowLineHeight}
            fontWeight="bold"
            textAlign="center"
            numberOfLines={1}
            color={PKP_SIGN_INK}
          >
            {parsed.platform}
          </Text>
        ) : null}
        {parsed.track ? (
          <Text
            fontSize={numFontSize}
            lineHeight={rowLineHeight}
            fontWeight="bold"
            textAlign="center"
            numberOfLines={1}
            color={PKP_SIGN_INK}
          >
            {parsed.track}
          </Text>
        ) : null}
      </View>

      <View
        layout={{
          width: compact ? 1.25 : 1.5,
          marginHorizontal: compact ? 6 : 8,
          marginVertical: 1,
        }}
        style={{
          background: PKP_SIGN_DIVIDER,
          cornerRadius: 1,
        }}
      />

      <View
        layout={{
          alignItems: 'flex-start',
          justifyContent: 'center',
          gap: rowGap,
        }}
      >
        {parsed.platform ? (
          <Text
            fontSize={labelFontSize}
            lineHeight={rowLineHeight}
            fontWeight="semibold"
            numberOfLines={1}
            color={PKP_SIGN_LABEL}
          >
            {s.leg.railPlatformWord}
          </Text>
        ) : null}
        {parsed.track ? (
          <Text
            fontSize={labelFontSize}
            lineHeight={rowLineHeight}
            fontWeight="semibold"
            numberOfLines={1}
            color={PKP_SIGN_LABEL}
          >
            {s.leg.railTrackWord}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
