import test from 'node:test';
import assert from 'node:assert/strict';
import { findUnknownNames, sanitizeAnalysisText } from './news-validate.mjs';
import {
  buildGtfsPromptContext,
  decodeLatin2,
  detectGzmRestoredNote,
  enrichAlertWithGtfs,
  expandAndNormalizeAnalysis,
  extractCandidateLinesFromText,
  extractGzmLineLinks,
  extractZtpKrakowMeta,
  isComplexDisruptionText,
  isWroclawRelevantTransit,
  lodzReadableTitle,
  parseBialystokList,
  parseGzmList,
  parseGzmStopTable,
  parseKielceList,
  parseLublinList,
  parseMpkWroclawList,
  parsePoznanList,
  parseRadomList,
  parseSzczecinList,
  resolveLlmPlan,
  splitStopPlatformCode,
  warsawAlertsToDisruptions,
} from './process-news.mjs';

const JUNK_TITLE_RE =
  /\b(przetarg|zamówieni[ae]|rekrutacj|oferta pracy|zatrudnimy|aukcj[ae]|składnik[oó]w majątkowych|rzeczy znalezionych|konkurs plastyczn|życzenia|wesołych świąt|facebook|instagram|tiktok|polub nas)\b/i;

function isObviousJunk(title, content) {
  if (JUNK_TITLE_RE.test(title)) return true;
  if (/facebook\.com|instagram\.com/i.test(content) && content.length < 250 && !/\blini[iaę]\b/i.test(content)) {
    return true;
  }
  return false;
}

function cleanHtml(html) {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:p|div|li|tr|h[1-6]|br)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&Oacute;/gi, 'Ó')
    .replace(/&bdquo;/gi, '„')
    .replace(/&rdquo;/gi, '”')
    .replace(/&ndash;|&mdash;/gi, '–')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\r\n/g, '\n')
    .replace(/\n\s*\n\s*\n/g, '\n\n')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
}

test('odrzuca posty o social mediach bez treści transportowej', () => {
  assert.equal(
    isObviousJunk('Odwiedź nasz profil na Facebooku!', 'Tutaj link do naszego fanpage: facebook.com/mpk'),
    true
  );
  assert.equal(
    isObviousJunk('Polub nas na Instagramie', 'Zapraszamy do śledzenia zdjęć z zajezdni.'),
    true
  );
});

test('odrzuca przetargi i ogłoszenia rekrutacyjne', () => {
  assert.equal(
    isObviousJunk('Przetarg nieograniczony na dostawę części zamiennych', 'Szczegóły w BIP.'),
    true
  );
  assert.equal(
    isObviousJunk('Rekrutacja: Zatrudnimy kierowców kat. D', 'Oferujemy stabilne warunki pracy.'),
    true
  );
});

test('przepuszcza realne komunikaty pasażerskie', () => {
  assert.equal(
    isObviousJunk('Remont torowiska na pl. Bema – zmiany dla linii 8, 9, 11 i 17', 'Od poniedziałku tramwaje pojadą objazdem...'),
    false
  );
  assert.equal(
    isObviousJunk('Czasowa zmiana lokalizacji przystanku Dworzec Główny', 'Słupek zostaje przesunięty o 50 metrów.'),
    false
  );
});

test('wyłapuje zmyśloną nazwę dzielnicy', () => {
  const source = 'Utrudnienia w rejonie Krzykach. Objazd przez Włochy.';
  const analysis = {
    is_transit_alert: true,
    headline: 'Utrudnienia w Krzkowie',
    glance: { problem: 'Kolizja w Krzkowie.', solution: null },
  };
  assert.deepEqual(findUnknownNames(analysis, source), ['Krzkowie']);
});

test('wyłapuje Włochów jako nazwę dzielnicy', () => {
  const source = 'Objazd przez Wolę.';
  const analysis = {
    is_transit_alert: true,
    headline: 'Objazd przez Włochów',
    glance: { problem: 'Tramwaje jadą przez Włochów.', solution: null },
  };
  assert.deepEqual(findUnknownNames(analysis, source), ['Włochów']);
});

test('przepuszcza odmienioną nazwę z treści', () => {
  const source = 'Bieruń. Przystanek Bieruń Królowej Jadwigi.';
  const analysis = {
    is_transit_alert: true,
    headline: 'Przystanek w Bieruniu',
    glance: { problem: 'Przystanek w Bieruniu jest przesunięty.', solution: null },
  };
  assert.deepEqual(findUnknownNames(analysis, source), []);
});

