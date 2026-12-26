import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { List, ListDataSource, ScrollView, ScrollViewContent, Text, View, useSafeAreaInsets, type ListRenderers } from 'nitro-ui-renderer';
import { Linking } from 'nitro-links';
import type { CityId } from '../../src/cities';
import { getLocaleSync } from '../../src/i18n';
import { useActiveCityId } from '../../src/services/cityStore';
import { inferDisruptionScope } from '../../src/services/disruptionMatching';
import { buildLiveMapDisruptions } from '../../src/services/liveMapDisruptions';
import {
  fetchArticle, fetchCityNews, formatNewsDate, getCachedNews, loadNewsCache, markNewsSeen, normalizeArticleUrl,
  subscribeNewsCache, type ArticleBlock, type LineChange, type MpkNewsItem,
} from '../../src/services/mpkNews';
import { loadRecentRouteLines, newsTouchesLines } from '../../src/services/recentRouteLines';
import { gtfsStore } from '../../src/services/routing/store';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Divider } from './Controls';
import { Icon, type IconName } from './icons';
import { IconButton, Page, Pressable } from './layout';
import { RouteLineBadge, ScreenHeader } from './ConnectionVisuals';
import { useStrings } from './locale';
import { AnimatedSegment, DisclosureIcon, SkeletonPulse, useEntrance } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';
import { formatStopTitle } from './textFormat';

type Strings = ReturnType<typeof useStrings>;
type NoticeSection = 'urgent' | 'changes' | 'planned' | 'city' | 'ended';
type Notice = { item: MpkNewsItem; section: NoticeSection };
type Feed = { heading: string; notice: Notice & { last: boolean } };

function noticeSection(item: MpkNewsItem, now: number): NoticeSection {
  const alert = item.disruption;
  if (alert?.is_resolved || (alert?.valid_to && Date.parse(alert.valid_to) < now)) return 'ended';
  if (alert?.valid_from && Date.parse(alert.valid_from) > now) return 'planned';
  if (alert?.free_transit?.active || inferDisruptionScope(alert, item.lines.length) === 'citywide') return 'city';
  if (item.urgent) return 'urgent';
  return item.source === 'city' ? 'city' : 'changes';
}

function stopActionLabel(action: string, news: Strings['news']): string {
  switch (action) {
    case 'omitted': return news.stopActionOmitted;
    case 'relocated': return news.stopActionRelocated;
    case 'temporary': return news.stopActionTemporary;
    case 'board_opposite': return news.stopActionOpposite;
    case 'restored': return news.detail.stopRestored;
    case 'transfer': return news.detail.transferAtLabel;
    default: return news.stopActionOmitted;
  }
}

function noticeSource(item: MpkNewsItem, city: CityId, strings: Strings) {
  if (item.source === 'gps') return strings.news.sourceGps;
  if (item.source === 'mpk') return strings.news.sourceMpk(strings.city.operator(city));
  return strings.news.sourceCity(strings.city.portal(city));
}

function noticeDate({ item, section }: Notice) {
  const start = section === 'planned' ? Date.parse(item.disruption?.valid_from ?? '') : NaN;
  if (Number.isFinite(start)) {
    return new Intl.DateTimeFormat(getLocaleSync(), { day: 'numeric', month: 'short', timeZone: 'Europe/Warsaw' }).format(start);
  }
  return item.pubDate ? formatNewsDate(item.pubDate) : item.dateLabel;
}

function NoticeLines({ lines, limit = lines.length }: { lines: string[]; limit?: number }) {
  const city = useActiveCityId();
  if (!lines.length) return null;
  return (
    <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5 }}>
      {lines.slice(0, limit).map((line) => (
        <RouteLineBadge key={line} leg={{ mode: 'bus', line }} cityId={city} compact />
      ))}
      {lines.length > limit && (
        <Text fontSize={12} color={scheme.onSurfaceVariant}>{`+${lines.length - limit}`}</Text>
      )}
    </View>
  );
}

