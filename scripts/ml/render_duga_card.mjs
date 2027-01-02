// Generuje grafikę 1600x900 (16:9, Twitter/X) dla modelu Kilometr Duga 0.1.
// Używa 1:1 prawdziwych kolorów LineBadge (resolveLineBadgeIdentity) i ikon
// Material (directions-bus, tram) z aplikacji Kilometr. Zero pigułek i kropek.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ART_DIR = path.resolve('scripts/ml/artifacts');

// Dokładne ścieżki SVG Material Icons z src/map/routeMapDocument.ts (viewBox 0 0 24 24).
const ICON_PATH = {
  bus: 'M4 16c0 .88.39 1.67 1 2.22V20c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h8v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1.78c.61-.55 1-1.34 1-2.22V6c0-3.5-3.58-4-8-4s-8 .5-8 4zm3.5 1c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17m9 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5m1.5-6H6V6h12z',
  tram: 'M19 16.94V8.5c0-2.79-2.61-3.4-6.01-3.49l.76-1.51H17V2H7v1.5h4.75l-.76 1.52C7.86 5.11 5 5.73 5 8.5v8.44c0 1.45 1.19 2.66 2.59 2.97L6 21.5v.5h2.23l2-2H14l2 2h2v-.5L16.5 20h-.08c1.69 0 2.58-1.37 2.58-3.06m-7 1.56c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5m5-4.5H7V9h10z',
};

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Renderuje autentyczny LineBadge z aplikacji (shape.small/medium, kolor bg,
 * czarny tekst + ikona directions-bus lub tram). Zwraca { svg, width }.
 */
function renderLineBadge({ x, y, line, mode, bg, fg = '#000000', size = 'medium' }) {
  const isLarge = size === 'large';
  const isSmall = size === 'small';
  const h = isLarge ? 44 : isSmall ? 30 : 36;
  const rx = isLarge ? 12 : isSmall ? 8 : 10;
  const iconPx = isLarge ? 22 : isSmall ? 15 : 18;
  const fontSize = isLarge ? 22 : isSmall ? 14.5 : 17.5;
  const padX = isLarge ? 13 : isSmall ? 8 : 10;
  const gap = isLarge ? 7 : isSmall ? 4.5 : 5.5;
  const charW = fontSize * 0.62;
  const textW = Math.max(charW, line.length * charW);
  const w = Math.round(padX * 2 + iconPx + gap + textW);
  const iconScale = iconPx / 24;
  const iconY = y + (h - iconPx) / 2;
  const textX = x + padX + iconPx + gap;
  const textY = y + h * 0.5 + fontSize * 0.36;

  const svg = `
    <g>
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${bg}"/>
      <g transform="translate(${x + padX}, ${iconY}) scale(${iconScale.toFixed(4)})">
        <path d="${ICON_PATH[mode]}" fill="${fg}"/>
      </g>
      <text x="${textX}" y="${textY}" fill="${fg}" font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="-0.2">${esc(line)}</text>
    </g>
  `;
  return { svg, width: w, height: h };
}

// 5 prawdziwych sąsiednich autobusów z GZM wokół linii 160 w dniu 22.12.2026 15:03 (Mysłowice):
const cx = 492;
const cy = 352;
const neighbors = [
  { line: '149', mode: 'bus', bg: '#CECC50', delay: '+10 min', x: 138, y: 264 },
  { line: 'M13', mode: 'bus', bg: '#FFB1C5', delay: '+12 min', x: 716, y: 262 },
  { line: '35',  mode: 'bus', bg: '#FFB95A', delay: '+8 min',  x: 112, y: 392 },
  { line: '931', mode: 'bus', bg: '#87CFFA', delay: '+6 min',  x: 254, y: 422 },
  { line: '18',  mode: 'bus', bg: '#FFB596', delay: '+22 min', x: 726, y: 398 },
];