test('przepuszcza nazwy z treści i mianownik przystanku', () => {
  const source = 'Utrudnienia w rejonie Krzykach. Objazd przez Włochy.';
  const analysis = {
    is_transit_alert: true,
    headline: 'Objazd przez Włochy',
    glance: { problem: 'Utrudnienia w rejonie Krzykach.', solution: null },
    stops: [{ name: 'Krzyki' }],
  };
  assert.deepEqual(findUnknownNames(analysis, source), []);
});

test('nie zgłasza zwykłego słowa na początku zdania', () => {
  const source = 'Zamknięta ulica.';
  const analysis = {
    is_transit_alert: true,
    headline: 'Kolizja na ulicy',
    glance: { problem: 'Zamknięta ulica.', solution: null },
  };
  assert.deepEqual(findUnknownNames(analysis, source), []);
});

test('pomija komunikaty odrzucone przez model', () => {
  assert.deepEqual(findUnknownNames({ is_transit_alert: false, headline: 'Krzków' }, 'brak'), []);
});

test('cleanHtml usuwa znaczniki i dekoduje polskie encje html', () => {
  const html = '<p>Linia 945 powr&oacute;ci na tras\u0119.</p><ul><li>Krzyk&oacute;w</li></ul>';
  const cleaned = cleanHtml(html);
  assert.match(cleaned, /Linia 945 powróci na trasę/);
  assert.match(cleaned, /Krzyków/);
  assert.ok(!cleaned.includes('<p>'));
  assert.ok(!cleaned.includes('<ul>'));
});

test('dekoduje łódzki RSS z ISO-8859-2', () => {
  const bytes = Uint8Array.from([0xa3, 0xf3, 0x64, 0xbc]);
  assert.equal(decodeLatin2(bytes.buffer), 'Łódź');
});

test('Łódź: generyczny tytuł zastępuje początkiem treści', () => {
  const item = {
    title: 'Planowane zmiany w rozkładach jazdy',
    content: 'W nocy z 12 na 13 listopada linia 6 pojedzie objazdem.',
  };
  assert.match(lodzReadableTitle(item).title, /^W nocy z 12 na 13 listopada/);
});

test('parsuje listę ZTM Kielce', () => {
  const html = `
    <div class="com-content-category-blog__item">
      <dl><dd>meta</dd></dl>
      <h2><a href="/aktualnosci/123-remont.html">Remont torowiska</a></h2>
      <time datetime="2026-11-10T09:00:00+01:00"></time>
      <p>Linia 1 pojedzie objazdem.</p>
    </div>`;
  const items = parseKielceList(html, 6);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Remont torowiska');
  assert.equal(items[0].link, 'https://ztm.kielce.pl/aktualnosci/123-remont.html');
  assert.match(items[0].content, /Linia 1 pojedzie objazdem/);
});

test('parsuje listę ZDiTM Szczecin', () => {
  const html = `
    <div class="card shadow img-hover">
      <a href="https://www.zditm.szczecin.pl/pl/pasazer/informacje/123-remont" class="stretched-link">Remont ulicy</a>
      <time datetime="2026-11-10T09:00:00+01:00"></time>
      <p class="card-text mt-3">Utrudnienia dla linii 1 i 2.</p>
    </div>`;
  const items = parseSzczecinList(html, 6);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Remont ulicy');
  assert.match(items[0].content, /linii 1 i 2/);
});

test('parsuje listę MZDiK Radom', () => {
  const html = `
    <article class="section__article">
      <h3 class="article__header"><a href="komunikaty/123-remont">Remont od dnia 6.10.2026</a></h3>
      <div class="article__info">Linia 1 pojedzie objazdem.</div>
    </article>`;
  const items = parseRadomList(html, 6);
  assert.equal(items.length, 1);
  assert.equal(items[0].link, 'https://mzdik.pl/komunikaty/123-remont');
  assert.match(items[0].pubDate, /^2026-10-06/);
});

test('parsuje listę BKM Białystok', () => {
  const html = `
    <li class="news__item">
      <div class="news__date">14.10.2026 09:53</div>
      <h2><a class="news__title" href="/pl/informacje/wiadomosci/komunikaty/123" title="Zmiana trasy linii 10">Zmiana trasy linii 10</a></h2>
    </li>`;
  const items = parseBialystokList(html, 6);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Zmiana trasy linii 10');
  assert.equal(items[0].link, 'https://komunikacja.bialystok.pl/pl/informacje/wiadomosci/komunikaty/123');
  assert.match(items[0].pubDate, /^2026-10-14/);
});

