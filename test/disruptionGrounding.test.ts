import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { gtfsStore } from '../src/services/routing/store';
import {
  groundDisruption,
  parseStopNameAndPlatform,
  resolveGroundedStopSync,
} from '../src/services/disruptionGrounding';
import { LocalGtfsStore } from '../src/services/routing/store';
import { extractArticleBlocks, ZTM_POZNAN_FEED_URL } from '../src/services/mpkNews';
import type { DisruptionAlert } from '../src/services/mpkNews';

// Grounding dopasowuje tekst z LLM do route_id/stop_id lokalnej bazy GTFS.
// Test wypełnia sklep ręcznie (bez bazy), więc jest deterministyczny.

function seedStore() {
  gtfsStore.isLoaded = true;
  gtfsStore.stops.clear();
  gtfsStore.routes.clear();

  const mkStop = (id: string, name: string) => ({
    stop_id: id,
    stop_code: '',
    stop_name: name,
    stop_lat: 51.1,
    stop_lon: 17.0,
    normalized_name: '',
  });
  gtfsStore.stops.set('s1', mkStop('s1', 'Księże Małe'));
  gtfsStore.stops.set('s2', mkStop('s2', 'Galeria Dominikańska'));
  gtfsStore.stops.set('s3', mkStop('s3', 'Plac Bema'));

  gtfsStore.routes.set('r3', {
    route_id: 'r3',
    route_short_name: '3',
    route_long_name: '',
    route_type: 0,
  });
  gtfsStore.routes.set('r5', {
    route_id: 'r5',
    route_short_name: '5',
    route_long_name: '',
    route_type: 0,
  });
}

function alert(overrides: Partial<DisruptionAlert>): DisruptionAlert {
  return {
    id: 'a1',
    source_title: 'T',
    link: 'https://example.com',
    published_at: null,
    is_transit_alert: true,
    headline: 'H',
    disruption_type: 'planned_works',
    is_emergency: false,
    is_resolved: false,
    severity: 'minor',
    glance: { problem: 'P', solution: null, timeframe: '' },
    valid_from: '2026-11-12T00:00:00Z',
    valid_to: null,
    all_lines: [],
    impacted_lines: [],
    stops: [],
    ...overrides,
  };
}

before(() => seedStore());

test('dopasowuje linie do route_id (case-insensitive)', async () => {
  const g = await groundDisruption(alert({ all_lines: ['3', '5'] }));
  assert.deepEqual([...g.routeIds].sort(), ['r3', 'r5']);
});

test('dopasowuje przystanki w mianowniku do stop_id', async () => {
  const g = await groundDisruption(
    alert({ stops: [{ name: 'Księże Małe', action: 'omitted', lines: ['3'], details: '' }] }),
  );
  assert.deepEqual(g.stopIds, ['s1']);
  assert.equal(g.stops[0]?.name, 'Księże Małe');
});

test('zbiera przystanki z omitted_stops i temporary_stops', async () => {
  const g = await groundDisruption(
    alert({
      impacted_lines: [
        {
          line: '3',
          direction: 'both',
          impact_type: 'detour',
          omitted_stops: ['Galeria Dominikańska'],
          temporary_stops: ['Plac Bema'],
          replacement_line: null,
          details: '',
        },
      ],
    }),
  );
  assert.deepEqual([...g.stopIds].sort(), ['s2', 's3']);
});

test('deduplikuje linie i przystanki, pomija nieznane', async () => {
  const g = await groundDisruption(
    alert({
      all_lines: ['3', '3', '999'],
      stops: [{ name: 'Księże Małe', action: 'omitted', lines: [], details: '' }],
      impacted_lines: [
        {
          line: '3',
          direction: null,
          impact_type: 'detour',
          omitted_stops: ['Księże Małe', 'Nieistniejący Przystanek'],
          temporary_stops: [],
          replacement_line: null,
          details: '',
        },
      ],
    }),
  );
  assert.deepEqual(g.routeIds, ['r3']);
  assert.deepEqual(g.stopIds, ['s1']);
});

test('pusty grounding, gdy linia i przystanek spoza GTFS', async () => {
  const g = await groundDisruption(alert({ all_lines: ['999'] }));
  assert.equal(g.routeIds.length, 0);
  assert.equal(g.stopIds.length, 0);
});

