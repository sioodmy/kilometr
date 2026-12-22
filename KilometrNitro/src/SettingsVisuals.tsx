import { Fragment } from 'react';
import { Platform } from 'nitro-ui-core';
import { ScrollView, ScrollViewContent, Text, View } from 'nitro-ui-renderer';
import { LANGUAGE_OPTIONS } from '../../src/i18n/locale';
import {
  getThemePresets,
  getWallpaperScheme,
  setThemeSetting,
  THEME_SEEDS,
  useThemeSetting,
} from '../../src/theme/personalization';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Icon, type IconName } from './icons';
import { Pressable } from './layout';
import { selectLocale, useSelectedLocale, useStrings } from './locale';
import { haptic } from './Motion';

type SettingsRow = { icon: IconName; title: string; detail?: string; onPress: () => void };

export function SettingsGroup({ rows }: { rows: SettingsRow[] }) {
  return (
    <View layout={{ padding: 4 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 24, cornerCurve: 'continuous' }}>
      {rows.map(({ icon, title, detail, onPress }, index) => (
        <Fragment key={title}>
          {index > 0 && (
            <View layout={{ height: 0.5, marginLeft: 54, marginRight: 14 }}
              style={{ background: scheme.outlineVariant, opacity: 0.45 }} />
          )}
          <Pressable label={detail ? `${title}. ${detail}` : title} onPress={onPress}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12, minHeight: 62 }}>
            <View layout={{ width: 28, alignItems: 'center' }}>
              <Icon name={icon} size={21} color={scheme.primary} />
            </View>
            <SettingsText title={title} detail={detail} />
            <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
          </Pressable>
        </Fragment>
      ))}
    </View>
  );
}

export function SupportCard({ title, detail, onPress }: Omit<SettingsRow, 'icon'>) {
  return (
    <Pressable label={title} onPress={onPress}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14, minHeight: 64 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: 22, cornerCurve: 'continuous' }}>
      <View layout={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
        style={{ background: scheme.tertiaryContainer, cornerRadius: 13, cornerCurve: 'continuous' }}>
        <Icon name="favorite" size={19} color={scheme.onTertiaryContainer} />
      </View>
      <SettingsText title={title} detail={detail} />
      <Icon name="open-in-new" size={17} color={scheme.onSurfaceVariant} />
    </Pressable>
  );
}

function SettingsText({ title, detail, color }: Pick<SettingsRow, 'title' | 'detail'> & { color?: string }) {
  return (
    <View layout={{ flex: 1, minWidth: 0, gap: 1 }}>
      <Text fontSize={15.5} fontWeight="medium" color={color ?? scheme.onSurface}>{title}</Text>
      {detail && <Text fontSize={12.5} lineHeight={17} numberOfLines={2} color={color ?? scheme.onSurfaceVariant}>{detail}</Text>}
    </View>
  );
}

export function ThemeSwatchStrip({ onError }: { onError?: (failed: boolean) => void }) {
  const s = useStrings();
  const theme = useThemeSetting();
  const presets = getThemePresets();
  const wallpaper = getWallpaperScheme();
  const keys = Object.keys(presets) as (keyof typeof THEME_SEEDS)[];

  const select = (next: Parameters<typeof setThemeSetting>[0]) => {
    if (next === theme) return;
    haptic('selection');
    onError?.(false);
    void setThemeSetting(next).catch(() => onError?.(true));
  };

  return (
    <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
      <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        {Platform.OS !== 'ios' && (
          <Pressable label={s.personalization.system} selected={theme === 'system'} haptic="none"
            onPress={() => select('system')}
            layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 2 }}
            style={{ borderColor: theme === 'system' ? scheme.primary : 'transparent', cornerRadius: 22 }}>
            <View layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: wallpaper.primaryContainer, cornerRadius: 17 }}>
              <Icon name={theme === 'system' ? 'check' : 'wallpaper'} size={17}
                color={wallpaper.onPrimaryContainer} />
            </View>
          </Pressable>
        )}
        {keys.map((preset) => {
          const active = theme === preset;
          const desc = preset === 'teal' || preset === 'blue' || preset === 'green'
            || preset === 'violet' || preset === 'rose' || preset === 'orange'
            ? s.personalization[preset] : preset;
          return (
            <Pressable key={preset} label={desc} selected={active} haptic="none"
              onPress={() => select(preset)}
              layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 2 }}
              style={{ borderColor: active ? scheme.primary : 'transparent', cornerRadius: 22 }}>
              <View layout={{ width: 34, height: 34, alignItems: 'center', justifyContent: 'center' }}
                style={{ background: presets[preset].primary, cornerRadius: 17 }}>
                {active && <Icon name="check" size={18} color={presets[preset].onPrimary} />}
              </View>
            </Pressable>
          );
        })}
      </ScrollViewContent>
    </ScrollView>
  );
}

const LANG_SHORT: Record<string, string> = {
  pl: 'PL',
  en: 'EN',
  de: 'DE',
  uk: 'UK',
};

export function LanguagePillStrip() {
  const s = useStrings();
  const setting = useSelectedLocale();
  const options = LANGUAGE_OPTIONS.filter((opt) => opt.value !== 'system');
  const systemActive = setting === 'system';

  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <Pressable label={s.settings.langSystem} selected={systemActive} haptic="selection"
        onPress={() => { if (!systemActive) void selectLocale('system'); }}
        layout={{ minHeight: 40, paddingHorizontal: 11, justifyContent: 'center' }}
        style={{
          background: systemActive ? scheme.primaryContainer : scheme.surfaceContainerHigh,
          cornerRadius: shape.full,
        }}>
        <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
          color={systemActive ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
          {s.settings.langSystem}
        </Text>
      </Pressable>
      {options.map((option) => {
        const active = option.value === setting;
        const short = LANG_SHORT[option.value] ?? option.value.toUpperCase();
        return (
          <Pressable key={option.value} label={s.settings[option.label]} selected={active} haptic="selection"
            onPress={() => { if (!active) void selectLocale(option.value); }}
            layout={{ minHeight: 40, minWidth: 44, paddingHorizontal: 11, alignItems: 'center', justifyContent: 'center' }}
            style={{
              background: active ? scheme.primaryContainer : scheme.surfaceContainerHigh,
              cornerRadius: shape.full,
            }}>
            <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
              color={active ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
              {short}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
