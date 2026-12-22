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
  const numFontSize = compact ? 14 : 18;
  const labelFontSize = compact ? 11 : 13;
  const rowLineHeight = compact ? 18 : 22;
  const segmentGap = compact ? 4 : 5;

  return (
    <View
      layout={{
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        borderWidth: 1,
        paddingVertical: compact ? 4 : 5,
        paddingHorizontal: compact ? 8 : 11,
      }}
      style={{
        background: railSign.background,
        borderColor: railSign.border,
        cornerRadius: compact ? shape.small : shape.medium,
        cornerCurve: 'continuous',
      }}
    >
      {parsed.platform ? (
        <View
          layout={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: segmentGap,
          }}
        >
          <Text
            fontSize={labelFontSize}
            lineHeight={rowLineHeight}
            fontWeight="semibold"
            numberOfLines={1}
            color={railSign.text}
          >
            {s.leg.railPlatformWord}
          </Text>
          <Text
            fontSize={numFontSize}
            lineHeight={rowLineHeight}
            fontWeight="bold"
            numberOfLines={1}
            color={railSign.text}
          >
            {parsed.platform}
          </Text>
        </View>
      ) : null}

      {parsed.platform && parsed.track ? (
        <View
          layout={{
            width: 1,
            height: compact ? 14 : 18,
            marginHorizontal: compact ? 7 : 10,
          }}
          style={{
            background: railSign.separator,
            cornerRadius: 1,
          }}
        />
      ) : null}

      {parsed.track ? (
        <View
          layout={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: segmentGap,
          }}
        >
          <Text
            fontSize={labelFontSize}
            lineHeight={rowLineHeight}
            fontWeight="semibold"
            numberOfLines={1}
            color={railSign.text}
          >
            {s.leg.railTrackWord}
          </Text>
          <Text
            fontSize={numFontSize}
            lineHeight={rowLineHeight}
            fontWeight="bold"
            numberOfLines={1}
            color={railSign.text}
          >
            {parsed.track}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
