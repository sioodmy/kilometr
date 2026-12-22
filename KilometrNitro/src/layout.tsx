import type { ComponentProps, ComponentRef, ReactNode, Ref } from 'react';
import { ActionControl } from 'app-systempreferences';
import {
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  registerView,
  useKeyboardInset,
  useSafeAreaInsets,
  viewPropsSetters,
  type SharedViewProps,
  type ScrollEvent,
} from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { useThemeSetting } from '../../src/theme/personalization';
import { Icon, type IconName } from './icons';
import { useStrings } from './locale';
import type { HapticStyle } from './Motion';

export function RequestStopBadge() {
  const s = useStrings();
  return (
    <View layout={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 4,
      paddingHorizontal: 6, paddingVertical: 2 }}
      style={{ background: scheme.tertiaryContainer, cornerRadius: 7 }}>
      <Icon name="front-hand" size={13} color={scheme.onTertiaryContainer} />
      <Text fontSize={11.5} lineHeight={15} fontWeight="semibold" color={scheme.onTertiaryContainer}>
        {s.suggestion.requestStop}
      </Text>
    </View>
  );
}

export function SheetHandle() {
  return (
    <View layout={{ height: 24, justifyContent: 'center', alignItems: 'center' }}>
      <View layout={{ width: 36, height: 4 }} style={{ background: scheme.outlineVariant, cornerRadius: 2 }} />
    </View>
  );
}

export function Page({ children, standalone = false, horizontal = 16, gap = 14, top = 10, bottom, onScroll, scrollRef, contentRef,
  showsVerticalScrollIndicator }: {
  children: ReactNode;
  standalone?: boolean;
  horizontal?: number;
  gap?: number;
  top?: number;
  bottom?: number;
  onScroll?: (event: ScrollEvent) => void;
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
  contentRef?: ComponentProps<typeof ScrollViewContent>['ref'];
  showsVerticalScrollIndicator?: boolean;
}) {
  useThemeSetting();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  return (
    <ScrollView ref={scrollRef} onScroll={onScroll} layout={{ flex: 1 }} style={{ background: scheme.surface }}
      showsVerticalScrollIndicator={showsVerticalScrollIndicator}
      contentInsetAdjustmentBehavior="never">
      <ScrollViewContent ref={contentRef}
        layout={{
          paddingTop: (standalone ? insets.top : 0) + top,
          paddingBottom: bottom !== undefined ? Math.max(bottom, keyboard + 24) : Math.max(insets.bottom, keyboard) + 32,
          paddingLeft: insets.left + horizontal,
          paddingRight: insets.right + horizontal,
          gap,
        }}
      >
        {children}
      </ScrollViewContent>
    </ScrollView>
  );
}

type ActionProps = {
  title: string;
  url?: string;
  detail?: string;
  icon?: IconName;
  selected?: boolean;
  disabled?: boolean;
  haptic?: HapticStyle;
  onPress: () => void;
};

type NativeActionProps = SharedViewProps & {
  label: string;
  selected: boolean;
  enabled: boolean;
  haptic?: string;
  onPress: () => void;
  onPreview?: (phase: string) => void;
};

type PressableProps = SharedViewProps & Pick<NativeActionProps, 'label' | 'onPress' | 'onPreview'> & {
  selected?: boolean;
  disabled?: boolean;
  haptic?: HapticStyle;
};

declare module 'nitro-ui-renderer' {
  interface ViewDefinitionMap {
    KilometrAction: { view: ActionControl; props: NativeActionProps };
  }
}

const NativeAction = registerView('KilometrAction', () => new ActionControl(), {
  ...viewPropsSetters,
  label: (view, value) => { view.label = value; },
  selected: (view, value) => { view.selected = value; },
  enabled: (view, value) => { view.enabled = value; },
  haptic: (view, value) => { view.haptic = value; },
  onPress: (view, value) => { view.onPress = value; },
  onPreview: (view, value) => { view.onPreview = value; },
});

export function Pressable({ selected = false, disabled = false, haptic = 'soft', ...props }: PressableProps) {
  return <NativeAction {...props} enabled={!disabled} selected={selected} haptic={haptic} />;
}

export function IconButton({ icon, label, onPress, selected = false, disabled = false, corners, grouped = false, haptic = 'light' }: {
  icon: IconName;
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
  grouped?: boolean;
  haptic?: HapticStyle;
  corners?: NonNullable<SharedViewProps['style']>['maskedCorners'];
}) {
  return (
    <Pressable label={label} onPress={onPress} selected={selected} disabled={disabled} haptic={haptic}
      layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: grouped ? 0 : 0.5 }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer, borderColor: scheme.outlineVariant,
        cornerRadius: corners?.length === 0 ? 8 : shape.full, maskedCorners: corners, opacity: disabled ? 0.6 : 1 }}>
      <Icon name={icon} color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant} />
    </Pressable>
  );
}

export function Action({ title, url, detail, icon, selected = false, disabled = false, haptic = 'light', onPress }: ActionProps) {
  useThemeSetting();
  return (
    <Pressable
      label={[title, detail, url].filter(Boolean).join('. ')}
      disabled={disabled}
      selected={selected}
      haptic={haptic}
      onPress={onPress}
      layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
        paddingVertical: 12, borderWidth: 0.5, gap: 12 }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
        borderColor: scheme.outlineVariant, cornerRadius: shape.large, opacity: disabled ? 0.6 : 1 }}
    >
      {icon && <Icon name={icon} color={selected ? scheme.onPrimaryContainer : scheme.primary} />}
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium"
          color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>{title}</Text>
        {url && <Text fontSize={type.bodySmall.fontSize} color={scheme.primary}>{url}</Text>}
        {detail && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{detail}</Text>}
      </View>
    </Pressable>
  );
}
