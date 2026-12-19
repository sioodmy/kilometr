import { useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { CITIES, type CityId } from '../../src/cities';
import { cityDataSource, getDataSourceSections, type DataSource } from '../../src/dataSources';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Card, Divider, SectionLabel } from './Controls';
import { Icon } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';

function SourceRow({ name, url, hint, a11y, onOpen }: DataSource & { onOpen: (url: string) => void }) {
  return (
    <Pressable label={a11y} onPress={() => onOpen(url)}
      layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 14 }}>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>{name}</Text>
        <Text fontSize={type.bodySmall.fontSize} lineHeight={19} color={scheme.primary}>{url}</Text>
        {hint && <Text fontSize={type.bodySmall.fontSize} lineHeight={19} color={scheme.onSurfaceVariant}>{hint}</Text>}
      </View>
      <Icon name="open-in-new" size={18} color={scheme.onSurfaceVariant} />
    </Pressable>
  );
}

export function DataSources({ cityId, onOpen }: { cityId: CityId; onOpen: (url: string) => void }) {
  const s = useStrings();
  const d = s.dataSources;
  const [expanded, setExpanded] = useState(false);
  const sections = getDataSourceSections(s, cityId);

  return (
    <Page horizontal={16} gap={8}>
      <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={scheme.onSurfaceVariant}
        layout={{ marginBottom: 8 }}>{d.intro}</Text>
      {sections.map((section) => (
        <View key={section.key} layout={{ gap: 8 }}>
          <SectionLabel>{section.title}</SectionLabel>
          <View layout={{ paddingHorizontal: 16 }} style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
            {section.sources.map((source, index) => (
              <View key={source.url}>
                {index > 0 && <Divider />}
                <SourceRow {...source} onOpen={onOpen} />
              </View>
            ))}
          </View>
        </View>
      ))}
      <SectionLabel>{d.allCitiesSection}</SectionLabel>
      <View layout={{ paddingHorizontal: 16 }} style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
        <Pressable label={expanded ? d.allCitiesHide : d.allCitiesShow} selected={expanded}
          onPress={() => setExpanded(!expanded)}
          layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 14 }}>
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={type.bodyLarge.fontSize} fontWeight="medium" color={scheme.onSurface}>
              {expanded ? d.allCitiesHide : d.allCitiesShow}
            </Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={19} color={scheme.onSurfaceVariant}>{d.allCitiesHint}</Text>
          </View>
          <Icon name={expanded ? 'expand-less' : 'expand-more'} size={18} color={scheme.onSurfaceVariant} />
        </Pressable>
        {expanded && CITIES.map((city) => (
          <View key={city.id}>
            <Divider />
            <SourceRow {...cityDataSource(s, city.id)} onOpen={onOpen} />
          </View>
        ))}
      </View>
    </Page>
  );
}
