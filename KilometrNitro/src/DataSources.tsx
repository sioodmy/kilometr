import { useEffect, useMemo, useState } from 'react';
import { List, ListDataSource, Text, View, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { CITIES, type CityId } from '../../src/cities';
import { cityDataSource, getDataSourceSections, type DataSource } from '../../src/dataSources';
import { scheme } from '../../src/theme/scheme';
import { type } from '../../src/theme/material';
import { Action } from './layout';
import { useStrings } from './locale';

type Rows = {
  intro: string;
  heading: string;
  source: DataSource;
  toggle: { title: string; hint: string };
};

export function DataSources({ cityId, onOpen }: { cityId: CityId; onOpen: (url: string) => void }) {
  const s = useStrings();
  const d = s.dataSources;
  const insets = useSafeAreaInsets();
  const [expanded, setExpanded] = useState(false);
  const [data] = useState(() => new ListDataSource<Rows>());

  useEffect(() => {
    const sections = getDataSourceSections(s, cityId);
    data.replaceData([
      { type: 'intro', key: 'intro', data: d.intro },
      ...sections.flatMap((section) => [
        { type: 'heading' as const, key: section.key, data: section.title },
        ...section.sources.map((source) => ({
          type: 'source' as const, key: `${section.key}:${source.url}`, data: source,
        })),
      ]),
      { type: 'heading', key: 'allCities', data: d.allCitiesSection },
      { type: 'toggle', key: 'toggle', data: {
        title: expanded ? d.allCitiesHide : d.allCitiesShow,
        hint: d.allCitiesHint,
      } },
      ...(expanded ? CITIES.map((city) => ({
        type: 'source' as const, key: city.id, data: cityDataSource(s, city.id),
      })) : []),
    ]);
  }, [cityId, d, data, expanded, s]);

  const renderers = useMemo<ListRenderers<Rows>>(() => ({
    intro: ({ item }) => (
      <Text layout={{ marginBottom: 8 }} fontSize={type.bodyMedium.fontSize}
        color={scheme.onSurfaceVariant}>
        {item.data}
      </Text>
    ),
    heading: ({ item }) => (
      <Text layout={{ marginTop: 12, marginBottom: 8 }} fontSize={type.labelLarge.fontSize}
        fontWeight="semibold" color={scheme.primary}>
        {item.data}
      </Text>
    ),
    source: ({ item }) => (
      <View layout={{ paddingBottom: 4 }}>
        <Action title={item.data.name} url={item.data.url} detail={item.data.hint}
          onPress={() => onOpen(item.data.url)} />
      </View>
    ),
    toggle: ({ item }) => (
      <View layout={{ paddingBottom: 4 }}>
        <Action title={item.data.title} detail={item.data.hint}
          onPress={() => setExpanded((value) => !value)} />
      </View>
    ),
  }), [onOpen]);

  return (
    <List
      layout={{ flex: 1 }}
      style={{ background: scheme.surface }}
      contentPadding={{
        top: insets.top + 8,
        bottom: insets.bottom + 32,
        left: insets.left + 16,
        right: insets.right + 16,
      }}
      dataSource={data}
      renderers={renderers}
      estimatedItemSize={70}
    />
  );
}