function NoticeRow({ notice, city, onOpen }: {
  notice: Feed['notice']; city: CityId; onOpen: (item: MpkNewsItem) => void;
}) {
  const strings = useStrings();
  const { item, section, last } = notice;
  const s = strings.news;
  const urgent = section === 'urgent';
  const resolved = item.disruption?.is_resolved;
  const title = item.title.trim();
  const summary = (item.disruption?.glance?.problem || item.description).trim();
  const date = noticeDate(notice);
  const source = resolved ? s.resolved : noticeSource(item, city, strings);
  const meta = [source, date].filter(Boolean).join(' · ');
  const icon = urgent ? 'warning' : resolved ? 'check-circle' : section === 'planned' ? 'event' : 'announcement';
  const tone = urgent ? scheme.onWarningContainer : resolved ? scheme.success : scheme.onSecondaryContainer;
  return (
    <View>
      <Pressable label={[title, meta, ...item.lines].filter(Boolean).join(', ')} onPress={() => onOpen(item)}
        layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, minHeight: 64, paddingVertical: 13,
          paddingHorizontal: urgent ? 12 : 2, marginBottom: urgent && !last ? 6 : 0 }}
        style={urgent ? { background: scheme.surfaceContainer, cornerRadius: shape.large } : undefined}>
        <View layout={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
          style={{ background: urgent ? scheme.warningContainer : scheme.surfaceContainerHigh, cornerRadius: 12 }}>
          <Icon name={icon} size={19} color={tone} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 5 }}>
          <Text fontSize={urgent ? 17 : 15.5} lineHeight={22} fontWeight="bold" numberOfLines={3}
            color={scheme.onSurface}>{title}</Text>
          {!!meta && <Text fontSize={12} lineHeight={17} color={scheme.onSurfaceVariant}>{meta}</Text>}
          {section !== 'ended' && summary && summary !== title ? (
            <Text fontSize={13.5} lineHeight={19} numberOfLines={2} color={scheme.onSurfaceVariant}>{summary}</Text>
          ) : null}
          <NoticeLines lines={item.lines} limit={5} />
        </View>
        <Icon name="chevron-right" size={18} color={scheme.onSurfaceVariant} />
      </Pressable>
      {!urgent && !last && <View layout={{ marginLeft: 50 }}><Divider /></View>}
    </View>
  );
}

function NewsState({ icon, title, body, action }: {
  icon: IconName; title: string; body: string; action?: { label: string; onPress: () => void };
}) {
  return (
    <View layout={{ alignItems: 'flex-start', gap: 11, padding: 18, marginTop: 16 }}
      style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.extraLarge }}>
      <View layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        style={{ background: scheme.secondaryContainer, cornerRadius: 14 }}>
        <Icon name={icon} size={23} color={scheme.onSecondaryContainer} />
      </View>
      <Text fontSize={18} fontWeight="bold" color={scheme.onSurface}>{title}</Text>
      <Text fontSize={14} lineHeight={21} color={scheme.onSurfaceVariant}>{body}</Text>
      {action && <Button title={action.label} onPress={action.onPress} />}
    </View>
  );
}