let radarLinesSvg = '';
let neighborsSvg = '';
for (const n of neighbors) {
  const b = renderLineBadge({ x: n.x, y: n.y, line: n.line, mode: n.mode, bg: n.bg, size: 'small' });
  const nx = n.x + b.width / 2;
  const ny = n.y + b.height / 2;
  radarLinesSvg += `<line x1="${nx}" y1="${ny}" x2="${cx}" y2="${cy}" stroke="#7fdbb1" stroke-width="1.6" stroke-dasharray="5 6" opacity="0.48"/>`;
  neighborsSvg += `
    <g>
      <rect x="${n.x - 8}" y="${n.y - 8}" width="${b.width + 78}" height="${b.height + 16}" rx="13" fill="#101713" stroke="#293d30" stroke-width="1.2"/>
      ${b.svg}
      <text x="${n.x + b.width + 9}" y="${n.y + 20}" fill="#d6e4d8" font-family="Inter, DejaVu Sans, sans-serif" font-size="14.5" font-weight="700">${esc(n.delay)}</text>
    </g>
  `;
}

// Środkowy kurs bez GPS: GZM 160 (#ABCAE5), idealnie wyśrodkowany w ramce.
const ghostW = 152;
const ghostH = 82;
const ghostX = cx - ghostW / 2;
const ghostY = cy - ghostH / 2;
const badge160Probe = renderLineBadge({ x: 0, y: 0, line: '160', mode: 'bus', bg: '#ABCAE5', size: 'medium' });
const badge160 = renderLineBadge({
  x: Math.round(cx - badge160Probe.width / 2),
  y: ghostY + 10,
  line: '160',
  mode: 'bus',
  bg: '#ABCAE5',
  size: 'medium',
});

// 2 zwarte wiersze porównawcze pod radarem (prawdziwe kursy z grudnia + realne kolory LineBadge):
const compactRows = [
  {
    y: 604,
    line: '111',
    mode: 'bus',
    bg: '#96CCFF',
    city: 'Gdańsk',
    ctx: '17 gru · deszcz',
    sched: '16:05',
    dugaTime: '16:20',
    dugaDelta: '+15 min 06 s',
    realTime: '16:20',
    realDelta: '+15 min 04 s',
    err: '2 s',
  },
  {
    y: 716,
    line: '4',
    mode: 'tram',
    bg: '#FFB95A',
    city: 'Warszawa',
    ctx: '14 gru · gołoledź -3°C',
    sched: '08:00',
    dugaTime: '08:05',
    dugaDelta: '+5 min 21 s',
    realTime: '08:05',
    realDelta: '+5 min 18 s',
    err: '3 s',
  },
];

let rowsSvg = '';
for (const r of compactRows) {
  const b = renderLineBadge({ x: 92, y: r.y + 30, line: r.line, mode: r.mode, bg: r.bg, size: 'medium' });
  rowsSvg += `
    <rect x="64" y="${r.y}" width="856" height="96" rx="20" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
    ${b.svg}
    <text x="${92 + b.width + 14}" y="${r.y + 44}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">${esc(r.city)}</text>
    <text x="${92 + b.width + 14}" y="${r.y + 66}" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="14">${esc(r.ctx)}</text>

    <!-- Rozkład (przekreślony) -->
    <text x="410" y="${r.y + 33}" fill="#788c7d" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.5" font-weight="600">ROZKŁAD</text>
    <text x="410" y="${r.y + 64}" fill="#788c7d" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="24" font-weight="700" text-decoration="line-through">${esc(r.sched)}</text>

    <!-- Strzałka -->
    <path d="M 488 ${r.y + 56} H 510 M 504 ${r.y + 50} L 511 ${r.y + 56} L 504 ${r.y + 62}" stroke="#4e6958" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>

    <!-- Duga 0.1 -->
    <text x="530" y="${r.y + 33}" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.5" font-weight="700">DUGA 0.1</text>
    <text x="530" y="${r.y + 62}" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="25" font-weight="800">${esc(r.dugaTime)}</text>
    <text x="530" y="${r.y + 81}" fill="#98c9b0" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">${esc(r.dugaDelta)}</text>

    <!-- Przyjechał -->
    <text x="676" y="${r.y + 33}" fill="#b7c6b9" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.5" font-weight="600">PRZYJECHAŁ</text>
    <text x="676" y="${r.y + 62}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="25" font-weight="700">${esc(r.realTime)}</text>
    <text x="676" y="${r.y + 81}" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">${esc(r.realDelta)}</text>

    <!-- Różnica -->
    <text x="892" y="${r.y + 44}" text-anchor="end" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="22" font-weight="800">${esc(r.err)}</text>
    <text x="892" y="${r.y + 65}" text-anchor="end" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">różnicy</text>
  `;
}

