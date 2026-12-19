import { useCallback, useEffect, useMemo, useState } from 'react';
import { List, ListDataSource, Text, View, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { Linking } from 'nitro-links';
import { useActiveCityId } from '../../src/services/cityStore';
import {
  fetchArticle, fetchCityNews, formatNewsDate, getCachedNews, loadNewsCache, markNewsSeen, normalizeArticleUrl,
  subscribeNewsCache, type ArticleBlock, type MpkNewsItem,
} from '../../src/services/mpkNews';
import { loadRecentRouteLines, newsTouchesLines } from '../../src/services/recentRouteLines';
import { scheme } from '../../src/theme/scheme';
import { type } from '../../src/theme/material';
import { Action, IconButton, Page } from './layout';
import { ScreenHeader } from './ConnectionVisuals';
import { useStrings } from './locale';
import { useKilometrNavigation, useKilometrRoute } from './navigation';

type Feed = { text: string; item: MpkNewsItem };

export function News() {
  const s = useStrings();
  const city = useActiveCityId();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [feed] = useState(() => new ListDataSource<Feed>());
  const [items, setItems] = useState<MpkNewsItem[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [onlyMine, setOnlyMine] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const update = (next: MpkNewsItem[] | null) => { if (active && next) setItems(next); };
    const unsub = subscribeNewsCache(() => update(getCachedNews()));
    setLoading(true);
    setError(false);
    void loadRecentRouteLines().then((next) => { if (active) setLines(next); });
    void (async () => {
      update(getCachedNews() ?? await loadNewsCache(city));
      if (!active) return;
      const next = await fetchCityNews(controller.signal);
      update(next);
      if (active) await markNewsSeen(next);
    })().catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      controller.abort();
      unsub();
    };
  }, [city, revision]);

  useEffect(() => {
    const recent = new Set(lines);
    const visible = onlyMine ? items.filter((item) => newsTouchesLines(item, recent)) : items;
    const groups = [
      { source: 'gps', title: s.news.sectionGps },
      { source: 'mpk', title: s.news.sectionChanges },
      { source: 'city', title: s.news.sectionCity },
    ];
    feed.replaceData(groups.flatMap(({ source, title }) => {
      const group = visible.filter((item) => item.source === source);
      if (!group.length) return [];
      return [
        { type: 'text' as const, key: source, data: title },
        ...group.map((item) => ({ type: 'item' as const, key: item.id, data: item })),
      ];
    }));
  }, [feed, items, lines, onlyMine, s]);

  const onOpen = useCallback((item: MpkNewsItem) => nav.push('Article', { item }), [nav]);
  const renderers: ListRenderers<Feed> = useMemo(() => ({
    text: ({ item }) => <Text layout={{ paddingVertical: 8 }} color={scheme.primary}>{item.data}</Text>,
    item: ({ item }) => (
      <View layout={{ paddingBottom: 8 }}>
        <Action icon={item.data.urgent ? 'warning' : 'campaign'} title={item.data.title}
          detail={[item.data.pubDate ? formatNewsDate(item.data.pubDate) : item.data.dateLabel,
            item.data.disruption?.is_resolved ? s.news.resolved : item.data.urgent ? s.news.urgentChip : '',
            item.data.lines.join(' · '), item.data.disruption?.glance.problem || item.data.description,
          ].filter(Boolean).join('\n')}
          onPress={() => onOpen(item.data)} />
      </View>
    ),
  }), [onOpen, s]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader title={s.city.name(city)} back={nav.goBack}>
        <IconButton icon="refresh" label={s.news.refreshA11y} onPress={() => setRevision((value) => value + 1)} />
      </ScreenHeader>
      <View layout={{ flex: 1, paddingLeft: insets.left + 20, paddingRight: insets.right + 20,
        paddingBottom: insets.bottom + 8, gap: 8 }}>
      <Text layout={{ paddingVertical: 8 }} fontSize={34} lineHeight={40} fontWeight="semibold" color={scheme.onSurface}>{s.news.title}</Text>
      <View layout={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <Action title={s.news.filterAll} selected={!onlyMine} onPress={() => setOnlyMine(false)} />
        <Action title={s.news.filterMyLines} selected={onlyMine} onPress={() => setOnlyMine(true)} />
      </View>
      {loading && <Text color={scheme.onSurfaceVariant}>{s.news.loading}</Text>}
      {error && <Text color={scheme.error}>{s.news.fetchFail}</Text>}
      {!loading && !items.length && !error && <Text color={scheme.onSurfaceVariant}>{s.news.emptyTitle}</Text>}
      {onlyMine && !lines.length && <Text color={scheme.onSurfaceVariant}>{s.news.filterNoHistoryBody}</Text>}
      <List layout={{ flex: 1 }} dataSource={feed} renderers={renderers} estimatedItemSize={100} />
      </View>
    </View>
  );
}

export function Article() {
  const { params: { item } } = useKilometrRoute<'Article'>();
  const s = useStrings();
  const navigation = useKilometrNavigation();
  const url = normalizeArticleUrl(item.link);
  const [loadOriginal, setLoadOriginal] = useState(!item.disruption);
  const [blocks, setBlocks] = useState<ArticleBlock[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error' | 'ready'>('idle');

  useEffect(() => {
    if (!url || !loadOriginal) return;
    const controller = new AbortController();
    setStatus('loading');
    void fetchArticle(url, controller.signal).then((content) => {
      if (controller.signal.aborted) return;
      setBlocks(content);
      setStatus('ready');
    }, () => {
      if (!controller.signal.aborted) setStatus('error');
    });
    return () => controller.abort();
  }, [loadOriginal, url]);

  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{item.title}</Text>
      {!!item.lines.length && <Text color={scheme.primary}>{item.lines.join(' · ')}</Text>}
      {item.disruption ? (
        <View layout={{ gap: 8 }}>
          <Text color={scheme.onSurface}>{item.disruption.glance.problem}</Text>
          <Text color={scheme.onSurfaceVariant}>{item.disruption.glance.timeframe}</Text>
          {item.disruption.glance.solution && <Text color={scheme.onSurface}>{item.disruption.glance.solution}</Text>}
          {item.disruption.is_resolved && <Text color={scheme.success}>{s.news.resolved}</Text>}
        </View>
      ) : (
        <Text color={scheme.onSurfaceVariant}>{item.description}</Text>
      )}
      {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.news.loading}</Text>}
      {status === 'error' && <Text color={scheme.error}>{s.news.articleFail}</Text>}
      {status === 'ready' && !blocks.length && <Text color={scheme.onSurfaceVariant}>{s.news.articleEmpty}</Text>}
      {blocks.map((block, index) => (
        <Text key={index} fontWeight={block.kind === 'h' ? 'semibold' : 'regular'} color={scheme.onSurface}>
          {block.text}
        </Text>
      ))}
      {!loadOriginal && url && (
        <Action title={s.news.sectionCity} onPress={() => setLoadOriginal(true)} />
      )}
      {url && <Action title={s.news.openBrowser} onPress={() => {
        void Linking.openURL(url).catch(() => navigation.navigate('LinkError', {
          title: s.news.openBrowser,
          message: s.news.articleFail,
        }));
      }} />}
    </Page>
  );
}