test('parsuje listę ZDiTM Lublin i dziedziczy datę grupy', () => {
  const html = `
    <article class="news">
      <div class="data nowosc"><h4>2026-10-15 11:48</h4></div>
      <article class="tiny">
        <h3 class="inline">Remont na al. Solidarności</h3>
        <p>Linia 1 pojedzie objazdem.</p>
        <a href="/pl/aktualnosci/123-remont.html">Zobacz więcej</a>
      </article>
    </article>
    <article class="news">
      <article class="tiny">
        <h3 class="inline">Druga zmiana</h3>
        <p>Linia 2 pojedzie objazdem.</p>
        <a href="/pl/aktualnosci/124-zmiana.html">Zobacz więcej</a>
      </article>
    </article>`;
  const items = parseLublinList(html, 6);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Remont na al. Solidarności');
  assert.ok(items[0].pubDate);
  assert.equal(items[1].pubDate, items[0].pubDate);
});

test('resolveLlmPlan ustawia deepseek-flash i adaptacyjny effort (low/high)', () => {
  const plan = resolveLlmPlan(null, { DEEPSEEK_API_KEY: 'sk-ds' });
  assert.equal(plan.model, 'deepseek-flash');
  assert.equal(plan.apiKey, 'sk-ds');
  assert.equal(plan.fastEffort, 'low');
  assert.equal(plan.deepEffort, 'high');
});

test('resolveLlmPlan mapuje aliasy deepseekv4.1flash i deepseek-v4-pro', () => {
  const ds = resolveLlmPlan('deepseekv4.1flash', { DEEPSEEK_API_KEY: 'sk-ds' });
  assert.equal(ds.model, 'deepseek-flash');
  const pro = resolveLlmPlan('deepseek-v4-pro', { DEEPSEEK_API_KEY: 'sk-ds' });
  assert.equal(pro.model, 'deepseek-v4-pro');
});

test('resolveLlmPlan preferuje OpenCode, a DeepSeek zostawia jako fallback', () => {
  const plan = resolveLlmPlan(null, { OPENCODE_API_KEY: 'oc-key', DEEPSEEK_API_KEY: 'sk-ds' });
  assert.equal(plan.provider, 'opencode');
  assert.equal(plan.model, 'deepseek-v4.1-flash');
  assert.equal(plan.endpoint, 'https://opencode.ai/inference/openai/v1/chat/completions');
  assert.equal(plan.apiKey, 'oc-key');
  assert.deepEqual(plan.fallback, {
    provider: 'deepseek',
    endpoint: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-flash',
    apiKey: 'sk-ds',
  });
});

test('resolveLlmPlan mapuje tier pro na model OpenCode', () => {
  const plan = resolveLlmPlan('deepseek-v4-pro', { OPENCODE_API_KEY: 'oc-key' });
  assert.equal(plan.provider, 'opencode');
  assert.equal(plan.model, 'deepseek-v4-pro');
  assert.equal(plan.fallback, null);
});

