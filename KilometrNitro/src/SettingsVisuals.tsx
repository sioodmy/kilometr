import { Fragment } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Icon, type IconName } from './icons';
import { Pressable } from './layout';

type SettingsRow = { icon: IconName; title: string; detail?: string; onPress: () => void };

export function SettingsGroup({ rows }: { rows: SettingsRow[] }) {
  return (
    <View layout={{ padding: 6 }} style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
      {rows.map(({ icon, title, detail, onPress }, index) => (
        <Fragment key={title}>
          {index > 0 && <View layout={{ height: 0.5, marginLeft: 58, marginRight: 14 }}
            style={{ background: scheme.outlineVariant }} />}
          <Pressable label={detail ? `${title}. ${detail}` : title} onPress={onPress}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, minHeight: 84 }}>
            <View layout={{ width: 32, alignItems: 'center' }}>
              <Icon name={icon} size={22} color={scheme.primary} />
            </View>
            <SettingsText title={title} detail={detail} />
            <Icon name="chevron-right" size={18} />
          </Pressable>
        </Fragment>
      ))}
    </View>
  );
}
export function SupportCard({ title, detail, onPress }: Omit<SettingsRow, 'icon'>) {
  return (
    <Pressable label={title} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20, paddingVertical: 18, minHeight: 76 }}
      style={{ background: scheme.tertiaryContainer, cornerRadius: shape.extraLarge }}>
      <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: scheme.tertiary, cornerRadius: shape.full }}>
        <Icon name="favorite" color={scheme.onTertiary} />
      </View>
      <SettingsText title={title} detail={detail} color={scheme.onTertiaryContainer} support />
      <Icon name="open-in-new" size={18} color={scheme.onTertiaryContainer} />
    </Pressable>
  );
}

function SettingsText({ title, detail, color, support = false }: Pick<SettingsRow, 'title' | 'detail'> & { color?: string; support?: boolean }) {
  return (
    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text fontSize={(support ? type.titleMedium : type.bodyLarge).fontSize}
        fontWeight={support ? 'semibold' : 'medium'} color={color ?? scheme.onSurface}>{title}</Text>
      {detail && <Text fontSize={type.bodySmall.fontSize} lineHeight={19} color={color ?? scheme.onSurfaceVariant}>{detail}</Text>}
    </View>
  );
}

export function SwatchOption({ title, colors, selected, onPress }: {
  title: string;
  colors: readonly [string, string, string];
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable label={title} selected={selected} onPress={onPress}
      layout={{ minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, borderWidth: 0.5 }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
        borderColor: scheme.outlineVariant, cornerRadius: shape.large }}>
      <View layout={{ flexDirection: 'row', gap: 2 }}>
        {colors.map((color, index) => (
          <View key={index} layout={{ width: 14, height: 22 }} style={{ background: color, cornerRadius: 5 }} />
        ))}
      </View>
      <Text fontSize={type.bodyLarge.fontSize} color={selected ? scheme.onPrimaryContainer : scheme.onSurface}
        layout={{ flex: 1 }}>{title}</Text>
      {selected && <Icon name="check" color={scheme.onPrimaryContainer} />}
    </Pressable>
  );
}
