import { useMemo, type ReactNode } from 'react';
import {
  ScrollView,
  ScrollViewContent,
  TapGestureRecognizer,
  Text,
  View,
  useSafeAreaInsets,
} from 'nitro-ui-renderer';
import { defaultScheme as scheme, shape, type } from '../../src/theme/material';

export function Page({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: scheme.surface }}
      contentInsetAdjustmentBehavior="never">
      <ScrollViewContent
        layout={{
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 32,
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
  onPress: () => void;
};

export function Action({ title, url, detail, selected, onPress }: ActionProps) {
  const tap = useMemo(() => {
    const recognizer = new TapGestureRecognizer();
    recognizer.onTap = onPress;
    return recognizer;
  }, [onPress]);

  return (
    <View
      layout={{ minHeight: 52, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 4 }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.large }}
      gestureRecognizers={[tap]}
    >
      <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium"
        color={selected ? scheme.onPrimaryContainer : scheme.onSurface}>
        {title}
      </Text>
      {url ? <Text fontSize={type.bodySmall.fontSize} color={scheme.primary}>{url}</Text> : null}
      {detail ? (
        <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{detail}</Text>
      ) : null}
    </View>
  );
}