test('zbiera linie i przystanki z line_changes i temporary_lines', async () => {
  const g = await groundDisruption(
    alert({
      line_changes: [
        {
          line: '5',
          direction: null,
          change: 'detour',
          via: ['Galeria Dominikańska', 'Plac Bema'],
          omitted_stops: [],
          temporary_stops: [],
          replacement_line: null,
          hours: [],
          details: '',
        },
        {
          line: '3',
          direction: 'both',
          change: 'cancelled',
          via: null,
          omitted_stops: [],
          temporary_stops: [],
          replacement_line: null,
          hours: [{ from: '11:45', to: '13:00' }],
          details: '',
        },
      ],
      temporary_lines: [
        {
          line: 'C1',
          via: ['Księże Małe', 'Galeria Dominikańska'],
          frequency_min: 10,
          days: [],
          hours: [],
          serves: [],
          details: '',
        },
      ],
    }),
  );
  assert.deepEqual([...g.routeIds].sort(), ['r3', 'r5']);
  assert.deepEqual([...g.stopIds].sort(), ['s1', 's2', 's3']);
});

test('zbiera przystanki z corridor oraz from_stop, to_stop i transfer_stops', async () => {
  const g = await groundDisruption(
    alert({
      corridor: {
        label: 'ul. Krakowska',
        from_stop: 'Galeria Dominikańska',
        to_stop: 'Księże Małe',
      },
      line_changes: [
        {
          line: '3',
          direction: 'Księże Małe',
          change: 'shortened',
          from_stop: 'Galeria Dominikańska',
          to_stop: null,
          via: null,
          omitted_stops: [],
          temporary_stops: [],
          transfer_stops: ['Plac Bema'],
          replacement_line: '703',
          hours: [],
          details: '',
        },
      ],
    }),
  );
  assert.deepEqual([...g.stopIds].sort(), ['s1', 's2', 's3']);
});

test('cache po treści: wymiana obiektu alertu nie liczy grounding od zera', async () => {
  const base = { id: 'cache1', all_lines: ['3'], stops: [{ name: 'Księże Małe', action: 'omitted', lines: [], details: '' }] };
  const g1 = await groundDisruption(alert(base));
  // fetchCityNews na ekranie szczegółów tworzy świeże obiekty przy każdym
  // pobraniu: ten sam id i treść, inna tożsamość. Wynik musi przyjść z cache.
  const g2 = await groundDisruption(alert(base));
  assert.equal(g2, g1);
  // Inna treść pod tym samym id to inny komunikat: grounding liczy na nowo.
  const g3 = await groundDisruption(alert({ ...base, all_lines: ['5'], stops: [] }));
  assert.deepEqual(g3.routeIds, ['r5']);
});

test('parseStopNameAndPlatform rozdziela sufiks słupka i chroni lata oraz numery ulic', () => {
  assert.deepEqual(parseStopNameAndPlatform('MAŁCUŻYŃSKIEGO 02'), {
    baseName: 'MAŁCUŻYŃSKIEGO',
    platformCode: '02',
  });
  assert.deepEqual(parseStopNameAndPlatform('Bytom Pl. Sikorskiego 01t'), {
    baseName: 'Bytom Pl. Sikorskiego',
    platformCode: '01t',
  });
  assert.deepEqual(parseStopNameAndPlatform('Pogoń Rybna 01', '01'), {
    baseName: 'Pogoń Rybna',
    platformCode: '01',
  });
  assert.deepEqual(parseStopNameAndPlatform('Rusznikarska', '02'), {
    baseName: 'Rusznikarska',
    platformCode: '02',
  });
  assert.deepEqual(parseStopNameAndPlatform('Bitwy Warszawskiej 1920 r.'), {
    baseName: 'Bitwy Warszawskiej 1920 r.',
    platformCode: null,
  });
  assert.deepEqual(parseStopNameAndPlatform('Bitwy Warszawskiej 1920'), {
    baseName: 'Bitwy Warszawskiej 1920',
    platformCode: null,
  });
  assert.deepEqual(parseStopNameAndPlatform('3 Maja'), {
    baseName: '3 Maja',
    platformCode: null,
  });
  assert.deepEqual(parseStopNameAndPlatform('11 Listopada'), {
    baseName: '11 Listopada',
    platformCode: null,
  });
  assert.deepEqual(parseStopNameAndPlatform('28 Czerwca 1956'), {
    baseName: '28 Czerwca 1956',
    platformCode: null,
  });
});