export function News() {
  const { params } = useKilometrRoute<'News'>();
  const s = useStrings();
  const city = useActiveCityId();
  const nav = useKilometrNavigation();
  const insets = useSafeAreaInsets();
  const feedEntrance = useEntrance(0, 0, 1, 0.34, Boolean(params?.sharedId), true);
  const [feed] = useState(() => new ListDataSource<Feed>());
  const [items, setItems] = useState(() => getCachedNews() ?? []);
  const [lines, setLines] = useState<string[] | null>(null);
  const [scope, setScope] = useState<'all' | 'mine'>('all');
  const [lineFilter, setLineFilter] = useState<string | null>(null);
  const [showLines, setShowLines] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const update = (next: MpkNewsItem[] | null) => { if (active && next) setItems(next); };
    const unsub = subscribeNewsCache(() => update(getCachedNews()));
    setLoading(true);
    setError(false);
    void loadRecentRouteLines().then((next) => { if (active) setLines(next); }, () => { if (active) setLines([]); });
    void (async () => {
      update(getCachedNews() ?? await loadNewsCache(city));
      if (!active) return;
      const next = await fetchCityNews(controller.signal);
      update(next);
      if (active) void markNewsSeen(next).catch(() => undefined);
    })().catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); unsub(); };
  }, [city, revision]);

  const personal = useMemo(() => {
    const recent = new Set(lines);
    return items.filter((item) => newsTouchesLines(item, recent));
  }, [items, lines]);
  const scoped = scope === 'mine' ? personal : items;
  const filterLines = useMemo(() => [...new Set(scoped.flatMap((item) => item.lines))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), [scoped]);
  const effectiveFilter = lineFilter && filterLines.includes(lineFilter) ? lineFilter : null;
  const visible = useMemo(() => effectiveFilter
    ? scoped.filter((item) => item.lines.includes(effectiveFilter)) : scoped, [effectiveFilter, scoped]);

  useLayoutEffect(() => {
    const now = Date.now();
    const groups: Record<NoticeSection, MpkNewsItem[]> = { urgent: [], changes: [], planned: [], city: [], ended: [] };
    const seen = new Set<string>();
    for (const item of visible) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      groups[noticeSection(item, now)].push(item);
    }
    const titles: Record<NoticeSection, string> = {
      urgent: s.news.sectionUrgent, changes: s.news.sectionChanges, planned: s.news.sectionPlanned,
      city: s.news.sectionCity, ended: s.news.sectionEnded,
    };
    feed.replaceData((Object.keys(groups) as NoticeSection[]).flatMap((section) => {
      const group = groups[section];
      if (!group.length) return [];
      return [
        { type: 'heading' as const, key: `head:${section}`, data: titles[section] },
        ...group.map((item, index) => ({
          type: 'notice' as const, key: item.id, data: { item, section, last: index === group.length - 1 },
        })),
      ];
    }));
  }, [feed, s, visible]);

  const onOpen = useCallback((item: MpkNewsItem) => nav.push('Article', { item }), [nav]);
  const renderers: ListRenderers<Feed> = useMemo(() => ({
    heading: ({ item }) => (
      <Text fontSize={16} fontWeight="bold" color={scheme.onSurface}
        layout={{ paddingTop: 17, paddingBottom: 8, paddingHorizontal: 2 }}>{item.data}</Text>
    ),
    notice: ({ item }) => <NoticeRow notice={item.data as Feed['notice']} city={city} onOpen={onOpen} />,
  }), [city, onOpen]);

  const selectScope = (next: 'all' | 'mine') => {
    setScope(next);
    setLineFilter(null);
    setShowLines(false);
  };
  const selectFilter = (line: string | null) => {
    setLineFilter(line);
    setShowLines(false);
  };
  const search = () => nav.popTo('Planner', { openSearch: Date.now() });
  const waiting = (loading && !items.length) || (scope === 'mine' && lines === null);
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.news.title} subtitle={s.city.name(city)} back={nav.goBack}
        sharedId={params?.sharedId} loading={loading && !visible.length}>
        <IconButton icon="map" label={s.home.liveMapA11y} onPress={() => nav.push('LiveMap')} />
        <IconButton icon="refresh" label={s.news.refreshA11y} onPress={refresh} />
      </ScreenHeader>
      <View ref={feedEntrance} layout={{ flex: 1, paddingLeft: insets.left + 16, paddingRight: insets.right + 16,
        paddingBottom: insets.bottom, paddingTop: 4 }}>
        <AnimatedSegment<'all' | 'mine'> value={scope} onChange={selectScope} options={[
          { value: 'all', label: s.news.filterAll },
          { value: 'mine', label: s.news.filterMyLines },
        ]} />
        {filterLines.length > 0 && (
          <View layout={{ marginTop: 6 }}>
            <Pressable label={effectiveFilter ? s.news.forLine(effectiveFilter) : s.news.allLinesChip}
              selected={showLines} onPress={() => setShowLines(!showLines)}
              layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 6 }}>
              <Icon name="filter-list" size={19} color={effectiveFilter ? scheme.primary : scheme.onSurfaceVariant} />
              <Text fontSize={13.5} fontWeight="semibold" layout={{ flex: 1 }}
                color={effectiveFilter ? scheme.primary : scheme.onSurfaceVariant}>
                {effectiveFilter ? s.news.forLine(effectiveFilter) : s.news.allLinesChip}
              </Text>
              <DisclosureIcon expanded={showLines} size={18} />
            </Pressable>
            {showLines && (
              <ScrollView layout={{ height: 48, flexGrow: 0 }} showsHorizontalScrollIndicator={false}>
                <ScrollViewContent layout={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                  {[null, ...filterLines].map((line) => (
                    <LineChoice key={line ?? ''} label={line ?? s.news.allLinesChip}
                      selected={line === effectiveFilter} onPress={() => selectFilter(line)} />
                  ))}
                </ScrollViewContent>
              </ScrollView>
            )}
          </View>
        )}
        {error && items.length > 0 && (
          <Pressable label={s.news.refreshA11y} onPress={refresh}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, minHeight: 44, marginTop: 8 }}
            style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.medium }}>
            <Text fontSize={13} layout={{ flex: 1 }} color={scheme.onSurfaceVariant}>{s.news.cachedNotices}</Text>
            <Icon name="refresh" size={19} color={scheme.primary} />
          </Pressable>
        )}
        {visible.length > 0 ? (
          <List key={`${scope}:${effectiveFilter ?? ''}`} layout={{ flex: 1 }} dataSource={feed} renderers={renderers}
            estimatedItemSize={118} showsVerticalScrollIndicator={false} contentPadding={{ bottom: 18 }}
            refreshControl={{ refreshing: loading, onRefresh: refresh, tintColor: scheme.primary }} />
        ) : waiting ? (
          <View layout={{ gap: 12, paddingTop: 18 }}>
            <Text fontSize={13} color={scheme.onSurfaceVariant}>{s.news.loading}</Text>
            {[0, 1, 2].map((index) => <SkeletonPulse key={index} delay={index * 100}
              layout={{ height: 68 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }} />)}
          </View>
        ) : error && items.length === 0 ? (
          <NewsState icon="cloud-off" title={s.news.unavailableTitle} body={s.news.fetchFail}
            action={{ label: s.common.retry, onPress: refresh }} />
        ) : scope === 'mine' && !lines?.length ? (
          <NewsState icon="commute" title={s.news.filterNoHistoryTitle} body={s.news.filterNoHistoryBody}
            action={{ label: s.news.searchConnection, onPress: search }} />
        ) : scope === 'mine' ? (
          <NewsState icon="check-circle" title={s.news.filterEmptyTitle} body={s.news.filterEmptyBody}
            action={{ label: s.news.showAllNotices, onPress: () => selectScope('all') }} />
        ) : (
          <NewsState icon="announcement" title={s.news.emptyTitle} body={s.news.emptyCity(s.city.name(city))}
            action={{ label: s.news.refreshA11y, onPress: refresh }} />
        )}
      </View>
    </View>
  );
}