const datasetFacts = [
  ['775 tys. kursów', '11 polskich miast, lipiec do grudnia 2026'],
  ['Pogoda, święta i awarie', '55 tys. komunikatów i pogoda co godzinę'],
  ['Niezależny test', 'Grudzień oraz feedy ZTP Kraków i ZTM Gdańsk'],
  ['200 KB na telefonie', 'Działa lokalnie, bez ID linii i miast'],
];

let factsSvg = '';
let fy = 556;
for (let i = 0; i < datasetFacts.length; i++) {
  const [head, desc] = datasetFacts[i];
  if (i > 0) {
    factsSvg += `<line x1="984" y1="${fy - 21}" x2="1504" y2="${fy - 21}" stroke="#243429" stroke-width="1"/>`;
  }
  factsSvg += `
    <text x="984" y="${fy + 4}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">${esc(head)}</text>
    <text x="984" y="${fy + 28}" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">${esc(desc)}</text>
  `;
  fy += 68;
}

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#101713"/>
      <stop offset="100%" stop-color="#0b110d"/>
    </linearGradient>
    <radialGradient id="topGlow" cx="0.5" cy="0.06" r="0.5">
      <stop offset="0%" stop-color="#00a884" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#00a884" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="radarGlow" cx="0.31" cy="0.39" r="0.25">
      <stop offset="0%" stop-color="#00a884" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#00a884" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="radarClip">
      <rect x="64" y="230" width="856" height="258"/>
    </clipPath>
  </defs>

  <!-- Tło -->
  <rect width="1600" height="900" fill="url(#bgGrad)"/>
  <rect width="1600" height="900" fill="url(#topGlow)"/>
  <rect width="1600" height="900" fill="url(#radarGlow)"/>

  <!-- Wyśrodkowany nagłówek: oficjalne logo + "Kilometr Duga 0.1" -->
  <g transform="translate(534, 42)">
    <rect x="0" y="6" width="54" height="54" rx="14" fill="#00a884"/>
    <g transform="translate(27, 33) scale(0.043) translate(-512, -512)">
      <g fill="none" stroke="#04362c" stroke-width="80" stroke-linecap="round" stroke-linejoin="round">
        <line x1="352" y1="180" x2="352" y2="794"/>
        <path d="M 352 512 C 390 380, 480 300, 600 220"/>
        <path d="M 352 512 C 400 664, 510 754, 672 754"/>
      </g>
      <g transform="translate(605, 215) rotate(-35)">
        <path d="M -18 -68 L 96 0 L -18 68 L 8 0 Z" fill="#04362c" stroke="#04362c" stroke-width="40" stroke-linejoin="round" stroke-linecap="round"/>
      </g>
      <circle cx="352" cy="512" r="102" fill="#04362c"/>
      <circle cx="352" cy="512" r="50" fill="#00a884"/>
      <circle cx="672" cy="754" r="32" fill="#04362c"/>
    </g>
    <text x="72" y="52" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="54" font-weight="800" letter-spacing="-1.2">Kilometr <tspan fill="#7fdbb1">Duga 0.1</tspan></text>
  </g>
  <text x="800" y="136" text-anchor="middle" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="20">Widzi opóźnienia tramwajów i autobusów, które nie mają GPS</text>

  <!-- LEWA KOLUMNA: GÓRA — Schemat radaru dla realnego przypadku GZM 160 (cała linia bez GPS) -->
  <rect x="64" y="180" width="856" height="408" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  <text x="92" y="218" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">GZM · Mysłowice, 22 grudnia</text>
  <text x="892" y="218" text-anchor="end" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="700">0 GPS na całej linii 160</text>

  <!-- Korytarz i kręgi radaru Duga -->
  <g clip-path="url(#radarClip)">
    <path d="M 88 378 C 250 374, 340 356, 492 352 C 640 348, 760 326, 896 314" fill="none" stroke="#253a2d" stroke-width="14" stroke-linecap="round"/>
    <path d="M 88 378 C 250 374, 340 356, 492 352 C 640 348, 760 326, 896 314" fill="none" stroke="#365442" stroke-width="2" stroke-dasharray="10 10"/>
    <circle cx="${cx}" cy="${cy}" r="96" fill="none" stroke="#00a884" stroke-width="1.4" opacity="0.34"/>
    <circle cx="${cx}" cy="${cy}" r="168" fill="none" stroke="#00a884" stroke-width="1.2" opacity="0.20"/>
    <circle cx="${cx}" cy="${cy}" r="244" fill="none" stroke="#00a884" stroke-width="1" opacity="0.11"/>
    ${radarLinesSvg}
  </g>

  <!-- Prawdziwi sąsiedzi z GPS -->
  ${neighborsSvg}

  <!-- Centralny "niewidzialny" autobus 160 (brak GPS) -->
  <rect x="${ghostX}" y="${ghostY}" width="${ghostW}" height="${ghostH}" rx="18" fill="#101713" fill-opacity="0.94" stroke="#7fdbb1" stroke-width="2.2" stroke-dasharray="7 5"/>
  ${badge160.svg}
  <text x="${cx}" y="${ghostY + 69}" text-anchor="middle" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" font-weight="800" letter-spacing="1.2">BRAK GPS</text>

  <!-- Dolny pasek wyniku radaru (Rozkład -> Duga 0.1 vs Przyjechał) -->
  <line x1="92" y1="490" x2="892" y2="490" stroke="#243429" stroke-width="1.2"/>

  <text x="92" y="518" fill="#788c7d" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" font-weight="600">ROZKŁAD</text>
  <text x="92" y="554" fill="#788c7d" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="30" font-weight="700" text-decoration="line-through">15:03</text>

  <path d="M 206 544 H 236 M 228 536 L 238 544 L 228 552" stroke="#4e6958" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>

  <text x="262" y="518" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" font-weight="700">DUGA 0.1</text>
  <text x="262" y="554" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="32" font-weight="800">15:15</text>
  <text x="358" y="553" fill="#98c9b0" font-family="Inter, DejaVu Sans, sans-serif" font-size="17" font-weight="600">+12 min 14 s</text>

  <text x="516" y="518" fill="#b7c6b9" font-family="Inter, DejaVu Sans, sans-serif" font-size="13" font-weight="600">PRZYJECHAŁ</text>
  <text x="516" y="554" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="32" font-weight="700">15:15</text>
  <text x="612" y="553" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="17" font-weight="500">+12 min 13 s</text>

  <text x="892" y="544" text-anchor="end" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="800">1 s</text>
  <text x="892" y="566" text-anchor="end" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5">różnicy</text>

  <!-- LEWA KOLUMNA: DÓŁ — 2 szybkie wiersze z prawdziwymi LineBadge -->
  ${rowsSvg}

  <!-- PRAWA KOLUMNA: Winrate co do minuty + czyste informacje o datasecie -->
  <rect x="948" y="180" width="588" height="314" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  <text x="984" y="302" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="114" font-weight="800" letter-spacing="-3">89%</text>
  <text x="1248" y="256" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">zgodności</text>
  <text x="1248" y="290" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">co do minuty</text>
  <text x="984" y="352" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="17">Dla szacunków powyżej progu pewności (błąd ≤ 60 s)</text>
  <line x1="984" y1="382" x2="1504" y2="382" stroke="#243429" stroke-width="1"/>
  <text x="984" y="432" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="32" font-weight="700">99%</text>
  <text x="984" y="458" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">w granicach ±2 min</text>
  <text x="1264" y="432" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="32" font-weight="700">31 s</text>
  <text x="1264" y="458" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">średni błąd po progu</text>

  <rect x="948" y="512" width="588" height="300" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  ${factsSvg}

  <!-- Minimalna stopka -->
  <text x="64" y="866" fill="#7c9080" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">Prawdziwe kursy z grudniowego zbioru testowego</text>
  <text x="1536" y="866" text-anchor="end" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="700">kilometr.app</text>
</svg>
`;

const svgPath = path.join(ART_DIR, 'kilometr-duga-twitter.svg');
const pngPath = path.join(ART_DIR, 'kilometr-duga-twitter.png');
fs.writeFileSync(svgPath, svg, 'utf8');

execFileSync('magick', [
  '-density',
  '192',
  '-background',
  '#101713',
  svgPath,
  '-resize',
  '1600x900!',
  '-strip',
  pngPath,
]);
const sz = fs.statSync(pngPath).size;
console.log(`Rendered ${pngPath} (${(sz / 1024).toFixed(1)} KB)`);
