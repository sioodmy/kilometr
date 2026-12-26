import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCitywideNotices,
  inferDisruptionScope,
  isDisruptionActiveAt,
  matchDisruptionsToConnection,
  matchDisruptionsToStop,
} from '../src/services/disruptionMatching';
import type { DisruptionAlert, MpkNewsItem } from '../src/services/mpkNews';
import { LocalGtfsStore } from '../src/services/routing/store';
import type { Connection, Leg } from '../src/services/routing/types';

function makeItem(alertOverrides: Partial<DisruptionAlert>, id = 'a1'): MpkNewsItem {
  const alert: DisruptionAlert = {
    id,
    source_title: 'Komunikat',
    link: `https://example.com/${id}`,
    published_at: '2026-11-15T08:00:00Z',
    is_transit_alert: true,
    headline: 'Zmiana trasy',
    disruption_type: 'planned_works',
    is_emergency: false,
    is_resolved: false,
    severity: 'major',
    glance: { problem: 'Problem z przejazdem.', solution: null, timeframe: '15.11' },
    valid_from: '2026-11-15T00:00:00Z',
    valid_to: '2026-11-16T23:59:59Z',
    all_lines: ['3'],
    line_changes: [],
    impacted_lines: [],
    stops: [],
    ...alertOverrides,
  };
  return {
    id,
    title: alert.headline,
    link: alert.link,
    description: alert.glance.problem,
    imageUrl: null,
    urgent: alert.is_emergency,
    pubDate: Date.parse('2026-11-15T08:00:00Z'),
    dateLabel: alert.glance.timeframe,
    source: 'mpk',
    lines: alert.all_lines,
    disruption: alert,
  };
}

function makeLeg(overrides: Partial<Leg>): Leg {
  return {
    id: 'l1',
    mode: 'tram',
    line: '3',
    direction: 'Księże Małe',
    fromStop: 'Galeria Dominikańska',
    toStop: 'Krakowska',
    departAt: '10:00',
    arriveAt: '10:15',
    stopsCount: 4,
    live: false,
    ...overrides,
  };
}

test('inferDisruptionScope rozpoznaje jawny scope oraz stare wpisy z cache R2', () => {
  assert.equal(inferDisruptionScope(makeItem({ scope: 'stop', all_lines: ['1', '2'] }).disruption), 'stop');
  const legacy301 = Array.from({ length: 301 }, (_, i) => String(i + 1));
  assert.equal(inferDisruptionScope(makeItem({ all_lines: legacy301 }).disruption), 'citywide');
  assert.equal(
    inferDisruptionScope(
      makeItem({
        all_lines: ['108'],
        stops: [{ name: 'Małcużyńskiego', platform_code: '02', action: 'omitted', lines: ['108'], details: '' }],
        corridor: null,
        line_changes: [],
      }).disruption,
    ),
    'stop',
  );
  assert.equal(
    inferDisruptionScope(
      makeItem({
        corridor: { label: 'ul. Krakowska', from_stop: 'Galeria Dominikańska', to_stop: 'Krakowska' },
      }).disruption,
    ),
    'corridor',
  );
  assert.equal(inferDisruptionScope(makeItem({ all_lines: ['3'], stops: [], corridor: null }).disruption), 'line');
});

test('isDisruptionActiveAt respektuje datę, is_resolved i okna hours przez północ', () => {
  const item = makeItem({
    valid_from: '2026-11-15',
    valid_to: '2026-11-16',
    line_changes: [
      {
        line: '3',
        direction: null,
        change: 'detour',
        via: null,
        omitted_stops: [],
        temporary_stops: [],
        replacement_line: null,
        hours: [{ from: '22:00', to: '04:00' }],
        details: 'Prace nocne.',
      },
    ],
  });

  assert.equal(isDisruptionActiveAt(item.disruption, new Date(2026, 10, 15, 23, 30).getTime()), true);
  assert.equal(isDisruptionActiveAt(item.disruption, new Date(2026, 10, 16, 2, 15).getTime()), true);
  assert.equal(isDisruptionActiveAt(item.disruption, new Date(2026, 10, 15, 12, 0).getTime()), false);
  assert.equal(isDisruptionActiveAt(item.disruption, new Date(2026, 10, 14, 23, 30).getTime()), false);
  assert.equal(
    isDisruptionActiveAt(makeItem({ is_resolved: true }).disruption, new Date(2026, 10, 15, 12, 0).getTime()),
    false,
  );
});

