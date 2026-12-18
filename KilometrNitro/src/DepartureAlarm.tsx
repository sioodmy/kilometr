import { useEffect, useState } from 'react';
import { Text, View } from 'nitro-ui-renderer';
import { Platform } from 'nitro-ui-core';
import {
  cancelDepartureAlarm,
  getAlarmPermissions,
  isDepartureAlarmSupported,
  openAlarmPermission,
  setDepartureAlarm,
  useDepartureAlarm,
  type AlarmPermissions,
} from '../../src/services/departureAlarm';
import { departureAlarmTiming } from '../../src/services/departureAlarmPlan';
import { clockFromMs } from '../../src/services/notifications/format';
import { ensureNotificationPermission } from '../../src/services/notifications/permissions';
import { scheme } from '../../src/theme/scheme';
import type { Connection } from '../../src/types/models';
import { Action } from './layout';
import { useStrings } from './locale';

export function DepartureAlarm({ connection }: { connection: Connection }) {
  const s = useStrings();
  const alarm = useDepartureAlarm();
  const current = alarm?.connectionId === connection.id ? alarm : null;
  const [editing, setEditing] = useState(false);
  const [minutes, setMinutes] = useState(10);
  const [reference, setReference] = useState(() => new Date());
  const [permissions, setPermissions] = useState<AlarmPermissions | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (editing) void getAlarmPermissions().then(setPermissions).catch(() => undefined);
  }, [editing]);

  if (!isDepartureAlarmSupported() || !connection.legs.some((leg) => leg.mode !== 'walk')) return null;
  if (!editing) {
    return <Action title={current ? s.alarm.edit : s.alarm.set}
      detail={current ? s.alarm.ringsAt(current.time) : undefined}
      onPress={() => {
        const now = new Date(current?.referenceAt ?? Date.now());
        const timing = departureAlarmTiming(connection, 1, now);
        const available = Math.floor(((timing?.journeyAt ?? 0) - Date.now()) / 60_000);
        setMinutes(current?.leadMin ?? Math.max(1, Math.min(10, available)));
        setReference(now);
        setMessage('');
        setEditing(true);
      }} />;
  }

  const timing = departureAlarmTiming(connection, minutes, reference);
  const missing = (['notifications', 'exact', 'fullScreen', 'channel'] as const).find(
    (key) => permissions && !permissions[key],
  );
  const permissionLabel = missing === 'exact' ? s.alarm.exactAction
    : missing === 'fullScreen' ? s.alarm.fullScreenAction : s.alarm.notificationAction;

  async function submit() {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const currentPermissions = await getAlarmPermissions();
      setPermissions(currentPermissions);
      const required = (['notifications', 'exact', 'fullScreen', 'channel'] as const).find(
        (key) => currentPermissions && !currentPermissions[key],
      );
      if (required) {
        if (required !== 'notifications' || !(await ensureNotificationPermission())) {
          if (!(await openAlarmPermission(required))) setMessage(s.alarm.error);
        }
        setPermissions(await getAlarmPermissions());
      } else if (!timing || timing.at <= Date.now()) {
        setMessage(s.alarm.tooLate);
      } else if (await setDepartureAlarm(connection, minutes, reference)) {
        setEditing(false);
      } else {
        setMessage(s.alarm.error);
      }
    } catch {
      setMessage(s.alarm.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <View layout={{ gap: 8 }}>
      <Text color={scheme.onSurface}>{s.alarm.question}</Text>
      <Text color={scheme.onSurfaceVariant}>{Platform.OS === 'ios' ? s.ios.alarmHint : s.alarm.hint}</Text>
      <Action title={s.alarm.less} onPress={() => setMinutes((value) => Math.max(1, value - 1))} />
      <Text color={scheme.onSurface}>{s.alarm.lead(minutes)}</Text>
      <Action title={s.alarm.more} onPress={() => setMinutes((value) => Math.min(60, value + 1))} />
      {timing && <Text color={scheme.onSurface}>{s.alarm.ringsAt(clockFromMs(timing.at))}</Text>}
      {alarm && !current && <Text color={scheme.onSurfaceVariant}>{s.alarm.replace}</Text>}
      <Action title={busy ? s.alarm.saving : missing ? permissionLabel : s.alarm.save} selected
        onPress={() => { void submit(); }} />
      {current && <Action title={s.alarm.remove} onPress={() => {
        void cancelDepartureAlarm().then(() => setEditing(false)).catch(() => setMessage(s.alarm.error));
      }} />}
      <Action title={s.common.cancel} onPress={() => setEditing(false)} />
      {message && <Text color={scheme.error}>{message}</Text>}
    </View>
  );
}
