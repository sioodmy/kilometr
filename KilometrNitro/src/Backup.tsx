import { useEffect, useState } from 'react';
import { Text } from 'nitro-ui-renderer';
import { applyBackup, exportBackupToFile, pickBackupFile, previewBackupCounts, type BackupCounts, type BackupData } from '../../src/services/backup';
import { scheme } from '../../src/theme/scheme';
import { Action, Page } from './layout';
import { useStrings } from './locale';

export function Backup() {
  const s = useStrings().settings;
  const [counts, setCounts] = useState<BackupCounts>();
  const [pending, setPending] = useState<{ data: BackupData; summary: string }>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { void previewBackupCounts().then(setCounts).catch(() => undefined); }, []);

  const summary = (value: BackupCounts) => s.backupCurrent(value.places, value.savedRoutes, value.tripHistory);

  async function run(operation: () => Promise<void>, error: string) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await operation();
    } catch {
      setMessage(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Page>
      <Text color={scheme.onSurfaceVariant}>{s.backupHint}</Text>
      {counts && <Text color={scheme.onSurface}>{summary(counts)}</Text>}
      <Action title={s.backupExport} onPress={() => {
        void run(async () => {
          const result = await exportBackupToFile(null);
          setMessage(result.shared ? s.backupExportDoneTitle : s.backupExportDoneBody(result.path));
        }, s.backupExportFailTitle);
      }} />
      <Action title={s.backupImport} onPress={() => {
        void run(async () => {
          setPending(undefined);
          const result = await pickBackupFile();
          if (!result) return;
          if (result.ok) {
            if (result.empty) setMessage(s.backupImportNothing);
            else setPending({ data: result.envelope.data, summary: summary(result.counts) });
            return;
          }
          const errors = {
            noFile: s.backupFailNoFile, unreadable: s.backupFailUnreadable,
            notBackup: s.backupFailNotBackup, schemaTooNew: s.backupFailSchemaTooNew,
          };
          setMessage(errors[result.reason]);
        }, s.backupFailUnreadable);
      }} />
      {pending && (
        <>
          <Text color={scheme.onSurface}>{s.backupImportConfirmTitle}</Text>
          <Text color={scheme.onSurfaceVariant}>{s.backupImportConfirmBody(pending.summary)}</Text>
          <Action title={s.backupImportAction} selected onPress={() => {
            void run(async () => {
              const next = await applyBackup(pending.data);
              setPending(undefined);
              setCounts(next);
              setMessage(s.backupImportDoneBody(summary(next)));
            }, s.backupFailUnreadable);
          }} />
          <Action title={s.backupImportCancel} onPress={() => setPending(undefined)} />
        </>
      )}
      {message && <Text color={scheme.onSurfaceVariant}>{message}</Text>}
    </Page>
  );
}