test('matchDisruptionsToConnection wykrywa direct_stop i corridor oraz sortuje po priorytecie', () => {
  const now = new Date(2026, 10, 15, 10, 0).getTime();
  const conn: Pick<Connection, 'legs'> = {
    legs: [
      makeLeg({
        line: '3',
        fromStop: 'Małcużyńskiego',
        platformCode: '02',
        toStop: 'Krakowska',
        intermediateStops: [{ stopId: 's_mid', name: 'Plac Zgody', seq: 1 }],
      }),
    ],
  };

  const lineAlert = makeItem({ severity: 'major', is_emergency: false, all_lines: ['3'] }, 'line');
  const corridorAlert = makeItem(
    {
      severity: 'minor',
      is_emergency: false,
      all_lines: ['3'],
      corridor: {
        label: 'ul. Krakowska',
        from_stop: 'Plac Zgody',
        to_stop: 'Księże Małe',
        stops: ['Plac Zgody', 'Krakowska'],
      },
    },
    'corr',
  );
  const directStopAlert = makeItem(
    {
      scope: 'stop',
      severity: 'minor',
      is_emergency: false,
      all_lines: ['3'],
      stops: [
        {
          name: 'Małcużyńskiego',
          platform_code: '02',
          action: 'replaced_by',
          replaced_by: 'Małcużyńskiego 52',
          lines: ['3'],
          details: 'Przystanek przeniesiony.',
        },
      ],
    },
    'stop',
  );
  const emergencyLine = makeItem(
    { severity: 'blocking', is_emergency: true, all_lines: ['3'] },
    'emerg',
  );

  const matched = matchDisruptionsToConnection(
    [lineAlert, corridorAlert, directStopAlert, emergencyLine],
    conn,
    now,
  );
  assert.deepEqual(
    matched.map((m) => m.item.id),
    ['emerg', 'stop', 'corr', 'line'],
  );
  assert.equal(matched[1].level, 'direct_stop');
  assert.equal(matched[1].directStopAction?.replacedBy, 'Małcużyńskiego 52');
  assert.equal(matched[1].directStopAction?.platformCode, '02');
  assert.equal(matched[2].level, 'corridor');
  assert.equal(matched[3].level, 'line');
});

test('matchDisruptionsToConnection odfiltrowuje przeciwny kierunek, godziny, stop spoza odcinka i citywide', () => {
  const dayMs = new Date(2026, 10, 15, 10, 0).getTime();
  const conn: Pick<Connection, 'legs'> = {
    legs: [
      makeLeg({
        line: '3',
        direction: 'Leśnica',
        fromStop: 'Dworzec Główny',
        toStop: 'Kwiska',
        intermediateStops: [],
      }),
    ],
  };

  const oppositeDir = makeItem(
    {
      all_lines: ['3'],
      line_changes: [
        {
          line: '3',
          direction: 'Księże Małe',
          change: 'detour',
          via: ['Krakowska'],
          omitted_stops: [],
          temporary_stops: [],
          replacement_line: null,
          hours: [],
          details: 'Objazd w stronę Księża.',
        },
      ],
    },
    'opp',
  );

  const nightOnly = makeItem(
    {
      all_lines: ['3'],
      line_changes: [
        {
          line: '3',
          direction: 'both',
          change: 'detour',
          via: null,
          omitted_stops: [],
          temporary_stops: [],
          replacement_line: null,
          hours: [{ from: '22:00', to: '04:00' }],
          details: 'Objazd nocny.',
        },
      ],
    },
    'night',
  );

  const remoteStop = makeItem(
    {
      scope: 'stop',
      all_lines: ['3'],
      stops: [{ name: 'Księże Małe', action: 'omitted', lines: ['3'], details: '' }],
    },
    'remote',
  );

  const citywide301 = makeItem(
    {
      all_lines: Array.from({ length: 301 }, (_, i) => String(i + 1)),
    },
    'cw',
  );

  const matched = matchDisruptionsToConnection(
    [oppositeDir, nightOnly, remoteStop, citywide301],
    conn,
    dayMs,
  );
  assert.equal(matched.length, 0);

  // Nocna podróż trafia w okno 22:00..04:00.
  const nightMs = new Date(2026, 10, 15, 23, 15).getTime();
  const nightMatched = matchDisruptionsToConnection([nightOnly], conn, nightMs);
  assert.equal(nightMatched.length, 1);
  assert.equal(nightMatched[0].item.id, 'night');
});

