import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import {
  ensureWilgaReady, getWilgaState, hasDownloadedWilga, subscribeWilgaState,
} from '../../src/services/bikeNavigation/wilgaVoiceEngine';
import { getCity, hasPoiDatabase } from '../../src/cities';
import { useActiveCityId } from '../../src/services/cityStore';
import { getDataStatus, importGtfsFromNetwork, refreshDataStatus, subscribeDataStatus, type DataStatus } from '../../src/services/dataManager';
import { copyReportToClipboard, diagOverall, runDiagnostics, type DiagItem, type DiagLevel, type DiagResult } from '../../src/services/diagnostics';
import { getMapDownloadGate, getTimetableDownloadGate, remainingHours } from '../../src/services/downloadLimits';
import {
  downloadNationalTimetable, ensureNationalTimetable, getNationalTimetableState, subscribeNationalTimetable,
  type NationalTimetableState,
} from '../../src/services/nationalTimetable';
import {
  deleteOfflineMap, downloadOfflineMap, getOfflineMapState, listDownloadedMaps, type DownloadedMap,
  type OfflineMapState, type OfflineMapProgress,
} from '../../src/services/offlineMap';
import {
  deleteCityPoiDb, downloadCityPoiDb, ensureCityPoiDb, getPoiDbState, subscribePoiDbState, type PoiDbState,
} from '../../src/services/poiSync';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card, CardTitle, IconWell, ProgressBar, SectionLabel } from './Controls';
import { Icon, type IconName } from './icons';
import { Page, Pressable } from './layout';
import { useStrings } from './locale';
import { ScreenHeader } from './ConnectionVisuals';
import { useKilometrNavigation } from './navigation';

const offlineMapListeners = new Set<() => void>();

function notifyOfflineMapsChanged() {
  for (const listener of [...offlineMapListeners]) listener();
}

function dataStatusLabel(status: DataStatus, s: ReturnType<typeof useStrings>['settings']): string {
  switch (status.state) {
    case 'empty': return s.dataEmpty;
    case 'downloading': return s.dataDownloading(Math.round(status.progress * 100));
    case 'importing': return s.dataStep(status.step, Math.round(status.progress * 100));
    case 'ready': return s.dataReady(status.stops, status.trips);
    case 'error': return s.dataError(status.message);
  }
}

function formatEndDate(endDate: string | null): string {
  if (!endDate || !/^\d{8}$/.test(endDate)) return '';
  return `${endDate.slice(6, 8)}.${endDate.slice(4, 6)}.${endDate.slice(0, 4)}`;
}

function CityTimetableCard() {
  const strings = useStrings();
  const s = strings.settings;
  const cityId = useActiveCityId();
  const operator = strings.city.operatorShort(cityId);
  const feeds = strings.city.feeds(cityId);
  const status = useSyncExternalStore(subscribeDataStatus, getDataStatus);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState('');
  const hasTimetable = status.state === 'ready';
  const downloading = busy || status.state === 'downloading' || status.state === 'importing';

  useEffect(() => { void refreshDataStatus().catch(() => undefined); }, [cityId]);

  async function download() {
    if (downloading) return;
    setBusy(true);
    setOutcome('');
    try {
      const result = await importGtfsFromNetwork();
      if (result === 'updated') setOutcome(s.downloadDone);
      else if (result === 'upToDate') setOutcome(s.downloadUpToDate);
      else if (result === 'keptLocal') setOutcome(s.downloadKeptLocal);
      else if (result === 'cooldown') {
        const gate = await getTimetableDownloadGate();
        setOutcome(s.downloadCooldown(gate.allowed ? 1 : remainingHours(gate.retryAfterMs)));
      }
    } catch (error) {
      setOutcome(error instanceof Error ? error.message : s.downloadFailFallback);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card gap={12} padding={16}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <IconWell icon="directions-bus" size={38} iconSize={19} radius={13}
          background={hasTimetable ? scheme.primaryContainer : scheme.surfaceContainerHigh}
          color={hasTimetable ? scheme.onPrimaryContainer : scheme.primary} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <CardTitle>{s.dataTitle(operator)}</CardTitle>
          <Text fontSize={type.bodySmall.fontSize} lineHeight={17}
            color={status.state === 'error' ? scheme.error : hasTimetable ? scheme.success : scheme.onSurfaceVariant}>
            {dataStatusLabel(status, s)}
          </Text>
        </View>
      </View>
      <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.dataHint(feeds)}</Text>
      {status.state === 'downloading' && <ProgressBar progress={status.progress} />}
      {status.state === 'importing' && <ProgressBar progress={status.progress} indeterminate />}
      <Button variant={hasTimetable ? 'ghost' : 'tonal'} icon="download" disabled={downloading}
        title={downloading ? dataStatusLabel(status, s) : hasTimetable ? s.downloadReady : s.downloadEmpty}
        onPress={() => { void download(); }} />
      {outcome && <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{outcome}</Text>}
    </Card>
  );
}

