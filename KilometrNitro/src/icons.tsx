import { Text } from 'nitro-ui-renderer';
import glyphs from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialIcons.json';
import materialIcons from '@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/MaterialIcons.ttf';
import { scheme } from '../../src/theme/scheme';
import type { LegMode, SavedPlaceIcon } from '../../src/types/models';

export type IconName = keyof typeof glyphs;

export function Icon({ name, size = 20, color = scheme.onSurfaceVariant }: {
  name: IconName;
  size?: number;
  color?: string;
}) {
  return (
    <Text font={materialIcons} fontSize={size} lineHeight={size} color={color} numberOfLines={1}
      textAlign="center" layout={{ width: size, height: size, flexShrink: 0 }}>
      {String.fromCodePoint(glyphs[name])}
    </Text>
  );
}

export const modeIcons: Record<LegMode, IconName> = {
  bus: 'directions-bus',
  trolleybus: 'directions-bus',
  tram: 'tram',
  train: 'train',
  subway: 'subway',
  cable: 'tram',
  walk: 'directions-walk',
};

const placeIcons: Partial<Record<SavedPlaceIcon, IconName>> = {
  home: 'home', work: 'work', school: 'school', train: 'train', tram: 'tram', bus: 'directions-bus',
  gym: 'fitness-center', park: 'park', shopping: 'shopping-cart', coffee: 'local-cafe',
  hospital: 'local-hospital', restaurant: 'restaurant', star: 'star', heart: 'favorite',
};

export function placeIcon(icon: SavedPlaceIcon): IconName {
  return placeIcons[icon] ?? 'location-on';
}