test('matchDisruptionsToConnection używa store do odróżnienia słupka przy dopasowaniu', () => {
  const store = new LocalGtfsStore();
  store.isLoaded = true;
  store.stops.set('m01', {
    stop_id: 'm01',
    stop_code: '01',
    stop_name: 'Małcużyńskiego',
    stop_lat: 52.14,
    stop_lon: 21.05,
    normalized_name: 'malcuzynskiego',
  });
  const alertItem = makeItem({
    scope: 'stop',
    all_lines: ['3'],
    stops: [{ name: 'Małcużyńskiego', platform_code: '02', action: 'omitted', lines: ['3'], details: '' }],
  });
  const connWrongPlatform: Pick<Connection, 'legs'> = {
    legs: [
      makeLeg({
        line: '3',
        fromStop: 'Małcużyńskiego',
        fromStopId: 'm01',
        toStop: 'Krakowska',
      }),
    ],
  };
  const now = new Date(2026, 10, 15, 10, 0).getTime();
  assert.equal(matchDisruptionsToConnection([alertItem], connWrongPlatform, now, store).length, 0);
});

test('matchDisruptionsToStop rozróżnia słupki 01 vs 02, filtruje po linii i pomija zakończone', () => {
  const now = new Date(2026, 10, 15, 10, 0).getTime();
  const stop02 = makeItem(
    {
      scope: 'stop',
      all_lines: ['108', '166'],
      stops: [
        {
          name: 'Małcużyńskiego',
          platform_code: '02',
          action: 'omitted',
          lines: ['108'],
          details: 'Wyłączony słupek 02.',
        },
      ],
    },
    's02',
  );
  const resolved = makeItem(
    {
      is_resolved: true,
      stops: [{ name: 'Małcużyńskiego', platform_code: '02', action: 'omitted', lines: ['108'], details: '' }],
    },
    'res',
  );

  assert.equal(
    matchDisruptionsToStop(
      [stop02, resolved],
      { stop_name: 'Małcużyńskiego', stop_code: '01' },
      { nowMs: now },
    ).length,
    0,
  );
  assert.equal(
    matchDisruptionsToStop(
      [stop02, resolved],
      { stop_name: 'Małcużyńskiego', stop_code: '02' },
      { line: '166', nowMs: now },
    ).length,
    0,
  );

  const hits = matchDisruptionsToStop(
    [stop02, resolved],
    { stop_name: 'Małcużyńskiego', stop_code: '02' },
    { line: '108', nowMs: now },
  );
  assert.equal(hits.length, 1);
  assert.equal(hits[0].platformCode, '02');
  assert.equal(hits[0].action, 'omitted');
  assert.deepEqual(hits[0].lines, ['108']);
});

test('extractCitywideNotices wyciąga komunikaty świąteczne (301 linii) oraz free_transit', () => {
  const now = new Date(2026, 10, 15, 12, 0).getTime();
  const holiday = makeItem(
    {
      headline: 'Świąteczny rozkład jazdy',
      all_lines: Array.from({ length: 301 }, (_, i) => String(i + 1)),
      glance: { problem: 'Obowiązuje rozkład sobotni.', solution: null, timeframe: '24.12' },
    },
    'hol',
  );
  const free = makeItem(
    {
      scope: 'line',
      all_lines: ['1'],
      free_transit: {
        active: true,
        summary: 'Bezpłatne przejazdy w noc sylwestrową.',
        valid_from: '2026-11-15',
        valid_to: '2026-11-16',
      },
    },
    'free',
  );
  const expiredFree = makeItem(
    {
      scope: 'line',
      all_lines: ['2'],
      free_transit: {
        active: true,
        summary: 'Stara promocja.',
        valid_from: '2026-11-01',
        valid_to: '2026-11-02',
      },
    },
    'exp',
  );

  const notices = extractCitywideNotices([holiday, holiday, free, expiredFree], now);
  assert.deepEqual(
    notices.map((n) => n.item.id),
    ['hol', 'free'],
  );
  assert.equal(notices[0].headline, 'Świąteczny rozkład jazdy');
  assert.equal(notices[1].freeTransit?.active, true);
  assert.equal(notices[1].summary, 'Bezpłatne przejazdy w noc sylwestrową.');
});
