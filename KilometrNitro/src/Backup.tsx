import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { applyBackup, exportBackupToFile, pickBackupFile, previewBackupCounts, type BackupCounts, type BackupData } from '../../src/services/backup';
import { scheme } from '../../src/theme/scheme';
import { shape, type } from '../../src/theme/material';
import { Button, Card } from './Controls';
import { Page } from './layout';
import { useStrings } from './locale';
import { ScreenHeader } from './ConnectionVisuals';
import { useKilometrNavigation } from './navigation';

function summarize(counts: BackupCounts, summary: (places: number, routes: number, trips: number) => string) {
  return summary(counts.places, counts.savedRoutes, counts.tripHistory);
}

export function BackupCard({ onDataChanged }: { onDataChanged?: () => void }) {
  const strings = useStrings();
  const s = strings.settings;
  const y = strings.yourData;
  const [counts, setCounts] = useState<BackupCounts>();
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);
  const [pending, setPending] = useState<{ data: BackupData; summary: string }>();
  const [message, setMessage] = useState('');

  useEffect(() => {
    let alive = true;
    void previewBackupCounts().then((value) => { if (alive) setCounts(value); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  const empty = counts !== undefined && counts.places === 0 && counts.savedRoutes === 0 && counts.tripHistory === 0;

  async function doExport() {
    if (busy) return;
    setBusy('export');
    setMessage('');
    try {
      const result = await exportBackupToFile(null);
      setMessage(result.shared ? s.backupExportDoneTitle : s.backupExportDoneBody(result.path));
    } catch (error) {
      const reason = error instanceof Error ? error.message : s.backupExportFailFallback;
      setMessage(`${s.backupExportFailTitle}: ${s.backupExportFailBody(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  async function doImport() {
    if (busy) return;
    setBusy('import');
    setMessage('');
    try {
      const result = await pickBackupFile();
      if (!result) return;
      if (result.ok) {
        if (result.empty) setMessage(s.backupImportNothing);
        else setPending({ data: result.envelope.data, summary: summarize(result.counts, s.backupCurrent) });
      } else {
        const errors = {
          noFile: s.backupFailNoFile, unreadable: s.backupFailUnreadable,
          notBackup: s.backupFailNotBackup, schemaTooNew: s.backupFailSchemaTooNew,
        };
        setMessage(errors[result.reason]);
      }
    } catch {
      setMessage(s.backupFailUnreadable);
    } finally {
      setBusy(null);
    }
  }

  async function applyPending() {
    if (!pending) return;
    setBusy('import');
    try {
      const next = await applyBackup(pending.data);
      setPending(undefined);
      setCounts(next);
      setMessage(`${s.backupImportDoneTitle}: ${s.backupImportDoneBody(summarize(next, s.backupCurrent))}`);
      onDataChanged?.();
    } catch {
      setMessage(s.backupFailUnreadable);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card gap={14}>
      <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" color={scheme.onSurface}>{y.backupSectionTitle}</Text>
      <Text fontSize={type.bodyMedium.fontSize} lineHeight={20} color={scheme.onSurfaceVariant}>{s.backupHint}</Text>
      {counts && !empty && (
        <View layout={{ flexDirection: 'row', gap: 8 }}>
          <CountChip value={counts.places} label={y.placesShort} />
          <CountChip value={counts.savedRoutes} label={y.routesShort} />
          <CountChip value={counts.tripHistory} label={y.historyShort} />
        </View>
      )}
      {empty && <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.backupEmpty}</Text>}
      {pending ? (
        <View layout={{ gap: 10, padding: 14 }} style={{ background: scheme.surfaceContainer, cornerRadius: shape.medium }}>
          <Text fontSize={type.titleSmall.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.backupImportConfirmTitle}</Text>
          <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>
            {s.backupImportConfirmBody(pending.summary)}
          </Text>
          <View layout={{ flexDirection: 'row', gap: 8 }}>
            <View layout={{ flex: 1 }}>
              <Button variant="tonal" title={s.backupImportAction} disabled={busy !== null} onPress={() => { void applyPending(); }} />
            </View>
            <View layout={{ flex: 1 }}>
              <Button variant="outlined" title={s.backupImportCancel} disabled={busy !== null} onPress={() => setPending(undefined)} />
            </View>
          </View>
        </View>
      ) : (
        <View layout={{ gap: 10 }}>
          <Button variant="tonal" icon="download" title={s.backupExport} disabled={busy !== null}
            label={s.backupExportA11y} onPress={() => { void doExport(); }} />
          <Button variant="outlined" icon="upload" title={s.backupImport} disabled={busy !== null}
            label={s.backupImportA11y} onPress={() => { void doImport(); }} />
        </View>
      )}
      {message && <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{message}</Text>}
      <Text fontSize={type.bodySmall.fontSize} lineHeight={18} color={scheme.onSurfaceVariant}>{s.backupExcludeHint}</Text>
    </Card>
  );
}

function CountChip({ value, label }: { value: number; label: string }) {
  return (
    <View layout={{ flex: 1, alignItems: 'center', gap: 2, paddingVertical: 10, paddingHorizontal: 10 }}
      style={{ background: scheme.surfaceContainer, cornerRadius: shape.large }}>
      <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.primary}>{String(value)}</Text>
      <Text fontSize={type.labelSmall.fontSize} textAlign="center" color={scheme.onSurfaceVariant}>{label}</Text>
    </View>
  );
}

export function Backup() {
  const s = useStrings().settings;
  const nav = useKilometrNavigation();
  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <ScreenHeader plain title={s.backupTitle} back={nav.goBack} />
      <Page horizontal={16}>
        <BackupCard />
      </Page>
    </View>
  );
}