function NationalRailCard() {
  const s = useStrings().settings;
  const [state, setState] = useState<NationalTimetableState>(getNationalTimetableState());

  useEffect(() => {
    const unsubscribe = subscribeNationalTimetable(setState);
    if (getNationalTimetableState().phase === 'idle') void ensureNationalTimetable().catch(() => undefined);
    return unsubscribe;
  }, []);

  const ready = state.phase === 'ready';
  const downloading = state.phase === 'downloading';
  const checking = state.phase === 'checking';
  const busy = downloading || checking;
  const status = downloading ? s.dataDownloading(Math.round(state.progress * 100))
    : checking ? s.railChecking
      : ready ? s.railReady(formatEndDate(state.endDate))
        : state.phase === 'error' ? s.downloadFailTitle : s.railEmpty;

  return (
    <Card gap={12} padding={16}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <IconWell icon="train" size={38} iconSize={19} radius={13}
          background={ready ? scheme.primaryContainer : scheme.surfaceContainerHigh}
          color={ready ? scheme.onPrimaryContainer : scheme.primary} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <CardTitle>{s.railTitle}</CardTitle>
          <Text fontSize={type.bodySmall.fontSize} lineHeight={17}
            color={state.phase === 'error' ? scheme.error : ready ? scheme.success : scheme.onSurfaceVariant}>
            {status}
          </Text>
        </View>
      </View>
      <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.railHint}</Text>
      {downloading && <ProgressBar progress={state.progress} />}
      {checking && <ProgressBar progress={0} indeterminate />}
      <Button variant={ready ? 'ghost' : 'tonal'} icon="download" disabled={busy}
        title={busy ? status : ready ? s.railCheck : s.railDownload}
        onPress={() => { void downloadNationalTimetable().catch(() => undefined); }} />
    </Card>
  );
}

