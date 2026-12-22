import { Text } from 'nitro-ui-renderer';
import glyphs from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialIcons.json';
import materialIcons from '@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/MaterialIcons.ttf';
import { placeIconTone } from '../../src/services/placeIcons';
import { scheme } from '../../src/theme/scheme';
import { suggestionCategory } from '../../src/theme/suggestionCategories';
import type { LegMode, SavedPlaceIcon, Suggestion } from '../../src/types/models';

export type IconName = keyof typeof glyphs;

const suggestionCategoryIcons = {
  Beer: 'sports-bar',
  Briefcase: 'work',
  Church: 'church',
  Coffee: 'local-cafe',
  Dumbbell: 'fitness-center',
  Film: 'theaters',
  Fuel: 'local-gas-station',
  GraduationCap: 'school',
  Hotel: 'hotel',
  Landmark: 'account-balance',
  Mountain: 'terrain',
  Pill: 'medication',
  Train: 'train',
  Utensils: 'restaurant',
} as const satisfies Record<string, IconName>;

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
  bike: 'directions-bike',
  walk: 'directions-walk',
};

const placeIcons: Record<SavedPlaceIcon, IconName> = {
  home: 'home', work: 'work', school: 'school', university: 'account-balance', gym: 'fitness-center',
  star: 'star', heart: 'favorite', coffee: 'local-cafe', shopping: 'shopping-bag', train: 'train',
  mapPin: 'place', plus: 'add', restaurant: 'restaurant', pharmacy: 'medication', park: 'forest',
  cinema: 'theaters', culture: 'account-balance', library: 'local-library', friends: 'people', church: 'church',
  car: 'directions-car', bike: 'directions-bike', plane: 'flight', market: 'storefront', tram: 'tram',
  bus: 'directions-bus', fuel: 'local-gas-station', ship: 'directions-boat', compass: 'explore',
  pizza: 'local-pizza', sandwich: 'lunch-dining', beer: 'sports-bar', wine: 'wine-bar', cart: 'shopping-cart',
  hospital: 'local-hospital', doctor: 'medical-services', scissors: 'content-cut', sparkles: 'auto-awesome',
  theater: 'theater-comedy', music: 'music-note', ticket: 'confirmation-number', gamepad: 'sports-esports',
  mountain: 'terrain', tent: 'cottage', trophy: 'emoji-events', swimming: 'waves', baby: 'child-care',
  pet: 'pets', hotel: 'hotel', bank: 'credit-card', post: 'inventory-2', laptop: 'laptop',
};

export function placeIcon(icon: SavedPlaceIcon): IconName {
  return placeIcons[icon] ?? placeIcons.mapPin;
}

export function suggestionIconMeta(
  item: Pick<Suggestion, 'id' | 'kind' | 'category' | 'savedIcon'>,
): { icon: IconName; bg: string; fg: string } {
  if (item.id === '__gps') return { icon: 'my-location', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
  if (item.savedIcon) {
    const tone = placeIconTone(item.savedIcon);
    return { icon: placeIcon(item.savedIcon), bg: scheme[tone.bg], fg: scheme[tone.fg] };
  }
  const key = item.category || item.kind;
  const category = suggestionCategory(key);
  if (category) return { bg: category.bg, fg: category.fg, icon: suggestionCategoryIcons[category.icon] };
  if (key === 'shop') return { icon: 'storefront', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
  if (key === 'stop') return { icon: 'directions-bus', bg: scheme.secondaryContainer, fg: scheme.onSecondaryContainer };
  if (key === 'history') return { icon: 'history', bg: scheme.surfaceContainerHigh, fg: scheme.onSurfaceVariant };
  if (key === 'address') return { icon: 'place', bg: scheme.tertiaryContainer, fg: scheme.onTertiaryContainer };
  return { icon: 'shopping-bag', bg: scheme.primaryContainer, fg: scheme.onPrimaryContainer };
}
