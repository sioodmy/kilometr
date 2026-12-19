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
import { shape, type } from '../../src/theme/material';
import { Button, Card, CardTitle } from './Controls';
import { Icon } from './icons';
import { Action, IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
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
    return () => { active = false; controller.abort(); unsub(); };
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
        { type: 'text' as const, key: `head:${source}`, data: title },
        ...group.map((item) => ({ type: 'item' as const, key: item.id, data: item })),
      ];
    }));
  }, [feed, items, lines, onlyMine, s]);

  const operator = s.city.operator(city);
  const portal = s.city.portal(city);
  const onOpen = useCallback((item: MpkNewsItem) => nav.push('Article', { item }), [nav]);
  const renderers: ListRenderers<Feed> = useMemo(() => ({
    text: ({ item }) => (
      <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.primary}
        layout={{ paddingTop: 10, paddingBottom: 6 }}>{item.data}</Text>
    ),
    item: ({ item }) => {
      const news = item.data as MpkNewsItem;
      const resolved = Boolean(news.disruption?.is_resolved);
      const urgent = news.urgent && !resolved;
      const sourceLabel = news.source === 'gps' ? s.news.sourceGps
        : news.source === 'mpk' ? s.news.sourceMpk(operator) : s.news.sourceCity(portal);
      const dateLabel = news.pubDate ? formatNewsDate(news.pubDate) : news.dateLabel;
      const solution = news.disruption?.glance?.solution;
      const description = news.disruption?.glance?.problem || news.description;
      const accent = resolved ? scheme.onSurfaceVariant : urgent ? scheme.warning : scheme.onSurfaceVariant;
      const ink = resolved ? scheme.onSurfaceVariant : scheme.onSurface;
      const muted = resolved ? scheme.outline : scheme.onSurfaceVariant;
      return (
        <Pressable onPress={() => onOpen(news)} label={news.title}
          layout={{ padding: 18, gap: 10, marginBottom: 10, borderWidth: urgent ? 1 : 0.5 }}
          style={{ background: resolved ? scheme.surfaceContainerLowest : scheme.surfaceContainerLow,
            borderColor: urgent ? `${scheme.warning}55` : scheme.outlineVariant, cornerRadius: shape.extraLarge }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text fontSize={type.bodySmall.fontSize} fontWeight="medium" color={muted}>{sourceLabel}</Text>
            {dateLabel && <Text fontSize={type.bodySmall.fontSize} color={muted}>{dateLabel}</Text>}
          </View>
          {resolved && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 5, paddingHorizontal: 10, paddingVertical: 4 }}
              style={{ background: scheme.primaryContainer, cornerRadius: shape.full }}>
              <Icon name="check-circle" size={14} color={scheme.onPrimaryContainer} />
              <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.onPrimaryContainer}>{s.news.resolved}</Text>
            </View>
          )}
          {urgent && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name="warning" size={15} color={accent} />
              <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={accent}>{s.news.chip}</Text>
            </View>
          )}
          <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" lineHeight={23} color={ink}>{news.title}</Text>
          {news.lines.length > 0 && (
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
              {news.lines.slice(0, 8).map((line: string) => <RouteLineBadge key={line} leg={{ line, mode: 'bus' }} compact />)}
              {news.lines.length > 8 && <Text fontSize={type.labelSmall.fontSize} color={muted}>{`+${news.lines.length - 8}`}</Text>}
            </View>
          )}
          {description && <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={muted}>{description}</Text>}
          {solution && (
            <View layout={{ gap: 4, padding: 12 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
              <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={urgent ? accent : muted}>{s.news.solutionLabel}</Text>
              <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} color={ink}>{solution}</Text>
            </View>
          )}
        </Pressable>
      );
    },
  }), [onOpen, portal, operator, s]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.city.name(city)} back={nav.goBack}>
        <IconButton icon="refresh" label={s.news.refreshA11y} onPress={() => setRevision((value) => value + 1)} />
      </ScreenHeader>
      <View layout={{ flex: 1, paddingLeft: insets.left + 16, paddingRight: insets.right + 16, gap: 8 }}>
        <Text fontSize={34} lineHeight={40} fontWeight="semibold" color={scheme.onSurface}
          layout={{ paddingVertical: 6 }}>{s.news.title}</Text>
        <View layout={{ flexDirection: 'row', padding: 4, gap: 4, borderWidth: 0.5 }}
          style={{ background: scheme.surfaceContainerLow, borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
          {[false, true].map((value) => {
            const selected = value === onlyMine;
            return (
              <Pressable key={String(value)} label={value ? s.news.filterMyLines : s.news.filterAll} selected={selected}
                onPress={() => setOnlyMine(value)}
                layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderWidth: 0.5 }}
                style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
                  borderColor: scheme.outlineVariant, cornerRadius: shape.full }}>
                <Text fontSize={type.labelLarge.fontSize} fontWeight={selected ? 'bold' : 'semibold'}
                  color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                  {value ? s.news.filterMyLines : s.news.filterAll}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {loading && !items.length && <Text color={scheme.onSurfaceVariant}>{s.news.loading}</Text>}
        {error && <Text color={scheme.error}>{s.news.fetchFail}</Text>}
        {!loading && !items.length && !error && <Text color={scheme.onSurfaceVariant}>{s.news.emptyTitle}</Text>}
        {onlyMine && !lines.length && <Text color={scheme.onSurfaceVariant}>{s.news.filterNoHistoryBody}</Text>}
        <List layout={{ flex: 1 }} dataSource={feed} renderers={renderers} estimatedItemSize={180} />
      </View>
    </View>
  );
}