function PoiDatabaseCard() {
  const strings = useStrings();
  const s = strings.settings;
  const cityId = useActiveCityId();
  const supported = hasPoiDatabase(cityId);
  const [state, setState] = useState<PoiDbState>(() => getPoiDbState(cityId));
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    setState(getPoiDbState(cityId));
    const unsubscribe = subscribePoiDbState((updatedCity, nextState) => {
      if (updatedCity === cityId) setState(nextState);
    });
    if (supported) void ensureCityPoiDb(cityId).catch(() => undefined);
    return unsubscribe;
  }, [cityId, supported]);

  if (!supported) return null;
  const city = strings.city.name(cityId);
  const cityGen = strings.city.gen(cityId);
  const ready = state.phase === 'ready';
  const downloading = state.phase === 'downloading';
  const checking = state.phase === 'checking';
  const busy = downloading || checking;
  const pct = downloading ? Math.round(state.progress * 100) : 0;
  const status = downloading ? s.poiDbDownloading(pct)
    : checking ? s.poiDbChecking
      : ready ? `${s.poiDbReady(state.count)}${state.sizeBytes ? ` (${Math.max(1, Math.round(state.sizeBytes / 1048576))} MB)` : ''}`
        : state.phase === 'error' ? s.poiDbError : s.poiDbEmpty;

  return (
    <Card gap={14}>
      <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <IconWell icon="place" size={36} iconSize={18} background={scheme.surfaceContainerHigh} color={scheme.primary} />
        <View layout={{ flex: 1, gap: 4 }}>
          <CardTitle>{s.poiDbTitle(city)}</CardTitle>
          <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={scheme.onSurfaceVariant}>{s.poiDbHint(cityGen)}</Text>
        </View>
      </View>
      <Text fontSize={type.bodyMedium.fontSize} color={state.phase === 'error' ? scheme.error : scheme.onSurface}>{status}</Text>
      {downloading && <ProgressBar progress={state.progress} />}
      <View layout={{ flexDirection: 'row', gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Button variant={ready ? 'ghost' : 'tonal'} icon="download" disabled={busy}
            title={busy ? status : ready ? s.poiDbCheck : s.poiDbDownload}
            onPress={() => { void downloadCityPoiDb(cityId).catch(() => undefined); }} />
        </View>
        {ready && !busy && (
          <Pressable label={confirming ? s.poiDbDeleteConfirm : s.poiDbDelete}
            onPress={() => {
              if (!confirming) setConfirming(true);
              else {
                setConfirming(false);
                void deleteCityPoiDb(cityId).catch(() => undefined);
              }
            }}
            layout={{ width: 52, height: 52, alignItems: 'center', justifyContent: 'center' }}
            style={{ background: scheme.surfaceContainerHighest, cornerRadius: 12 }}>
            <Icon name="delete" size={20} color={scheme.error} />
          </Pressable>
        )}
      </View>
      {confirming && (
        <View layout={{ gap: 8 }}>
          <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.poiDbDeleteBody}</Text>
          <Button variant="error" title={s.poiDbDeleteConfirm} onPress={() => {
            setConfirming(false);
            void deleteCityPoiDb(cityId).catch(() => undefined);
          }} />
        </View>
      )}
    </Card>
  );
}