test('enrichAlertWithGtfs wylicza omijane przystanki między from_stop i to_stop oraz współrzędne', () => {
  const gtfsIndex = {
    byLine: new Map([
      [
        '3',
        {
          line: '3',
          routeId: 'r3',
          type: 0,
          headsign: 'Księże Małe',
          stops: [
            'Galeria Dominikańska',
            'Urząd Wojewódzki',
            'Plac Zgody',
            'Krakowska',
            'Księże Małe',
          ],
        },
      ],
    ]),
    stopsByNorm: new Map([
      ['galeria dominikanska', { id: 's1', name: 'Galeria Dominikańska', lat: 51.1082, lon: 17.0394 }],
      ['urzad wojewodzki', { id: 's2', name: 'Urząd Wojewódzki', lat: 51.1088, lon: 17.0481 }],
      ['plac zgody', { id: 's3', name: 'Plac Zgody', lat: 51.1059, lon: 17.0512 }],
      ['krakowska', { id: 's4', name: 'Krakowska', lat: 51.0962, lon: 17.0623 }],
      ['ksieze male', { id: 's5', name: 'Księże Małe', lat: 51.0841, lon: 17.0875 }],
    ]),
  };

  const ctx = buildGtfsPromptContext(
    { title: 'Objazd linii 3', content: 'Linia 3 jedzie objazdem z pominięciem ul. Krakowskiej.' },
    gtfsIndex,
  );
  assert.deepEqual(ctx.matchedLines, ['3']);
  assert.match(ctx.promptBlock, /Linia 3: Galeria Dominikańska -> Urząd Wojewódzki/);

  const rawAnalysis = {
    is_transit_alert: true,
    headline: 'Krakowska: objazd linii 3',
    glance: { problem: 'Zamknięta ul. Krakowska.', solution: null, timeframe: 'Dziś' },
    corridor: {
      label: 'ul. Krakowska',
      from_stop: 'galeria dominikanska',
      to_stop: 'Księże Małe',
    },
    line_changes: [
      {
        line: '3',
        direction: 'Księże Małe',
        change: 'detour',
        from_stop: 'Galeria Dominikańska',
        to_stop: 'Księże Małe',
        via: ['Traugutta'],
        omitted_stops: [],
        temporary_stops: [],
        transfer_stops: ['Galeria Dominikańska'],
        replacement_line: '703',
        hours: [],
        details: 'Objazd przez Traugutta.',
      },
    ],
    stops: [],
  };

  // Przystanki z GTFS (Urząd Wojewódzki, Plac Zgody) są dozwolone przez allowedStops nawet gdy nie padły w tekście
  assert.deepEqual(findUnknownNames(rawAnalysis, 'Krakowska Księże Małe Galeria Dominikańska Traugutta', ctx.allowedStops), []);

  const enriched = enrichAlertWithGtfs(rawAnalysis, gtfsIndex);
  assert.deepEqual(enriched.line_changes[0].omitted_stops, [
    'Urząd Wojewódzki',
    'Plac Zgody',
    'Krakowska',
  ]);
  assert.equal(enriched.corridor.from_stop, 'Galeria Dominikańska');
  assert.equal(enriched.stop_coords['Plac Zgody'].stop_id, 's3');
  assert.deepEqual(enriched.corridor.stops, [
    'Galeria Dominikańska',
    'Urząd Wojewódzki',
    'Plac Zgody',
    'Krakowska',
    'Księże Małe',
  ]);
});

test('sanitizeAnalysisText usuwa em dash i urzędowe przeprosiny', () => {
  const dirty = {
    is_transit_alert: true,
    headline: 'Krakowska \u2014 objazd linii 3',
    glance: {
      problem: 'Awaria torowiska - wstrzymany ruch. Za utrudnienia przepraszamy.',
      solution: 'Autobus 703 -- co 10 minut.',
      timeframe: 'Od 12:00',
    },
    line_changes: [{ details: 'Skrócenie trasy \u2014 pętla tymczasowa.' }],
  };
  const clean = sanitizeAnalysisText(dirty);
  assert.ok(!JSON.stringify(clean).includes('\u2014'));
  assert.ok(!clean.glance.problem.toLowerCase().includes('przepraszamy'));
  assert.equal(clean.headline, 'Krakowska: objazd linii 3');
});

test('isComplexDisruptionText nie eskaluje zwykłych zmian rozkładu z wieloma liniami', () => {
  assert.equal(isComplexDisruptionText('Krótka awaria', 'Linia 5 stoi.', 1), false);
  assert.equal(isComplexDisruptionText('Wielkie zmiany rozkładu', 'Dużo linii bez objazdów.', 12), false);
  assert.equal(isComplexDisruptionText('Remont węzła', 'Etap I od soboty, Etap II od wtorku.', 2), true);
  assert.equal(
    isComplexDisruptionText(
      'Duży objazd',
      'Linia 1 objazd przez A -> B. Linia 2 trasa zmieniona przez C -> D. Linia 3 objazd przez E -> F.',
      3,
    ),
    true,
  );
});

