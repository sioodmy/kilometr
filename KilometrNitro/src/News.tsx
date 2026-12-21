import { useCallback, useEffect, useMemo, useState } from 'react';
import { List, ListDataSource, ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { Linking } from 'nitro-links';
import { useActiveCityId } from '../../src/services/cityStore';
import {
  fetchArticle, fetchCityNews, formatNewsDate, getCachedNews, loadNewsCache, markNewsSeen, normalizeArticleUrl,
  subscribeNewsCache, type ArticleBlock, type LineChange, type MpkNewsItem,
} from '../../src/services/mpkNews';
import { loadRecentRouteLines, newsTouchesLines } from '../../src/services/recentRouteLines';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, Divider } from './Controls';
import { Icon } from './icons';
import { IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
import { useStrings } from './locale';
import { AnimatedSegment, DisclosureIcon } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { formatStopTitle } from './textFormat';

type Feed = { text: string; item: MpkNewsItem };

function changeLabel(change: LineChange['change'], s: ReturnType<typeof useStrings>['news']['detail']): string {
  switch (change) {
    case 'cancelled': return s.changeCancelled;
    case 'detour': return s.changeDetour;
    case 'shortened': return s.changeShortened;
    case 'stops_skipped': return s.changeSkipped;
    case 'schedule_change': return s.changeSchedule;
    case 'frequency_change': return s.changeFrequency;
    case 'route_restored': return s.changeRestored;
    default: return s.changeOther;
  }
}

export function News() {
  const s = useStrings();
  const city = useActiveCityId();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const [feed] = useState(() => new ListDataSource<Feed>());
  const [items, setItems] = useState<MpkNewsItem[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [scope, setScope] = useState<'all' | 'mine'>('all');
  const [lineFilter, setLineFilter] = useState<string | null>(null);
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

  const recentSet = useMemo(() => new Set(lines), [lines]);
  const myCount = useMemo(() => items.filter((item) => newsTouchesLines(item, recentSet)).length, [items, recentSet]);
  const activeUrgentCount = useMemo(
    () => items.filter((item) => item.urgent && !item.disruption?.is_resolved).length,
    [items],
  );
  const quickLines = useMemo(() => {
    const counts = new Map<string, number>();
    const pool = scope === 'mine' ? items.filter((item) => newsTouchesLines(item, recentSet)) : items;
    for (const item of pool) {
      for (const line of item.lines) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([line]) => line);
  }, [items, recentSet, scope]);

  useEffect(() => {
    if (lineFilter && !quickLines.includes(lineFilter)) setLineFilter(null);
  }, [lineFilter, quickLines]);

  useEffect(() => {
    const scoped = scope === 'mine' ? items.filter((item) => newsTouchesLines(item, recentSet)) : items;
    const visible = lineFilter ? scoped.filter((item) => item.lines.includes(lineFilter)) : scoped;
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
  }, [feed, items, lineFilter, recentSet, s, scope]);

  const operator = s.city.operator(city);
  const portal = s.city.portal(city);
  const onOpen = useCallback((item: MpkNewsItem) => nav.push('Article', { item }), [nav]);

  const renderers: ListRenderers<Feed> = useMemo(() => ({
    text: ({ item }) => (
      <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
        layout={{ paddingTop: 12, paddingBottom: 6, paddingHorizontal: 4 }}>{item.data}</Text>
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

      if (resolved) {
        return (
          <Pressable onPress={() => onOpen(news)} label={news.title}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52,
              paddingHorizontal: 14, paddingVertical: 10, marginBottom: 6 }}
            style={{ background: scheme.surfaceContainerLowest, cornerRadius: 16, cornerCurve: 'continuous' }}>
            <Icon name="check-circle" size={16} color={scheme.onSurfaceVariant} />
            <Text fontSize={14} fontWeight="medium" numberOfLines={1} layout={{ flex: 1, minWidth: 0 }}
              color={scheme.onSurfaceVariant}>{news.title}</Text>
            <Text fontSize={12} fontWeight="medium" color={scheme.outline}>{s.news.resolved}</Text>
          </Pressable>
        );
      }

      const meta = [sourceLabel, dateLabel].filter(Boolean).join(' · ');
      return (
        <Pressable onPress={() => onOpen(news)} label={news.title}
          layout={{ padding: 16, gap: 9, marginBottom: 10 }}
          style={{
            background: urgent ? scheme.surfaceContainerHigh : scheme.surfaceContainer,
            cornerRadius: 24,
            cornerCurve: 'continuous',
          }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4, flex: 1, minWidth: 0 }}>
              {news.lines.slice(0, 6).map((line: string) => <RouteLineBadge key={line} leg={{ line, mode: 'bus' }} compact />)}
              {news.lines.length > 6 && (
                <Text fontSize={11.5} fontWeight="semibold" color={scheme.onSurfaceVariant}>{`+${news.lines.length - 6}`}</Text>
              )}
              {!news.lines.length && (
                <Text fontSize={12} fontWeight="semibold" color={urgent ? scheme.warning : scheme.onSurfaceVariant}>
                  {urgent ? s.news.chip : sourceLabel}
                </Text>
              )}
            </View>
            <Text fontSize={12} color={urgent ? scheme.warning : scheme.onSurfaceVariant} numberOfLines={1}>
              {urgent && news.lines.length ? `${s.news.chip}${dateLabel ? ` · ${dateLabel}` : ''}` : meta}
            </Text>
          </View>
          <Text fontSize={16.5} fontWeight="bold" lineHeight={22} color={scheme.onSurface}>{news.title}</Text>
          {description ? (
            <Text fontSize={14} lineHeight={20} numberOfLines={3} color={scheme.onSurfaceVariant}>{description}</Text>
          ) : null}
          {solution ? (
            <View layout={{ gap: 8 }}>
              <View layout={{ height: 0.5 }} style={{ background: scheme.outlineVariant, opacity: 0.4 }} />
              <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
                <Icon name="subdirectory-arrow-right" size={16} color={scheme.primary} />
                <Text fontSize={13.5} lineHeight={19} fontWeight="medium" layout={{ flex: 1 }} color={scheme.primary}>
                  {solution}
                </Text>
              </View>
            </View>
          ) : null}
        </Pressable>
      );
    },
  }), [onOpen, portal, operator, s]);

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.news.title} subtitle={s.city.name(city)} back={nav.goBack} loading={loading}>
        <IconButton icon="refresh" label={s.news.refreshA11y} onPress={() => setRevision((value) => value + 1)} />
      </ScreenHeader>
      <View layout={{ flex: 1, paddingLeft: insets.left + 14, paddingRight: insets.right + 14, gap: 8, paddingTop: 4 }}>
        {activeUrgentCount > 0 && (
          <Text fontSize={13.5} fontWeight="semibold" color={scheme.warning} layout={{ paddingHorizontal: 4 }}>
            {s.news.activeSummary(activeUrgentCount)}
          </Text>
        )}
        <AnimatedSegment<'all' | 'mine'>
          value={scope}
          onChange={setScope}
          compact
          options={[
            { value: 'all', label: s.news.filterAll, badge: items.length },
            { value: 'mine', label: s.news.filterMyLines, badge: myCount },
          ]}
        />
        {quickLines.length > 0 && (
          <ScrollView layout={{ height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
            <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Pressable label={s.news.allLinesChip} selected={lineFilter === null} haptic="selection"
                onPress={() => setLineFilter(null)}
                layout={{ minHeight: 40, paddingHorizontal: 13, justifyContent: 'center' }}
                style={{
                  background: lineFilter === null ? scheme.primaryContainer : scheme.surfaceContainer,
                  cornerRadius: shape.full,
                }}>
                <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                  color={lineFilter === null ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                  {s.news.allLinesChip}
                </Text>
              </Pressable>
              {quickLines.map((line) => {
                const selected = lineFilter === line;
                return (
                  <Pressable key={line} label={line} selected={selected} haptic="selection"
                    onPress={() => setLineFilter(selected ? null : line)}
                    layout={{ minHeight: 40, paddingHorizontal: 13, justifyContent: 'center' }}
                    style={{
                      background: selected ? scheme.primaryContainer : scheme.surfaceContainer,
                      cornerRadius: shape.full,
                    }}>
                    <Text fontSize={type.labelMedium.fontSize} fontWeight="bold"
                      color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>
                      {line}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
        )}
        {loading && !items.length && <Text color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 4 }}>{s.news.loading}</Text>}
        {error && <Text color={scheme.error} layout={{ paddingHorizontal: 4 }}>{s.news.fetchFail}</Text>}
        {!loading && !items.length && !error && <Text color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 4 }}>{s.news.emptyTitle}</Text>}
        {scope === 'mine' && !lines.length && <Text color={scheme.onSurfaceVariant} layout={{ paddingHorizontal: 4 }}>{s.news.filterNoHistoryBody}</Text>}
        <List layout={{ flex: 1 }} dataSource={feed} renderers={renderers} estimatedItemSize={150} />
      </View>
    </View>
  );
}

export function Article() {
  const { params: { item } } = useKilometrRoute<'Article'>();
  const strings = useStrings();
  const s = strings.news;
  const navigation = useKilometrNavigation();
  const city = useActiveCityId();
  const url = normalizeArticleUrl(item.link);
  const [loadOriginal, setLoadOriginal] = useState(!item.disruption);
  const [blocks, setBlocks] = useState<ArticleBlock[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error' | 'ready'>('idle');
  const [selectedLine, setSelectedLine] = useState<string | null>(null);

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
  const lineChanges = disruption?.line_changes ?? [];
  const activeLineChange = lineChanges.length
    ? lineChanges.find((entry) => entry.line === selectedLine) ?? lineChanges[0]
    : undefined;

  const corridorFrom = activeLineChange?.from_stop ?? disruption?.corridor?.from_stop ?? null;
  const corridorTo = activeLineChange?.to_stop ?? disruption?.corridor?.to_stop ?? null;
  const corridorSkipped = activeLineChange?.omitted_stops?.length
    ? activeLineChange.omitted_stops
    : disruption?.stops?.filter((st) => st.action === 'omitted').map((st) => st.name) ?? [];
  const corridorVia = activeLineChange?.via ?? [];
  const corridorReplacement = activeLineChange?.replacement_line ?? null;
  const showCorridor = Boolean(corridorFrom || corridorTo || corridorSkipped.length || corridorVia.length || corridorReplacement);

  const openExternal = () => {
    if (!url) return;
    void Linking.openURL(url).catch(() => navigation.navigate('LinkError', {
      title: s.openBrowser,
      message: s.articleFail,
    }));
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={sourceLabel} back={navigation.goBack}>
        {url && <IconButton icon="open-in-new" label={s.openBrowser} onPress={openExternal} />}
      </ScreenHeader>
      <Page horizontal={16} gap={14}>
        <View layout={{ gap: 8 }}>
          <View layout={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            {disruption?.is_resolved ? (
              <Text fontSize={13} fontWeight="bold" color={scheme.success}>{s.resolved}</Text>
            ) : item.urgent ? (
              <Text fontSize={13} fontWeight="bold" color={scheme.warning}>{s.urgentChip}</Text>
            ) : null}
            {dateLabel && (
              <Text fontSize={13} color={scheme.onSurfaceVariant}>
                {`${(disruption?.is_resolved || item.urgent) ? '· ' : ''}${dateLabel}`}
              </Text>
            )}
            {disruption?.glance.timeframe ? (
              <Text fontSize={13} color={scheme.onSurfaceVariant}>{`· ${disruption.glance.timeframe}`}</Text>
            ) : null}
          </View>
          <Text fontSize={24} lineHeight={30} fontWeight="bold" color={scheme.onSurface}>{item.title}</Text>
          {!!item.lines.length && (
            <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5, paddingTop: 2 }}>
              {item.lines.map((line) => <RouteLineBadge key={line} leg={{ line, mode: 'bus' }} compact />)}
            </View>
          )}
        </View>

        {disruption && (
          <View layout={{ gap: 12 }}>
            <Card gap={10} padding={16}>
              <Text fontSize={15.5} lineHeight={22} fontWeight="semibold" color={scheme.onSurface}>
                {disruption.glance.problem}
              </Text>
              {disruption.glance.solution ? (
                <>
                  <Divider />
                  <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 7 }}>
                    <Icon name="subdirectory-arrow-right" size={18} color={scheme.primary} />
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text fontSize={12} fontWeight="semibold" color={scheme.primary}>{s.solutionLabel}</Text>
                      <Text fontSize={14.5} lineHeight={21} color={scheme.onSurface}>{disruption.glance.solution}</Text>
                    </View>
                  </View>
                </>
              ) : null}
            </Card>

            {showCorridor && (
              <Card gap={10} padding={16}>
                <Text fontSize={13} fontWeight="bold" color={scheme.onSurfaceVariant}>{s.detourCorridorTitle}</Text>
                <View layout={{ gap: 8 }}>
                  {corridorFrom && (
                    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <View layout={{ width: 10, height: 10, borderWidth: 2 }}
                        style={{ borderColor: scheme.primary, background: scheme.surfaceContainerLow, cornerRadius: 5 }} />
                      <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{formatStopTitle(corridorFrom)}</Text>
                    </View>
                  )}
                  {corridorSkipped.length > 0 && (
                    <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 10, paddingVertical: 8 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: 12 }}>
                      <Icon name="close" size={16} color={scheme.error} />
                      <View layout={{ flex: 1, gap: 2 }}>
                        <Text fontSize={12} fontWeight="semibold" color={scheme.error}>{s.skippedStopsShort}</Text>
                        <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>
                          {corridorSkipped.map(formatStopTitle).join(' · ')}
                        </Text>
                      </View>
                    </View>
                  )}
                  {(corridorVia.length > 0 || corridorReplacement) && (
                    <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 10, paddingVertical: 8 }}
                      style={{ background: scheme.surfaceContainer, cornerRadius: 12 }}>
                      <Icon name="alt-route" size={16} color={scheme.primary} />
                      <View layout={{ flex: 1, gap: 4 }}>
                        {corridorReplacement && (
                          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                            <RouteLineBadge leg={{ line: corridorReplacement, mode: 'bus' }} compact />
                            <Text fontSize={12.5} fontWeight="semibold" color={scheme.primary}>{s.replacementBus}</Text>
                          </View>
                        )}
                        {corridorVia.length > 0 && (
                          <Text fontSize={13} lineHeight={18} color={scheme.onSurface}>
                            {corridorVia.map(formatStopTitle).join(' → ')}
                          </Text>
                        )}
                      </View>
                    </View>
                  )}
                  {corridorTo && (
                    <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <View layout={{ width: 10, height: 10 }} style={{ background: scheme.primary, cornerRadius: 5 }} />
                      <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{formatStopTitle(corridorTo)}</Text>
                    </View>
                  )}
                </View>
              </Card>
            )}

            {lineChanges.length > 0 && (
              <View layout={{ gap: 8 }}>
                <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}
                  layout={{ paddingHorizontal: 2 }}>{s.detail.linesSection}</Text>
                <ScrollView layout={{ height: 44, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
                  <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    {lineChanges.map((entry) => {
                      const active = activeLineChange?.line === entry.line;
                      return (
                        <Pressable key={entry.line} label={entry.line} selected={active} haptic="selection"
                          onPress={() => setSelectedLine(entry.line)}
                          layout={{ minHeight: 40, paddingHorizontal: 14, justifyContent: 'center' }}
                          style={{
                            background: active ? scheme.primaryContainer : scheme.surfaceContainer,
                            cornerRadius: shape.full,
                          }}>
                          <Text fontSize={13.5} fontWeight="bold"
                            color={active ? scheme.onPrimaryContainer : scheme.onSurface}>
                            {entry.line}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollViewContent>
                </ScrollView>
                {activeLineChange && (
                  <Card gap={10} padding={16}>
                    <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                        <RouteLineBadge leg={{ line: activeLineChange.line, mode: 'bus' }} compact />
                        <Text fontSize={14.5} fontWeight="bold" color={scheme.onSurface}>
                          {changeLabel(activeLineChange.change, s.detail)}
                        </Text>
                      </View>
                      <Pressable label={s.detail.openLineTimetableA11y(activeLineChange.line)}
                        onPress={() => navigation.push('Line', { routeId: '', line: activeLineChange.line })}
                        layout={{ minHeight: 40, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Text fontSize={12.5} fontWeight="semibold" color={scheme.primary}>{strings.lineTimetable.title}</Text>
                        <Icon name="chevron-right" size={16} color={scheme.primary} />
                      </Pressable>
                    </View>
                    {activeLineChange.direction && (
                      <Text fontSize={13} color={scheme.onSurfaceVariant}>
                        {s.detail.directionPrefix(formatStopTitle(activeLineChange.direction))}
                      </Text>
                    )}
                    {activeLineChange.details ? (
                      <Text fontSize={14} lineHeight={20} color={scheme.onSurface}>{activeLineChange.details}</Text>
                    ) : null}
                    {activeLineChange.temporary_stops.length > 0 && (
                      <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>
                        {`${s.detail.temporaryStopsLabel}: ${activeLineChange.temporary_stops.map(formatStopTitle).join(' · ')}`}
                      </Text>
                    )}
                  </Card>
                )}
              </View>
            )}

            {disruption.ticket_honoring?.active && (
              <Card gap={4} padding={16}>
                <Text fontSize={13} fontWeight="bold" color={scheme.primary}>{s.detail.ticketHonoring}</Text>
                <Text fontSize={14} lineHeight={20} color={scheme.onSurface}>{disruption.ticket_honoring.summary}</Text>
              </Card>
            )}

            {item.description && (
              <Text fontSize={14.5} lineHeight={22} color={scheme.onSurfaceVariant}>{item.description}</Text>
            )}
          </View>
        )}

        {!disruption && (
          <Text fontSize={15} lineHeight={23} color={scheme.onSurfaceVariant}>{item.description}</Text>
        )}

        {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.loading}</Text>}
        {status === 'error' && <Text color={scheme.error}>{s.articleFail}</Text>}
        {status === 'ready' && !blocks.length && <Text color={scheme.onSurfaceVariant}>{s.articleEmpty}</Text>}
        {blocks.map((block, index) => (
          <Text key={index} fontSize={block.kind === 'h' ? type.titleLarge.fontSize : type.bodyLarge.fontSize}
            lineHeight={block.kind === 'h' ? 28 : 24} fontWeight={block.kind === 'h' ? 'semibold' : 'regular'}
            color={scheme.onSurface}>{block.text}</Text>
        ))}

        {disruption && url && (
          <Pressable label={loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            selected={loadOriginal} onPress={() => setLoadOriginal(!loadOriginal)}
            layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 48, paddingHorizontal: 14 }}
            style={{ background: scheme.surfaceContainer, cornerRadius: shape.full }}>
            <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>
              {loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            </Text>
            <DisclosureIcon expanded={loadOriginal} size={18} />
          </Pressable>
        )}
        {url && (
          <Button variant="tonal" icon="open-in-new" title={s.openBrowser} onPress={openExternal} />
        )}
      </Page>
    </View>
  );
}