test('resolveGroundedStopSync wybiera właściwy słupek spośród wielu o tej samej nazwie', () => {
  const local = new LocalGtfsStore();
  local.isLoaded = true;
  local.stops.set('rusz_1', {
    stop_id: 'rusz_1',
    stop_code: '1',
    stop_name: 'Rusznikarska',
    stop_lat: 50.091,
    stop_lon: 19.918,
    normalized_name: 'rusznikarska',
  });
  local.stops.set('rusz_2', {
    stop_id: 'rusz_2',
    stop_code: '02',
    stop_name: 'Rusznikarska',
    stop_lat: 50.092,
    stop_lon: 19.919,
    normalized_name: 'rusznikarska',
  });
  local.stops.set('401002', {
    stop_id: '401002',
    stop_code: '401002',
    stop_name: 'Małcużyńskiego 02',
    stop_lat: 52.14,
    stop_lon: 21.05,
    normalized_name: 'malcuzynskiego 02',
  });

  const hit02 = resolveGroundedStopSync('Rusznikarska', local, '02');
  assert.equal(hit02?.stop_id, 'rusz_2');
  assert.equal(hit02?.platform_code, '02');

  const hit01 = resolveGroundedStopSync('Rusznikarska', local, '01');
  assert.equal(hit01?.stop_id, 'rusz_1');

  const hitWawSplit = resolveGroundedStopSync('Małcużyńskiego', local, '02');
  assert.equal(hitWawSplit?.stop_id, '401002');
  assert.equal(hitWawSplit?.platform_code, '02');

  const hitWawExact = resolveGroundedStopSync('Małcużyńskiego 02', local);
  assert.equal(hitWawExact?.stop_id, '401002');
});

test('groundDisruption przekazuje platform_code i rozróżnia słupki w fingerprint', async () => {
  gtfsStore.stops.set('p_01', {
    stop_id: 'p_01',
    stop_code: '01',
    stop_name: 'Rusznikarska',
    stop_lat: 50.091,
    stop_lon: 19.918,
    normalized_name: 'rusznikarska',
  });
  gtfsStore.stops.set('p_02', {
    stop_id: 'p_02',
    stop_code: '02',
    stop_name: 'Rusznikarska',
    stop_lat: 50.092,
    stop_lon: 19.919,
    normalized_name: 'rusznikarska',
  });

  const g1 = await groundDisruption(
    alert({
      id: 'plat_fp',
      stops: [{ name: 'Rusznikarska', platform_code: '01', action: 'omitted', lines: ['3'], details: '' }],
    }),
  );
  const g2 = await groundDisruption(
    alert({
      id: 'plat_fp',
      stops: [{ name: 'Rusznikarska', platform_code: '02', action: 'omitted', lines: ['3'], details: '' }],
    }),
  );
  assert.deepEqual(g1.stopIds, ['p_01']);
  assert.equal(g1.stops[0]?.platform_code, '01');
  assert.deepEqual(g2.stopIds, ['p_02']);
  assert.equal(g2.stops[0]?.platform_code, '02');
});

test('ZTM Poznań wskazuje feed komunikatów, a extractArticleBlocks czyści GZM, MPK Wrocław i wroclaw.pl', () => {
  assert.equal(ZTM_POZNAN_FEED_URL, 'https://www.ztm.poznan.pl/komunikaty/');

  const gzmHtml = `
    <div id="mcontent">
      <h2>Nagłówek</h2>
      <div class="panel-body">
        <p>Zmiana trasy linii T14.</p>
      </div>
      <div class="modal"><p>Zmiana ustawień prywatności</p></div>
    </div>`;
  const gzmBlocks = extractArticleBlocks(gzmHtml, 'https://rj.transportgzm.pl/v2/news/123');
  assert.deepEqual(
    gzmBlocks.map((b) => b.text),
    ['Zmiana trasy linii T14.'],
  );

  const mpkHtml = `
    <div class="main__inner">
      <div class="cookie-banner"><p>Akceptuj pliki cookies</p></div>
      <p>Menu i okruszki</p>
      <p><strong>Linie:</strong> 3, 5</p>
      <p>Obowiązuje: od poniedziałku.</p>
      <h3>Kontakt</h3>
      <p>ul. Bolesławiecka 2a</p>
    </div>`;
  const mpkBlocks = extractArticleBlocks(mpkHtml, 'https://mpk.wroc.pl/zmiana-1');
  assert.equal(mpkBlocks.some((b) => b.text.includes('cookies')), false);
  assert.equal(mpkBlocks.some((b) => b.text.includes('Bolesławiecka')), false);
  assert.equal(mpkBlocks.some((b) => b.text.includes('Menu i okruszki')), false);
  assert.ok(mpkBlocks.some((b) => b.text.includes('Linie:')));

  const wroHtml = `
    <div id="article-content">
      <p>Tramwaje linii 3 wracają na stałą trasę.</p>
      <a href="#share">Udostępnij artykuł</a>
      <p>Udostępnij artykuł</p>
      <h2>Zobacz także</h2>
      <p>Inny wpis</p>
      <h2>Bądź na bieżąco</h2>
      <p>Newsletter</p>
    </div>
    <div class="box-container c-tags"></div>`;
  const wroBlocks = extractArticleBlocks(wroHtml, 'https://www.wroclaw.pl/komunikacja/test');
  assert.deepEqual(
    wroBlocks.map((b) => b.text),
    ['Tramwaje linii 3 wracają na stałą trasę.'],
  );
});