test('warsawAlertsToDisruptions mapuje GTFS-RT na alerty bez LLM', () => {
  const payload = {
    time: '2026-11-25T22:49:50+01:00',
    alerts: [
      {
        id: 'A/CHANGE/1',
        routes: ['7', '9', '9', 'N35'],
        title: 'Utrudnienia związane ze zgromadzeniem',
        body: 'W sobotę 28.11.2026 planowane jest zgromadzenie publiczne. Autobusy linii 7 i 9 pojadą objazdami.',
        link: 'https://www.wtp.waw.pl/zmiany/2026/11/25/test/',
      },
      {
        id: 'A/CHANGE/2',
        routes: ['713'],
        title: 'Przywrócenie podstawowej lokalizacji przystanku MORY 01',
        body: 'Od poniedziałku 23.11.2026 r. przywraca się podstawową lokalizację przystanku.',
        link: 'https://www.wtp.waw.pl/zmiany/2026/11/23/test/',
      },
    ],
  };

  const alerts = warsawAlertsToDisruptions(payload, '2026-11-25T23:00:00.000Z');
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].id, 'A/CHANGE/1');
  assert.deepEqual(alerts[0].all_lines, ['7', '9', 'N35']);
  assert.equal(alerts[0].disruption_type, 'event');
  assert.equal(alerts[0].is_resolved, false);
  assert.equal(alerts[0].is_emergency, false);
  assert.match(alerts[0].glance.problem, /zgromadzenie/);
  assert.equal(alerts[0].valid_from, payload.time);
  assert.equal(alerts[0].published_at, payload.time);
  assert.deepEqual(alerts[0].line_changes, []);
  assert.equal(alerts[1].is_resolved, true);
  assert.equal(alerts[1].severity, 'info');
});

test('warsawAlertsToDisruptions rozpoznaje wypadek i planowany remont', () => {
  const payload = {
    time: '2026-11-25T22:49:50+01:00',
    alerts: [
      {
        id: 'A/CHANGE/3',
        routes: ['9'],
        title: 'Wypadek tramwaju na Moście Poniatowskiego',
        body: 'Wstrzymany ruch tramwajów w obu kierunkach.',
      },
      {
        id: 'A/CHANGE/4',
        routes: ['106', '107'],
        title: 'Przebudowa ulicy Grenadierów, cztery linie z objazdami',
        body: 'Od piątku autobusy linii 106 i 107 pojadą objazdami.',
      },
    ],
  };

  const alerts = warsawAlertsToDisruptions(payload);
  assert.equal(alerts[0].disruption_type, 'accident');
  assert.equal(alerts[0].is_emergency, true);
  assert.equal(alerts[0].severity, 'major');
  assert.equal(alerts[1].disruption_type, 'planned_works');
  assert.equal(alerts[1].severity, 'major');

  assert.deepEqual(warsawAlertsToDisruptions({ time: payload.time, alerts: [] }), []);
  assert.deepEqual(warsawAlertsToDisruptions(null), []);
});

test('nazwa przystanku WIATRACZNA nie udaje alertu pogodowego', () => {
  const [alert] = warsawAlertsToDisruptions({
    time: '2026-11-25T22:49:50+01:00',
    alerts: [
      {
        id: 'A/CHANGE/5',
        routes: ['123'],
        title: 'Czasowe zawieszenie funkcjonowania przystanku WIATRACZNA 53',
        body: 'W związku z pracami remontowymi chodnika przystanek zostaje zawieszony.',
      },
    ],
  });
  assert.equal(alert.disruption_type, 'planned_works');
  assert.equal(alert.is_emergency, false);
});

test('sanitizeAnalysisText czyści map_label i skraca do 3 słów', () => {
  const dirty = {
    is_transit_alert: true,
    headline: 'Awaria',
    map_label: '  Wykolejenie Tramwaju — Blokada Ruchu! ',
  };
  const clean = sanitizeAnalysisText(dirty);
  assert.equal(clean.map_label, 'wykolejenie tramwaju');

  const valid = sanitizeAnalysisText({ is_transit_alert: true, map_label: '  Wykolejenie. ' });
  assert.equal(valid.map_label, 'wykolejenie');

  const empty = sanitizeAnalysisText({ is_transit_alert: false, map_label: null });
  assert.equal(empty.map_label, null);
});

test('parseGzmList parsuje daty od/do i odrzuca wygasłe ponad 12h temu', () => {
  const html = `
    <div class="panel panel-default">
      <div class="panel-heading clearfix">
        <h2><a href="/v2/news/i/1001/">Wygasły remont</a></h2>
        <h2>Data obowiązywania od: 01.12.2026 do: 10.12.2026</h2>
      </div>
      <div class="panel-body"><p class="lead list_lead">Stary komunikat.</p></div>
    </div>
    <div class="panel panel-default">
      <div class="panel-heading clearfix">
        <h2><a href="/v2/news/i/1002/">Sylwester w Katowicach</a></h2>
        <h2>Data obowiązywania od: 31.12.2026 do: 01.01.2027</h2>
      </div>
      <div class="panel-body"><p class="lead list_lead">Zmiany dla linii 6 i 7.</p></div>
    </div>`;
  const nowMs = Date.parse('2026-12-26T15:00:00Z');
  const items = parseGzmList(html, 10, nowMs);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Sylwester w Katowicach');
  assert.match(items[0].validFromHint, /^2026-12-31/);
  assert.match(items[0].validToHint, /^2027-01-01/);
});

