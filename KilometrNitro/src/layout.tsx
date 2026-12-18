import type { ReactNode } from 'react';
import { ActionControl } from 'app-systempreferences';
import {
  ScrollView,
  ScrollViewContent,
  Text,
  registerView,
  useKeyboardInset,
  useSafeAreaInsets,
  viewPropsSetters,
  type SharedViewProps,
} from 'nitro-ui-renderer';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { useThemeSetting } from '../../src/theme/personalization';

export function Page({ children }: { children: ReactNode }) {
  useThemeSetting();
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: scheme.surface }}
      contentInsetAdjustmentBehavior="never">
      <ScrollViewContent
        layout={{
          paddingTop: insets.top + 16,
          paddingBottom: Math.max(insets.bottom, keyboard) + 32,
          paddingLeft: insets.left + 24,
          paddingRight: insets.right + 24,
          gap: 16,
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
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
};

type NativeActionProps = SharedViewProps & {
  label: string;
  selected: boolean;
  enabled: boolean;
  onPress: () => void;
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
  onPress: (view, value) => { view.onPress = value; },
});

export function Action({ title, url, detail, selected = false, disabled = false, onPress }: ActionProps) {
  useThemeSetting();
  return (
    <NativeAction
      label={[title, detail, url].filter(Boolean).join('. ')}
      enabled={!disabled}
      selected={selected}
      onPress={onPress}
      layout={{ minHeight: 52, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 4 }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
        cornerRadius: shape.large, opacity: disabled ? 0.6 : 1 }}
    >
      <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium"
        color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>
        {title}
      </Text>
      {url ? <Text fontSize={type.bodySmall.fontSize} color={scheme.primary}>{url}</Text> : null}
      {detail ? (
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{detail}</Text>
      ) : null}
    </NativeAction>
  );
}