function OfflineMapCard() {
  const strings = useStrings();
  const s = strings.settings;
  const cityId = useActiveCityId();
  const tilePackMB = getCity(cityId).tilePackMB;
  const city = strings.city.name(cityId);
  const cityGen = strings.city.gen(cityId);
  const [state, setState] = useState<OfflineMapState | null>(null);
  const [others, setOthers] = useState<DownloadedMap[]>([]);
  const [cooldownMs, setCooldownMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState('');

  const refresh = useCallback(async () => {
    const [mapState, otherMaps, gate] = await Promise.all([
      getOfflineMapState(cityId), listDownloadedMaps(cityId), getMapDownloadGate(cityId),
    ]);
    setState(mapState);
    setOthers(otherMaps);
    setCooldownMs(gate.allowed ? 0 : gate.retryAfterMs);
  }, [cityId]);

  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);

  async function download() {
    if (busy) return;
    setBusy(true);
    setProgress(0);
    setMessage('');
    try {
      const result = await downloadOfflineMap((event: OfflineMapProgress) => setProgress(event.progress), cityId);
      if (!result.ok) setMessage(s.offlineMapFailBody);
      notifyOfflineMapsChanged();
      await refresh();
    } catch {
      setMessage(s.offlineMapFailBody);
    } finally {
      setBusy(false);
    }
  }

  const ready = state === 'ready';
  const invalid = state === 'invalid';
  const hint = ready ? s.offlineMapReady(cityGen)
    : invalid ? s.offlineMapInvalid(cityGen)
      : cooldownMs > 0 ? s.offlineMapCooldownBody(Math.max(1, Math.ceil(cooldownMs / 86400000)))
        : s.offlineMapHint(cityGen, tilePackMB);

  return (
    <Card gap={14}>
      <View layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
        <IconWell icon="map" size={36} iconSize={18} background={scheme.surfaceContainerHigh} color={scheme.primary} />
        <View layout={{ flex: 1, gap: 4 }}>
          <CardTitle>{s.offlineMapTitle(city)}</CardTitle>
          <Text fontSize={type.bodyMedium.fontSize} lineHeight={21} color={scheme.onSurfaceVariant}>{hint}</Text>
        </View>
      </View>
      {busy && (
        <View layout={{ gap: 8 }}>
          <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface}>{s.offlineMapDownloading(Math.round(progress * 100))}</Text>
          <ProgressBar progress={progress} />
        </View>
      )}
      {ready ? (
        confirming ? (
          <Card gap={10} padding={14}>
            <Text fontSize={type.bodyMedium.fontSize} color={scheme.onSurface}>{s.offlineMapDeleteTitle}</Text>
            <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.offlineMapDeleteBody(tilePackMB, false)}</Text>
            <View layout={{ flexDirection: 'row', gap: 8 }}>
              <View layout={{ flex: 1 }}>
                <Button variant="outlined" title={strings.common.cancel} onPress={() => setConfirming(false)} />
              </View>
              <View layout={{ flex: 1 }}>
                <Button variant="error" title={s.offlineMapDelete} onPress={() => {
                  setConfirming(false);
                  void deleteOfflineMap(cityId).then(() => {
                    notifyOfflineMapsChanged();
                    return refresh();
                  }).catch(() => setMessage(s.offlineMapFailBody));
                }} />
              </View>
            </View>
          </Card>
        ) : (
          <Button variant="ghost" icon="delete" title={s.offlineMapDelete} onPress={() => setConfirming(true)} />
        )
      ) : !invalid && cooldownMs === 0 && !busy ? (
        <Button variant="tonal" icon="download" title={s.offlineMapDownload} onPress={() => { void download(); }} />
      ) : null}
      {message && <Text fontSize={type.bodySmall.fontSize} color={scheme.error}>{message}</Text>}
      {others.length > 0 && (
        <View layout={{ gap: 8 }}>
          <Text fontSize={type.labelLarge.fontSize} fontWeight="semibold" color={scheme.onSurfaceVariant}>{s.offlineMapOthersTitle}</Text>
          {others.map((entry) => (
            <View key={entry.cityId} layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 }}
              style={{ background: scheme.surfaceContainer, cornerRadius: 12 }}>
              <Text fontSize={type.bodyMedium.fontSize} layout={{ flex: 1 }} color={scheme.onSurface}>{strings.city.name(entry.cityId)}</Text>
              <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.offlineMapSize(entry.sizeMB)}</Text>
              <Pressable label={s.offlineMapDeleteCityA11y(strings.city.name(entry.cityId))}
                onPress={() => {
                  void deleteOfflineMap(entry.cityId).then(() => {
                    notifyOfflineMapsChanged();
                    return refresh();
                  }).catch(() => undefined);
                }}
                layout={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name="delete" size={18} color={scheme.error} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

function levelColor(level: DiagLevel) {
  return level === 'ok' ? scheme.success : level === 'warn' ? scheme.warning : scheme.error;
}

function levelIcon(level: DiagLevel): IconName {
  return level === 'ok' ? 'check-circle' : level === 'warn' ? 'warning' : 'error';
}

function DiagnosticsCard() {
  const s = useStrings().settings;
  const [result, setResult] = useState<DiagResult | null>(null);
  const [running, setRunning] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState('');
  const [fixing, setFixing] = useState(false);

  async function run() {
    if (running || fixing) return;
    setRunning(true);
    setCopied('');
    try { setResult(await runDiagnostics()); } finally { setRunning(false); }
  }

  async function fix() {
    if (running || fixing) return;
    setFixing(true);
    try {
      await importGtfsFromNetwork();
      await refreshDataStatus().catch(() => undefined);
      setResult(await runDiagnostics());
    } catch {
      // Brak sieci albo przerwane pobieranie: wynik diagnostyki zostaje bez zmian.
    } finally { setFixing(false); }
  }

  const overall = result ? diagOverall(result) : null;
  const levelWord = (item: DiagItem) => item.level === 'ok' ? s.diagOk : item.level === 'warn' ? s.diagWarn : s.diagError;

  return (
    <Card gap={14}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <IconWell icon="cleaning-services" size={40} background={scheme.secondaryContainer} color={scheme.onSecondaryContainer} />
        <View layout={{ flex: 1, gap: 2 }}>
          <CardTitle>{s.diagTitle}</CardTitle>
          <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.diagHint}</Text>
        </View>
      </View>
      {result?.items.map((item) => (
        <View key={item.id} layout={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 4 }}>
          <Icon name={levelIcon(item.level)} size={20} color={levelColor(item.level)} />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={type.bodyMedium.fontSize} fontWeight="medium" color={scheme.onSurface}>{item.title}</Text>
            {item.detail && <Text fontSize={type.bodySmall.fontSize} lineHeight={17} color={scheme.onSurfaceVariant}>{item.detail}</Text>}
          </View>
          <Text fontSize={type.labelSmall.fontSize} fontWeight="semibold" color={levelColor(item.level)}>{levelWord(item)}</Text>
        </View>
      ))}
      {(running || fixing) && <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.diagRunning}</Text>}
      <Button variant="ghost" icon="cleaning-services" disabled={running || fixing}
        title={result ? s.diagRerun : s.diagRun} onPress={() => { void run(); }} />
      {result && (
        <View layout={{ gap: 8 }}>
          {overall !== 'ok' && <Button variant="tonal" icon="download" disabled={running || fixing} title={s.diagFix} onPress={() => { void fix(); }} />}
          <Button variant="outlined" icon="content-copy" disabled={copying || running || fixing}
            title={copied || s.diagCopy} onPress={() => {
              setCopying(true);
              void copyReportToClipboard(result).then((ok) => setCopied(ok ? s.diagCopied : s.diagCopyFail))
                .finally(() => setCopying(false));
            }} />
        </View>
      )}
    </Card>
  );
}