test('parseGzmStopTable parsuje tabelę 3229 bez LLM wraz z numerami słupków i linkami linii', () => {
  const html = `
    <table><tbody>
      <tr>
        <td>Bobrowniki</td>
        <td><strong>Podtąpkowice Droga do Sączowa 01 i 02</strong></td>
        <td>od 03.07.2026 godz. 9:00 do odwołania</td>
        <td>Czasowe zawieszenie obsługi przystanku</td>
        <td><a href="/v2/rozklady/3-17/">17</a>, <a href="/v2/rozklady/0-t6/">6</a></td>
      </tr>
      <tr>
        <td>Katowice</td>
        <td><strong>Katowice Pl. Wolności 01t</strong></td>
        <td>od 01.12.2026 do 05.12.2026</td>
        <td>Zmiana lokalizacji przystanku</td>
        <td><a href="/v2/rozklady/0-t7/">7</a></td>
      </tr>
    </tbody></table>`;
  const nowMs = Date.parse('2026-12-26T15:00:00Z');
  const alerts = parseGzmStopTable(html, { title: 'Zmiany przystankowe' }, '2026-12-26T15:00:00Z', nowMs);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].id, /^gzm-stop-/);
  assert.equal(alerts[0].scope, 'stop');
  assert.equal(alerts[0].severity, 'minor');
  assert.equal(alerts[0].already_in_gtfs, false);
  assert.deepEqual(alerts[0].all_lines, ['17', '6']);
  assert.equal(alerts[0].stops.length, 2);
  assert.equal(alerts[0].stops[0].name, 'Podtąpkowice Droga do Sączowa');
  assert.equal(alerts[0].stops[0].platform_code, '01');
  assert.equal(alerts[0].stops[1].platform_code, '02');
  assert.equal(alerts[0].stops[0].action, 'omitted');
  assert.match(alerts[0].valid_from, /^2026-07-03T09:00/);
});

test('extractGzmLineLinks i detectGzmRestoredNote działają deterministycznie', () => {
  const html = '<a href="/v2/rozklady/0-t13/">13</a> <a href="/v2/rozklady/3-85/">85</a> <a href="/v2/news/i/1/">x</a>';
  assert.deepEqual(extractGzmLineLinks(html), ['13', '85']);
  const nowMs = Date.parse('2026-12-26T15:00:00Z');
  const expired = detectGzmRestoredNote('Od 20 grudnia 2026 r. przywrócone zostaną stałe trasy linii 10 i 20.', nowMs);
  assert.equal(expired.hasRestoredNote, true);
  assert.equal(expired.expired, true);
  const expiredNoOd = detectGzmRestoredNote('Dotyczy linii 242. 18 grudnia 2026 r. przywrócone zostaną stałe trasy linii 242.', nowMs);
  assert.equal(expiredNoOd.hasRestoredNote, true);
  assert.equal(expiredNoOd.expired, true);
});

test('isWroclawRelevantTransit odrzuca PR, galerie, IMGW, DK i stare zakończone awarie', () => {
  const nowMs = Date.parse('2026-12-26T15:00:00Z');
  assert.equal(
    isWroclawRelevantTransit('Elf przejechał już milion kilometrów. Nowe pociągi wodorowe', 'Koleje Dolnośląskie.', null, nowMs),
    false,
  );
  assert.equal(
    isWroclawRelevantTransit('Światełkowy Tramwaj | ZDJĘCIA', 'Relacja z przejazdu.', null, nowMs),
    false,
  );
  assert.equal(
    isWroclawRelevantTransit('IMGW ostrzega przed gęstą mgłą', 'Ostrzeżenie dla kierowców.', null, nowMs),
    false,
  );
  assert.equal(
    isWroclawRelevantTransit('Wypadek na trasie do Czech', 'Ruch wahadłowy na DK33.', null, nowMs),
    false,
  );
  assert.equal(
    isWroclawRelevantTransit(
      'Awaria zwrotnicy usunięta: tramwaje 17 i 19 wracają na stałe trasy',
      'Ruch tramwajów wrócił do normy.',
      '2026-12-24T10:00:00Z',
      nowMs,
    ),
    false,
  );
  assert.equal(
    isWroclawRelevantTransit(
      'W Sylwestra zamkną ul. Kazimierza Wielkiego. Objazdy tramwajów',
      'Tramwaje linii 3 i 7 pojadą objazdem.',
      '2026-12-26T12:00:00Z',
      nowMs,
    ),
    true,
  );
});