export function Article() {
  const { params: { item } } = useKilometreRouteSafe();
  const strings = useStrings();
  const s = strings.news;
  const navigation = useKilometrNavigation();
  const city = useActiveCityId();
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

  const sourceLabel = item.source === 'gps' ? s.sourceGps
    : item.source === 'mpk' ? s.sourceMpk(strings.city.operator(city)) : s.sourceCity(strings.city.portal(city));
  const dateLabel = item.pubDate ? formatNewsDate(item.pubDate) : item.dateLabel;
  const disruption = item.disruption;

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={sourceLabel} back={navigation.goBack} />
      <Page horizontal={20} gap={16}>
        <Text fontSize={28} lineHeight={35} fontWeight="bold" color={scheme.onSurface}>{item.title}</Text>
        <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          {dateLabel && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{dateLabel}</Text>}
          {item.urgent && !item.disruption?.is_resolved && (
            <View layout={{ paddingHorizontal: 10, paddingVertical: 4 }} style={{ background: scheme.warningContainer, cornerRadius: shape.full }}>
              <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={scheme.onWarningContainer}>{s.urgentChip}</Text>
            </View>
          )}
        </View>
        {!!item.lines.length && (
          <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {item.lines.map((line) => <RouteLineBadge key={line} leg={{ line, mode: 'bus' }} compact />)}
          </View>
        )}
        {disruption ? (
          <View layout={{ gap: 12 }}>
            <Card gap={10} padding={16}>
              <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSurface}>{disruption.glance.problem}</Text>
              {disruption.glance.timeframe && <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurfaceVariant}>{disruption.glance.timeframe}</Text>}
              {disruption.is_resolved && (
                <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Icon name="check-circle" size={16} color={scheme.success} />
                  <Text fontSize={type.bodyMedium.fontSize} fontWeight="semibold" color={scheme.success}>{s.resolved}</Text>
                </View>
              )}
            </Card>
            {disruption.glance.solution && (
              <Card gap={6} padding={16}>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="semibold" color={scheme.primary}>{s.solutionLabel}</Text>
                <Text fontSize={type.bodyLarge.fontSize} lineHeight={24} color={scheme.onSurface}>{disruption.glance.solution}</Text>
              </Card>
            )}
            {item.description && <Text fontSize={type.bodyLarge.fontSize} lineHeight={25} color={scheme.onSurfaceVariant}>{item.description}</Text>}
          </View>
        ) : (
          <Text fontSize={type.bodyLarge.fontSize} lineHeight={25} color={scheme.onSurfaceVariant}>{item.description}</Text>
        )}
        {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.loading}</Text>}
        {status === 'error' && <Text color={scheme.error}>{s.articleFail}</Text>}
        {status === 'ready' && !blocks.length && <Text color={scheme.onSurfaceVariant}>{s.articleEmpty}</Text>}
        {blocks.map((block, index) => (
          <Text key={index} fontSize={block.kind === 'h' ? type.titleLarge.fontSize : type.bodyLarge.fontSize}
            lineHeight={block.kind === 'h' ? 30 : 25} fontWeight={block.kind === 'h' ? 'semibold' : 'regular'}
            color={scheme.onSurface}>{block.text}</Text>
        ))}
        {disruption && url && (
          <Pressable label={loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            selected={loadOriginal} onPress={() => setLoadOriginal(!loadOriginal)}
            layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 48, paddingHorizontal: 14 }}
            style={{ background: scheme.surfaceContainerHigh, cornerRadius: shape.large }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            </Text>
            <Icon name={loadOriginal ? 'expand-less' : 'expand-more'} size={20} color={scheme.onSurfaceVariant} />
          </Pressable>
        )}
        {url && (
          <Button variant="tonal" icon="open-in-new" title={s.openBrowser} onPress={() => {
            void Linking.openURL(url).catch(() => navigation.navigate('LinkError', {
              title: s.openBrowser,
              message: s.articleFail,
            }));
          }} />
        )}
      </Page>
    </View>
  );
}

function useKilometreRouteSafe() {
  return useKilometrRoute<'Article'>();
}
