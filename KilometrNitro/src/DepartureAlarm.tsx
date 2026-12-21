import { useEffect, useRef, useState } from 'react';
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
import { shape, type } from '../../src/theme/material';
import { scheme } from '../../src/theme/scheme';
import { Action, IconButton, Page, Pressable } from './layout';
import { useStrings } from './locale';
import { haptic, useValuePop } from './Motion';
import { useKilometrNavigation, useKilometrRoute } from './navigation';

export function DepartureAlarm() {
  const { params: { connection } } = useKilometrRoute<'DepartureAlarm'>();
  const { goBack } = useKilometrNavigation();
  const s = useStrings();
  const alarm = useDepartureAlarm();
  const current = alarm?.connectionId === connection.id ? alarm : null;
  const [reference] = useState(() => new Date(current?.referenceAt ?? Date.now()));
  const [minutes, setMinutes] = useState(() => {
    const timing = departureAlarmTiming(connection, 1, reference);
    const available = Math.floor(((timing?.journeyAt ?? 0) - Date.now()) / 60_000);
    return current?.leadMin ?? Math.max(1, Math.min(10, available));
  });
  const [permissions, setPermissions] = useState<AlarmPermissions | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const direction = useRef(1);
  const counterRef = useValuePop(minutes, 'y', direction.current);

  function updateMinutes(next: number) {
    direction.current = next >= minutes ? 1 : -1;
    setMinutes(next);
  }

  useEffect(() => {
    void getAlarmPermissions().then(setPermissions).catch(() => undefined);
  }, []);

  if (!isDepartureAlarmSupported() || !connection.legs.some((leg) => leg.mode !== 'walk')) return null;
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
          if (!(await openAlarmPermission(required))) {
            setMessage(s.alarm.error);
            haptic('error');
          }
        }
        setPermissions(await getAlarmPermissions());
      } else if (!timing || timing.at <= Date.now()) {
        setMessage(s.alarm.tooLate);
        haptic('warning');
      } else if (await setDepartureAlarm(connection, minutes, reference)) {
        haptic('success');
        goBack();
      } else {
        setMessage(s.alarm.error);
        haptic('error');
      }
    } catch {
      setMessage(s.alarm.error);
      haptic('error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: scheme.surface }}>
      <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 20, paddingTop: 10 }}>
        <Text layout={{ flex: 1 }} fontSize={type.titleLarge.fontSize} fontWeight="bold" color={scheme.onSurface}>{s.alarm.title}</Text>
        <IconButton icon="close" label={s.common.close} disabled={busy} onPress={goBack} />
      </View>
      <Page horizontal={20} gap={14}>
        <Text fontSize={type.titleMedium.fontSize} fontWeight="semibold" textAlign="center" color={scheme.onSurface}>{s.alarm.question}</Text>
        <View layout={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}
          style={{ background: scheme.surfaceContainer, cornerRadius: shape.extraLarge }}>
          <IconButton icon="remove" label={s.alarm.less} haptic="selection" disabled={busy || minutes <= 1} onPress={() => updateMinutes(minutes - 1)} />
          <View layout={{ flex: 1, alignItems: 'center' }}>
            <View ref={counterRef}>
              <Text fontSize={56} lineHeight={64} fontWeight="bold" color={scheme.onSurface}>{String(minutes)}</Text>
            </View>
            <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurface}>{s.alarm.minutes(minutes)}</Text>
            <Text fontSize={type.labelLarge.fontSize} color={scheme.onSurfaceVariant}>{s.alarm.before}</Text>
          </View>
          <IconButton icon="add" label={s.alarm.more} haptic="selection" disabled={busy || minutes >= 60} onPress={() => updateMinutes(minutes + 1)} />
        </View>
        <View layout={{ flexDirection: 'row', gap: 6 }}>
          {[5, 10, 15, 30].map((value) => (
            <Pressable key={value} label={s.alarm.lead(value)} selected={minutes === value} haptic="selection" disabled={busy}
              onPress={() => updateMinutes(value)} layout={{ flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              style={{ background: minutes === value ? scheme.primaryContainer : scheme.surfaceContainer, cornerRadius: shape.full }}>
              <Text fontSize={type.labelLarge.fontSize} fontWeight="bold" color={minutes === value ? scheme.onPrimaryContainer : scheme.onSurface}>
                {s.common.durMin(value)}
              </Text>
            </Pressable>
          ))}
        </View>
        {timing && (
          <View layout={{ gap: 5, padding: 14 }} style={{ background: scheme.secondaryContainer, cornerRadius: shape.large }}>
            <Text fontSize={type.titleMedium.fontSize} fontWeight="bold" color={scheme.onSecondaryContainer}>
              {s.alarm.ringsAt(clockFromMs(timing.at))}
            </Text>
            <Text color={scheme.onSecondaryContainer}>{s.alarm.journeyAt(clockFromMs(timing.journeyAt))}</Text>
          </View>
        )}
        {alarm && !current && <Text color={scheme.onSurfaceVariant}>{s.alarm.replace}</Text>}
        <Text color={scheme.onSurfaceVariant}>{Platform.OS === 'ios' ? s.ios.alarmHint : s.alarm.hint}</Text>
        <Action icon="alarm" title={busy ? s.alarm.saving : missing ? permissionLabel : s.alarm.save}
          selected haptic="medium" disabled={busy} onPress={() => { void submit(); }} />
        {current && <Action icon="delete" title={s.alarm.remove} disabled={busy} onPress={() => {
          setBusy(true);
          void cancelDepartureAlarm().then(() => { haptic('light'); goBack(); })
            .catch(() => { setMessage(s.alarm.error); haptic('error'); })
            .finally(() => setBusy(false));
        }} />}
        {message && <Text color={scheme.error}>{message}</Text>}
      </Page>
    </View>
  );
}