test('parseMpkWroclawList wyciąga linie, okres i filtruje wygasłe po dacie z URL', () => {
  const html = `
    <div class="message__card">
      <div class="message__numbers"><span class="message__number">3</span><span class="message__number">7</span></div>
      <span class="date__value">31.12.2026 - 02.01.2027</span>
      <a href="https://mpk.wroc.pl/komunikat/1190/2027-01-02-sylwester">Sylwestrowa Noc</a>
    </div>
    <div class="message__card">
      <div class="message__numbers"><span class="message__number">11</span></div>
      <span class="date__value">01.12.2026 - 10.12.2026</span>
      <a href="https://mpk.wroc.pl/komunikat/1100/2026-12-10-stary">Stary komunikat</a>
    </div>`;
  const nowMs = Date.parse('2026-12-26T15:00:00Z');
  const items = parseMpkWroclawList(html, 10, nowMs);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].sourceLines, ['3', '7']);
  assert.match(items[0].validFromHint, /^2026-12-31/);
  assert.match(items[0].validToHint, /^2027-01-02/);
});

test('extractZtpKrakowMeta wyciąga date-message, lines i czystą treść', () => {
  const html = `
    <div class="post-content messages">
      <div class="card-header-message d-flex">
        <div class="date-message">od 23.12.2026 do 06.01.2027</div>
        <div class="lines">102, 513</div>
      </div>
      <div class="mt-3"><p>Linia 102 jedzie przez przystanek Rusznikarska 01.</p></div>
      <div class="addtoany_share">Share buttons</div>
    </div>`;
  const meta = extractZtpKrakowMeta(html);
  assert.match(meta.validFromHint, /^2026-12-23/);
  assert.match(meta.validToHint, /^2027-01-06/);
  assert.deepEqual(meta.sourceLines, ['102', '513']);
  assert.match(meta.bodyText, /Rusznikarska 01/);
  assert.ok(!meta.bodyText.includes('Share buttons'));
});

test('parsePoznanList parsuje box-news i pomija archiwum', () => {
  const html = `
    <div class="box-news">
      <a href="https://www.ztm.poznan.pl/aktualnosci/komunikaty/linia-152-zmiany/">
        <h2 class="box-news__title">Linia nr 152 zmiany</h2>
      </a>
      <div class="box-news__period">Od 28.12.2026</div>
    </div>
    <div class="box-news">
      <a href="https://www.ztm.poznan.pl/komunikaty/komunikaty-archiwum/">
        <h2 class="box-news__title">Archiwum</h2>
      </a>
    </div>`;
  const items = parsePoznanList(html, 10, Date.parse('2026-12-26T15:00:00Z'));
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Linia nr 152 zmiany');
  assert.match(items[0].validFromHint, /^2026-12-28/);
});

