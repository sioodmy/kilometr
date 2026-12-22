import { Text, View } from 'nitro-ui-renderer';
import { parseRailPlatformTrack } from '../../src/services/platformLabel';
import { railSign, shape } from '../../src/theme/material';
import { useStrings } from './locale';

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
  const numFontSize = compact ? 15 : 20;
  const labelFontSize = compact ? 11 : 13;
  const rowLineHeight = compact ? 18 : 23;
  const rowGap = compact ? 1 : 2;

  return (
    <View
      layout={{
        flexDirection: 'row',
        alignItems: 'stretch',
        alignSelf: 'flex-start',
        borderWidth: 1,
        paddingVertical: compact ? 4 : 6,
        paddingLeft: compact ? 8 : 11,
        paddingRight: compact ? 10 : 13,
      }}
      style={{
        background: railSign.background,
        borderColor: railSign.border,
        cornerRadius: compact ? shape.small : shape.medium,
        cornerCurve: 'continuous',
      }}
    >
      <View
        layout={{
          minWidth: compact ? 19 : 25,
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
            color={railSign.text}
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
            color={railSign.text}
          >
            {parsed.track}
          </Text>
        ) : null}
      </View>

      <View
        layout={{
          width: 1,
          marginHorizontal: compact ? 6 : 8,
          marginVertical: 1,
        }}
        style={{
          background: railSign.separator,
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
            color={railSign.text}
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
            color={railSign.text}
          >
            {s.leg.railTrackWord}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