function LineChoice({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable label={label} selected={selected} haptic="selection" onPress={onPress}
      layout={{ minHeight: 44, minWidth: 44, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' }}
      style={{ background: selected ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.medium }}>
      <Text fontSize={13} fontWeight="bold" color={selected ? scheme.onPrimaryContainer : scheme.onSurfaceVariant}>{label}</Text>
    </Pressable>
  );
}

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

export function Article() {
  const { params: { item, fromMap } } = useKilometrRoute<'Article'>();
  const strings = useStrings();
  const s = strings.news;
  const navigation = useKilometrNavigation();
  const city = useActiveCityId();
  const url = normalizeArticleUrl(item.link);
  const disruption = item.disruption;
  const [loadOriginal, setLoadOriginal] = useState(!disruption);
  const [blocks, setBlocks] = useState<ArticleBlock[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error' | 'ready'>('idle');
  const [selectedLine, setSelectedLine] = useState<number | null>(0);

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

  const section = noticeSection(item, Date.now());
  const date = noticeDate({ item, section });
  const source = noticeSource(item, city, strings);
  const problem = (disruption?.glance?.problem || item.description).trim();
  const solution = disruption?.glance?.solution;
  const timeframe = disruption?.glance?.timeframe;
  const lineChanges = disruption?.line_changes ?? [];
  const corridor = disruption?.corridor;
  const affectedStops = disruption?.stops?.filter((stop) => stop.action === 'omitted').map((stop) => stop.name) ?? [];
  const mapMarker = useMemo(() => fromMap || !item.disruption ? undefined
    : buildLiveMapDisruptions([item], gtfsStore.cityId === city ? gtfsStore : null, null)[0], [city, fromMap, item]);
  const stateLabel = disruption?.is_resolved ? s.resolved
    : section === 'urgent' ? s.urgentChip : section === 'planned' ? s.sectionPlanned
      : section === 'ended' ? s.sectionEnded : undefined;
  const openExternal = () => {
    if (!url) return;
    void Linking.openURL(url).catch(() => navigation.navigate('LinkError', {
      title: s.openBrowser, message: s.articleFail,
    }));
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.noticeTitle} back={navigation.goBack}>
        {url && <IconButton icon="open-in-new" label={s.openBrowser} onPress={openExternal} />}
      </ScreenHeader>
      <Page horizontal={18} gap={19} showsVerticalScrollIndicator={false}>
        <View layout={{ gap: 10 }}>
          {stateLabel && (
            <Text fontSize={13} fontWeight="bold"
              color={section === 'urgent' ? scheme.warning : disruption?.is_resolved ? scheme.success : scheme.onSurfaceVariant}>
              {stateLabel}
            </Text>
          )}
          <Text fontSize={29} lineHeight={35} fontWeight="bold" color={scheme.onSurface}>{item.title}</Text>
          <Text fontSize={13} lineHeight={18} color={scheme.onSurfaceVariant}>
            {[source, date].filter(Boolean).join(' · ')}
          </Text>
          {timeframe && timeframe !== date && (
            <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Icon name="schedule" size={17} color={scheme.onSurfaceVariant} />
              <Text fontSize={13.5} layout={{ flex: 1 }} color={scheme.onSurface}>{timeframe}</Text>
            </View>
          )}
          <NoticeLines lines={item.lines} />
        </View>

        {!!problem && problem !== item.title.trim() && (
          <Text fontSize={16} lineHeight={24} color={scheme.onSurface}>{problem}</Text>
        )}
        {solution && (
          <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 11, padding: 14 }}
            style={{ background: scheme.secondaryContainer, cornerRadius: shape.large }}>
            <Icon name="alt-route" size={21} color={scheme.onSecondaryContainer} />
            <View layout={{ flex: 1, gap: 4 }}>
              <Text fontSize={14} fontWeight="bold" color={scheme.onSecondaryContainer}>
                {section === 'ended' ? s.detourLabel : s.detail.howToTravel}
              </Text>
              <Text fontSize={15} lineHeight={22} color={scheme.onSecondaryContainer}>{solution}</Text>
            </View>
          </View>
        )}
        {(mapMarker || section === 'urgent' || section === 'planned') && (
          <View layout={{ gap: 7 }}>
            {mapMarker && <Button icon="map" title={s.showOnLiveMap}
              onPress={() => navigation.push('LiveMap', { notice: mapMarker })} />}
            {(section === 'urgent' || section === 'planned') && (
              <Button icon="search" variant={mapMarker ? 'outlined' : 'tonal'} title={s.searchConnection}
                onPress={() => navigation.popTo('Planner', { openSearch: Date.now() })} />
            )}
          </View>
        )}

        {(corridor?.from_stop || corridor?.to_stop || affectedStops.length > 0) ? (
          <View layout={{ gap: 8 }}>
            <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>{s.detail.corridorLabel}</Text>
            <NoticeCorridor from={corridor?.from_stop} to={corridor?.to_stop} skipped={affectedStops} />
          </View>
        ) : null}
        {lineChanges.length > 0 && (
          <View layout={{ gap: 6 }}>
            <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>{s.detail.linesSection}</Text>
            <View style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.large }}
              layout={{ paddingHorizontal: 13 }}>
              {lineChanges.map((entry, index) => {
                const expanded = selectedLine === index;
                const label = changeLabel(entry.change, s.detail);
                const direction = entry.direction ? s.detail.directionPrefix(formatStopTitle(entry.direction)) : undefined;
                return (
                  <View key={`${entry.line}:${index}`}>
                    {index > 0 && <Divider />}
                    <Pressable label={[s.forLine(entry.line), label, direction].filter(Boolean).join(', ')}
                      selected={expanded} onPress={() => setSelectedLine(expanded ? null : index)}
                      layout={{ minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 9, paddingVertical: 8 }}>
                      <NoticeLines lines={[entry.line]} />
                      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text fontSize={14} fontWeight="bold" color={scheme.onSurface}>{label}</Text>
                        {direction && <Text fontSize={12.5} color={scheme.onSurfaceVariant}>{direction}</Text>}
                      </View>
                      <DisclosureIcon expanded={expanded} size={19} />
                    </Pressable>
                    {expanded && (
                      <View layout={{ gap: 8, paddingTop: 1, paddingBottom: 8 }}>
                        {!!entry.details && <Text fontSize={14} lineHeight={21} color={scheme.onSurface}>{entry.details}</Text>}
                        <NoticeCorridor from={entry.from_stop} to={entry.to_stop} skipped={entry.omitted_stops}
                          via={entry.via} replacement={entry.replacement_line} />
                        {entry.temporary_stops?.length > 0 && (
                          <Text fontSize={13.5} lineHeight={20} color={scheme.onSurfaceVariant}>
                            {`${s.detail.temporaryStopsLabel} · ${entry.temporary_stops.map(formatStopTitle).join(', ')}`}
                          </Text>
                        )}
                        <Pressable label={s.detail.openLineTimetableA11y(entry.line)}
                          onPress={() => navigation.push('Line', { routeId: '', line: entry.line })}
                          layout={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                          <Icon name="schedule" size={17} color={scheme.primary} />
                          <Text fontSize={13.5} fontWeight="semibold" color={scheme.primary}>{strings.lineTimetable.title}</Text>
                          <Icon name="chevron-right" size={16} color={scheme.primary} />
                        </Pressable>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {disruption?.free_transit?.active && (
          <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 11, padding: 14 }}
            style={{ background: scheme.primaryContainer, cornerRadius: shape.large }}>
            <Icon name="confirmation-number" size={21} color={scheme.onPrimaryContainer} />
            <View layout={{ flex: 1, gap: 4 }}>
              <Text fontSize={14} fontWeight="bold" color={scheme.onPrimaryContainer}>{s.freeTransitTitle}</Text>
              <Text fontSize={14.5} lineHeight={21} color={scheme.onPrimaryContainer}>{disruption.free_transit.summary}</Text>
            </View>
          </View>
        )}

        {disruption?.ticket_honoring?.active && (
          <View layout={{ gap: 6 }}>
            <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>{s.detail.ticketHonoring}</Text>
            <Text fontSize={14} lineHeight={21} color={scheme.onSurfaceVariant}>{disruption.ticket_honoring.summary}</Text>
          </View>
        )}

        {disruption?.stops && disruption.stops.length > 0 && (
          <View layout={{ gap: 8 }}>
            <Text fontSize={17} fontWeight="bold" color={scheme.onSurface}>{s.stopsSectionTitle}</Text>
            <View style={{ background: scheme.surfaceContainerLow, cornerRadius: shape.large }}
              layout={{ paddingHorizontal: 13 }}>
              {disruption.stops.map((stop, index) => {
                const actionText = stop.action === 'replaced_by' && stop.replaced_by
                  ? s.stopActionReplacedBy(formatStopTitle(stop.replaced_by))
                  : stopActionLabel(stop.action, s);
                const heading = [
                  formatStopTitle(stop.name),
                  stop.platform_code ? s.stopPlatformBadge(stop.platform_code) : undefined,
                ].filter(Boolean).join(' · ');
                const replaced = stop.replaced_by && stop.action !== 'replaced_by'
                  ? s.stopActionReplacedBy(formatStopTitle(stop.replaced_by))
                  : undefined;
                const actionColor = stop.action === 'omitted' || stop.action === 'replaced_by'
                  ? scheme.warning
                  : stop.action === 'restored'
                    ? scheme.success
                    : scheme.primary;
                return (
                  <View key={`${stop.name}:${stop.platform_code ?? ''}:${index}`}>
                    {index > 0 && <Divider />}
                    <View layout={{ gap: 4, paddingVertical: 11 }}>
                      <View layout={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
                        <Text fontSize={14.5} lineHeight={20} fontWeight="bold" color={scheme.onSurface} layout={{ flex: 1, minWidth: 0 }}>
                          {heading}
                        </Text>
                        <Text fontSize={12.5} fontWeight="semibold" color={actionColor} layout={{ flexShrink: 1 }}>
                          {actionText}
                        </Text>
                      </View>
                      {!!stop.details && (
                        <Text fontSize={13.5} lineHeight={19} color={scheme.onSurfaceVariant}>{stop.details}</Text>
                      )}
                      {!!replaced && (
                        <Text fontSize={13} fontWeight="semibold" color={scheme.onSurface}>{replaced}</Text>
                      )}
                      {stop.lines.length > 0 && <NoticeLines lines={stop.lines} limit={6} />}
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {disruption && item.description && item.description.trim() !== problem && (
          <Text fontSize={14} lineHeight={21} color={scheme.onSurfaceVariant}>{item.description}</Text>
        )}
        {disruption && url && (
          <Pressable label={loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            selected={loadOriginal} onPress={() => setLoadOriginal(!loadOriginal)}
            layout={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 48, paddingVertical: 6 }}>
            <Icon name="description" size={18} color={scheme.onSurfaceVariant} />
            <Text fontSize={14} fontWeight="semibold" layout={{ flex: 1 }} color={scheme.onSurface}>
              {loadOriginal ? s.detail.originalNoticeHide : s.detail.originalNoticeShow}
            </Text>
            <DisclosureIcon expanded={loadOriginal} size={18} />
          </Pressable>
        )}
        {loadOriginal && url && (
          <View layout={{ gap: 12 }}>
            {status === 'loading' && <Text color={scheme.onSurfaceVariant}>{s.loading}</Text>}
            {status === 'error' && <Text color={scheme.error}>{s.articleFail}</Text>}
            {status === 'ready' && !blocks.length && <Text color={scheme.onSurfaceVariant}>{s.articleEmpty}</Text>}
            {status === 'ready' && blocks.filter((block) => {
              const text = block.text.trim();
              return text !== item.title.trim() && text !== problem;
            }).map((block, index) => (
              <Text key={index} fontSize={block.kind === 'h' ? type.titleLarge.fontSize : type.bodyLarge.fontSize}
                lineHeight={block.kind === 'h' ? 28 : 24} fontWeight={block.kind === 'h' ? 'semibold' : 'regular'}
                color={scheme.onSurface}>{block.text}</Text>
            ))}
          </View>
        )}
      </Page>
    </View>
  );
}

function NoticeCorridor({ from, to, skipped, via, replacement }: {
  from?: string | null; to?: string | null; skipped?: string[]; via?: string[] | null; replacement?: string | null;
}) {
  const { news: s } = useStrings();
  const endpoints = [from, to].filter((stop): stop is string => Boolean(stop)).map(formatStopTitle);
  return (
    <>
      {endpoints.length > 0 && (
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
          {endpoints.map((stop, idx) => (
            <View key={`${stop}-${idx}`} layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              {idx > 0 && <Icon name="arrow-forward" size={14} color={scheme.onSurface} />}
              <Text fontSize={14} lineHeight={21} fontWeight="semibold" color={scheme.onSurface}>{stop}</Text>
            </View>
          ))}
        </View>
      )}
      {!!via?.length && (
        <View layout={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
          <Text fontSize={13.5} lineHeight={20} color={scheme.onSurfaceVariant}>{`${s.detail.viaLabel} ·`}</Text>
          {via.map(formatStopTitle).map((stop, idx) => (
            <View key={`${stop}-${idx}`} layout={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              {idx > 0 && <Icon name="arrow-forward" size={13} color={scheme.onSurfaceVariant} />}
              <Text fontSize={13.5} lineHeight={20} color={scheme.onSurfaceVariant}>{stop}</Text>
            </View>
          ))}
        </View>
      )}
      {!!skipped?.length && <Text fontSize={13.5} lineHeight={20} color={scheme.onSurfaceVariant}>
        {`${s.detail.omittedLabel} · ${skipped.map(formatStopTitle).join(', ')}`}
      </Text>}
      {replacement && (
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          <NoticeLines lines={[replacement]} />
          <Text fontSize={13.5} fontWeight="semibold" color={scheme.primary}>{s.replacementBus}</Text>
        </View>
      )}
    </>
  );
}