test('warsawAlertsToDisruptions parsuje przystanki, platform_code, line_changes, daty i scope', () => {
  const payload = {
    time: '2026-12-26T16:00:00+01:00',
    alerts: [
      {
        id: 'A/CHANGE/1',
        routes: ['129', '178', 'N35'],
        title: 'Przywrócenie ruchu na ul. Ryżowej',
        body: [
          'Od środy 23.12.2026 r. zostają wprowadzone zmiany:',
          '- Zostaje wznowione funkcjonowanie przystanku DZIECI WARSZAWY 01.',
          '- Zostaje zawieszone funkcjonowanie przystanku PRYSTORA 04.',
          '### Zmiany trasowe',
          '#### 178',
          'w kierunku Konwiktorska:',
          'PKP URSUS – … – Ryżowa – Dzieci Warszawy – KONWIKTORSKA.',
        ].join('\n'),
      },
      {
        id: 'A/CHANGE/2',
        routes: Array.from({ length: 25 }, (_, i) => String(i + 1)),
        title: 'Zmiany w funkcjonowaniu WTP w okresie świąteczno-noworocznym',
        body: 'Bardzo długa lista 301 linii i dni świątecznych.',
      },
    ],
  };

  const alerts = warsawAlertsToDisruptions(payload);
  assert.equal(alerts[0].is_resolved, false);
  assert.match(alerts[0].valid_from, /^2026-12-23/);
  assert.equal(alerts[0].scope, 'corridor');
  assert.equal(alerts[0].corridor.label, 'ul. Ryżowej');
  assert.equal(alerts[0].already_in_gtfs, true);
  assert.equal(alerts[0].stops.length, 2);
  assert.equal(alerts[0].stops[0].name, 'Dzieci Warszawy');
  assert.equal(alerts[0].stops[0].platform_code, '01');
  assert.equal(alerts[0].stops[0].action, 'restored');
  assert.equal(alerts[0].stops[1].name, 'Prystora');
  assert.equal(alerts[0].stops[1].platform_code, '04');
  assert.equal(alerts[0].stops[1].action, 'omitted');
  assert.equal(alerts[0].line_changes.length, 1);
  assert.equal(alerts[0].line_changes[0].line, '178');
  assert.equal(alerts[0].line_changes[0].direction, 'Konwiktorska');
  assert.ok(alerts[0].line_changes[0].via.includes('Ryżowa'));

  assert.equal(alerts[1].scope, 'citywide');
  assert.match(alerts[1].glance.problem, /25 linii/);
});

test('expandAndNormalizeAnalysis rozwija grupowane lines[] i rozdziela platform_code', () => {
  const expanded = expandAndNormalizeAnalysis(
    {
      is_transit_alert: true,
      headline: 'Zmiana tras',
      disruption_type: 'planned_works',
      line_changes: [{ lines: ['1', '2', '4'], change: 'detour', details: 'Objazd.' }],
      stops: [{ name: 'Pogoń Rybna 01', action: 'omitted' }],
    },
    {
      title: 'Remont',
      sourceLines: ['10'],
      validFromHint: '2026-12-28T00:00:00.000Z',
      validToHint: '2027-01-05T23:59:00.000Z',
    },
  );

  assert.equal(expanded.line_changes.length, 3);
  assert.deepEqual(expanded.line_changes.map((lc) => lc.line), ['1', '2', '4']);
  assert.deepEqual(expanded.line_changes[0].omitted_stops, []);
  assert.deepEqual(expanded.all_lines, ['1', '2', '4', '10']);
  assert.equal(expanded.stops[0].name, 'Pogoń Rybna');
  assert.equal(expanded.stops[0].platform_code, '01');
  assert.equal(expanded.valid_from, '2026-12-28T00:00:00.000Z');
  assert.equal(expanded.valid_to, '2027-01-05T23:59:00.000Z');
  assert.equal(expanded.scope, 'line');
  assert.equal(expanded.already_in_gtfs, true);
});

test('extractCandidateLinesFromText ignoruje gołe daty i drogi DK', () => {
  const gtfsIndex = {
    byLine: new Map([
      ['3', {}],
      ['26', {}],
      ['33', {}],
      ['102', {}],
    ]),
  };
  const text = 'Dnia 26 grudnia 2026 r. na drodze DK33 utrudnienia. Zmiana dla linii 3 i 102.';
  assert.deepEqual(extractCandidateLinesFromText(text, gtfsIndex).sort(), ['102', '3']);
});

test('findUnknownNames respektuje allCityStops i słowa pospolite', () => {
  const analysis = {
    is_transit_alert: true,
    headline: 'Sylwester: zmiany MPK przy przystanku Krzyki',
    glance: { problem: 'W grudniu obowiązują zmiany w ZTM i PKP.', solution: null },
    stops: [{ name: 'Małcużyńskiego' }],
  };
  const cityStops = new Set(['malcuzynskiego', 'krzyki']);
  assert.deepEqual(findUnknownNames(analysis, 'Brak nazw.', null, cityStops), []);
});

test('splitStopPlatformCode nie rozbija roku 1920', () => {
  assert.deepEqual(splitStopPlatformCode('Bitwy Warszawskiej 1920 r. 01'), {
    name: 'Bitwy Warszawskiej 1920 r.',
    platform_code: '01',
  });
  assert.deepEqual(splitStopPlatformCode('Bitwy Warszawskiej 1920'), {
    name: 'Bitwy Warszawskiej 1920',
    platform_code: null,
  });
});