function StorageOverviewCard() {
  const strings = useStrings();
  const s = strings.settings;
  const cityId = useActiveCityId();
  const [mapsMb, setMapsMb] = useState(0);
  const [poiMb, setPoiMb] = useState(0);

  useEffect(() => {
    let active = true;
    const refreshMaps = () => {
      void listDownloadedMaps(cityId).then((all) => {
        if (!active) return;
        setMapsMb(all.reduce((sum, entry) => sum + (entry.sizeMB || 0), 0));
      }).catch(() => undefined);
    };
    refreshMaps();
    offlineMapListeners.add(refreshMaps);
    const poiState = getPoiDbState(cityId);
    setPoiMb(poiState.phase === 'ready' && poiState.sizeBytes ? Math.max(1, Math.round(poiState.sizeBytes / 1048576)) : 0);
    const unsub = subscribePoiDbState((updatedCity, nextState) => {
      if (updatedCity === cityId) {
        setPoiMb(nextState.phase === 'ready' && nextState.sizeBytes ? Math.max(1, Math.round(nextState.sizeBytes / 1048576)) : 0);
      }
    });
    return () => {
      active = false;
      offlineMapListeners.delete(refreshMaps);
      unsub();
    };
  }, [cityId]);

  const totalMb = mapsMb + poiMb;
  if (totalMb <= 0) return null;

  return (
    <Card gap={12} padding={16}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>
          {s.storageSummaryTitle}
        </Text>
        <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.primary}>
          {s.offlineMapSize(totalMb)}
        </Text>
      </View>
      <View layout={{ flexDirection: 'row', height: 8, gap: 3, overflow: 'hidden' }}
        style={{ background: scheme.surfaceContainerHighest, cornerRadius: shape.full }}>
        {mapsMb > 0 && (
          <View layout={{ flex: mapsMb }} style={{ background: scheme.primary, cornerRadius: shape.full }} />
        )}
        {poiMb > 0 && (
          <View layout={{ flex: poiMb }} style={{ background: scheme.tertiary, cornerRadius: shape.full }} />
        )}
      </View>
      <View layout={{ flexDirection: 'row', flexWrap: 'wrap', gap: 14 }}>
        {mapsMb > 0 && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View layout={{ width: 8, height: 8 }} style={{ background: scheme.primary, cornerRadius: 4 }} />
            <Text fontSize={12} color={scheme.onSurfaceVariant}>
              {`${s.offlineMapShort} · ${s.offlineMapSize(mapsMb)}`}
            </Text>
          </View>
        )}
        {poiMb > 0 && (
          <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <View layout={{ width: 8, height: 8 }} style={{ background: scheme.tertiary, cornerRadius: 4 }} />
            <Text fontSize={12} color={scheme.onSurfaceVariant}>
              {`${strings.liveMap.filterPois} · ${s.offlineMapSize(poiMb)}`}
            </Text>
          </View>
        )}
      </View>
    </Card>
  );
}

