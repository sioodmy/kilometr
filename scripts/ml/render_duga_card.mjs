// Generuje czystą grafikę 1600x900 (16:9, Twitter/X) dla modelu Kilometr Duga.
// Układ: centralny nagłówek "Kilometr Duga" + 2 kolumny:
// - lewa: 3 prawdziwe przykłady z grudniowego zbioru testowego (Duga vs faktycznie)
// - prawa: zgodność co do minuty po progu pewności + czyste informacje o datasecie.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ART_DIR = path.resolve('scripts/ml/artifacts');

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 3 autentyczne kursy z grudniowego zbioru testowego (strict future test, 2026-12):
const examples = [
  {
    cityLine: 'Gdańsk · Autobus 111',
    context: '17 grudnia, 16:05, deszcz +4°C',
    dugaSec: 906,
    realSec: 904,
    dugaLabel: '+15 min 06 s',
    realLabel: '+15 min 04 s',
    diffLabel: 'błąd 2 s',
  },
  {
    cityLine: 'GZM · Autobus 160',
    context: '22 grudnia, 15:03, cała linia bez GPS',
    dugaSec: 734,
    realSec: 733,
    dugaLabel: '+12 min 14 s',
    realLabel: '+12 min 13 s',
    diffLabel: 'błąd 1 s',
  },
  {
    cityLine: 'Warszawa · Tramwaj 4',
    context: '14 grudnia, 08:00, gołoledź -3°C',
    dugaSec: 321,
    realSec: 318,
    dugaLabel: '+5 min 21 s',
    realLabel: '+5 min 18 s',
    diffLabel: 'błąd 3 s',
  },
];

const MAX_BAR_SEC = 960;
const BAR_TRACK_W = 470;
const barW = (s) => Math.max(36, Math.round((Math.min(s, MAX_BAR_SEC) / MAX_BAR_SEC) * BAR_TRACK_W));

let examplesSvg = '';
let ey = 232;
for (const ex of examples) {
  const dw = barW(ex.dugaSec);
  const rw = barW(ex.realSec);
  examplesSvg += `
    <rect x="64" y="${ey}" width="816" height="178" rx="22" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
    <text x="96" y="${ey + 40}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="24" font-weight="700">${esc(ex.cityLine)}</text>
    <text x="96" y="${ey + 64}" fill="#96aa9a" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5" font-weight="500">${esc(ex.context)}</text>
    <text x="848" y="${ey + 42}" text-anchor="end" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="19" font-weight="700">${esc(ex.diffLabel)}</text>

    <!-- Pasek Duga -->
    <text x="96" y="${ey + 109}" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="700">Duga</text>
    <rect x="214" y="${ey + 92}" width="${BAR_TRACK_W}" height="22" rx="11" fill="#101713"/>
    <rect x="214" y="${ey + 92}" width="${dw}" height="22" rx="11" fill="url(#mintGrad)"/>
    <text x="848" y="${ey + 109}" text-anchor="end" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="19" font-weight="700">${esc(ex.dugaLabel)}</text>

    <!-- Pasek Faktycznie -->
    <text x="96" y="${ey + 148}" fill="#b7c6b9" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="500">Faktycznie</text>
    <rect x="214" y="${ey + 131}" width="${BAR_TRACK_W}" height="22" rx="11" fill="#101713"/>
    <rect x="214" y="${ey + 131}" width="${rw}" height="22" rx="11" fill="#526a5b"/>
    <text x="848" y="${ey + 148}" text-anchor="end" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="19" font-weight="600">${esc(ex.realLabel)}</text>
  `;
  ey += 200;
}

const datasetFacts = [
  ['775 tys. kursów', '11 polskich miast, lipiec do grudnia 2026'],
  ['Pogoda, święta i awarie', 'Godzinowa pogoda i 55 tys. komunikatów'],
  ['Niezależna weryfikacja', 'Grudzień + surowe feedy ZTP Kraków i ZTM Gdańsk'],
  ['200 KB na telefonie', 'Działa lokalnie i w nieznanych miastach'],
];

let factsSvg = '';
let fy = 574;
for (let i = 0; i < datasetFacts.length; i++) {
  const [head, desc] = datasetFacts[i];
  if (i > 0) {
    factsSvg += `<line x1="948" y1="${fy - 22}" x2="1504" y2="${fy - 22}" stroke="#243429" stroke-width="1"/>`;
  }
  factsSvg += `
    <text x="948" y="${fy + 4}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">${esc(head)}</text>
    <text x="948" y="${fy + 28}" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5" font-weight="400">${esc(desc)}</text>
  `;
  fy += 66;
}

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#101713"/>
      <stop offset="100%" stop-color="#0c120e"/>
    </linearGradient>
    <radialGradient id="topGlow" cx="0.5" cy="0.06" r="0.52">
      <stop offset="0%" stop-color="#00a884" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#00a884" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="rightGlow" cx="0.82" cy="0.34" r="0.38">
      <stop offset="0%" stop-color="#7fdbb1" stop-opacity="0.11"/>
      <stop offset="100%" stop-color="#7fdbb1" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mintGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#00a884"/>
      <stop offset="100%" stop-color="#7fdbb1"/>
    </linearGradient>
  </defs>

  <!-- Tło i delikatne linie sieci torowej -->
  <rect width="1600" height="900" fill="url(#bgGrad)"/>
  <rect width="1600" height="900" fill="url(#topGlow)"/>
  <rect width="1600" height="900" fill="url(#rightGlow)"/>
  <g stroke="#1a2820" stroke-width="1.5" fill="none" opacity="0.65">
    <path d="M 0 156 L 340 156 Q 395 156 430 120 L 550 0"/>
    <path d="M 1050 0 L 1170 120 Q 1205 156 1260 156 L 1600 156"/>
  </g>

  <!-- Wyśrodkowany nagłówek: oficjalne logo + "Kilometr Duga" -->
  <g transform="translate(574, 46)">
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
    <text x="74" y="52" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="56" font-weight="800" letter-spacing="-1.2">Kilometr <tspan fill="#7fdbb1">Duga</tspan></text>
  </g>
  <text x="800" y="144" text-anchor="middle" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="21" font-weight="400">Szacowanie opóźnień tramwajów i autobusów bez nadajników GPS</text>

  <!-- LEWA KOLUMNA: 3 wybrane przykłady -->
  <text x="64" y="210" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="18" font-weight="600">Przykłady z grudniowych testów (bez GPS na pojeździe)</text>
  ${examplesSvg}

  <!-- PRAWA KOLUMNA: Winrate co do minuty + czyste dane o zbiorze -->
  <rect x="912" y="232" width="624" height="270" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  <text x="948" y="346" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="112" font-weight="800" letter-spacing="-3">81%</text>
  <text x="1202" y="302" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">zgodności</text>
  <text x="1202" y="336" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">co do minuty</text>
  <text x="948" y="392" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="17">Dla szacunków powyżej progu pewności (błąd do 60 s)</text>
  <line x1="948" y1="418" x2="1504" y2="418" stroke="#243429" stroke-width="1"/>
  <text x="948" y="456" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">97%</text>
  <text x="948" y="480" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">trafień w granicach ±2 min</text>
  <text x="1248" y="456" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">41 s</text>
  <text x="1248" y="480" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">średni błąd po progu</text>

  <rect x="912" y="524" width="624" height="286" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  ${factsSvg}

  <!-- Czysta stopka -->
  <text x="64" y="866" fill="#7c9080" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">Dane z otwartych feedów przewoźników, testowane na nieznanym miesiącu (grudzień 2026)</text>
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