function BikeVoiceCard() {
  const { bike: s } = useStrings();
  const voice = useSyncExternalStore(subscribeWilgaState, getWilgaState);
  const [downloaded, setDownloaded] = useState(false);

  useEffect(() => {
    let active = true;
    void hasDownloadedWilga().then((cached) => { if (active) setDownloaded(cached); });
    return () => { active = false; };
  }, []);

  const busy = voice.phase === 'downloading' || voice.phase === 'warming';
  const ready = voice.phase === 'ready' || (downloaded && voice.phase === 'idle');
  const failed = voice.phase === 'error' || voice.phase === 'unavailable';
  const status = voice.phase === 'downloading' ? s.navVoiceDownloading(Math.round(voice.progress * 100))
    : voice.phase === 'warming' ? s.navVoiceWarming
    : failed ? s.navVoiceError
    : ready ? s.navVoiceDownloaded
    : undefined;

  return (
    <Card gap={12} padding={16}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <IconWell icon="volume-up" size={38} iconSize={19} radius={13}
          background={ready ? scheme.primaryContainer : scheme.surfaceContainerHigh}
          color={ready ? scheme.onPrimaryContainer : scheme.primary} />
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          <CardTitle>{s.navVoiceOfflineTitle}</CardTitle>
          {status && (
            <Text fontSize={type.bodySmall.fontSize} lineHeight={17}
              color={failed ? scheme.error : ready ? scheme.success : scheme.onSurfaceVariant}>{status}</Text>
          )}
        </View>
      </View>
      {!ready && <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.navVoiceOfflineHint}</Text>}
      {voice.phase === 'downloading' && <ProgressBar progress={voice.progress} />}
      {voice.phase === 'warming' && <ProgressBar progress={0} indeterminate />}
      {!ready && !busy && (
        <Button variant="tonal" icon="download" title={s.navVoiceDownload} onPress={() => { void ensureWilgaReady(); }} />
      )}
      <Text fontSize={type.bodySmall.fontSize} color={scheme.onSurfaceVariant}>{s.navVoiceCredit}</Text>
    </Card>
  );
}

export function Timetable() {
  const strings = useStrings();
  const s = strings.settings;
  const nav = useKilometrNavigation();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.offlineTitle} back={nav.goBack} />
      <Page horizontal={14} gap={12}>
        <StorageOverviewCard />
        <SectionLabel>{s.sectionOffline}</SectionLabel>
        <CityTimetableCard />
        <NationalRailCard />
        <PoiDatabaseCard />
        <OfflineMapCard />
        <BikeVoiceCard />
        <DiagnosticsCard />
      </Page>
    </View>
  );
}
