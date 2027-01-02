// Generuje grafike 1600x900 (16:9, Twitter/X) prezentujaca lokalny model opoznien
// Kilometra w ludzkim jezyku, na bazie realnych plikow benchmarku z scripts/ml/artifacts/.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ART_DIR = path.resolve('scripts/ml/artifacts');
const ext = JSON.parse(fs.readFileSync(path.join(ART_DIR, 'external_benchmark.json'), 'utf8'));
const v2 = JSON.parse(fs.readFileSync(path.join(ART_DIR, 'mobile_champion_v2_report.json'), 'utf8'));
const v1 = JSON.parse(fs.readFileSync(path.join(ART_DIR, 'benchmark_report.json'), 'utf8'));

const latencyArg = process.argv.find((a) => a.startsWith('--latency-ms='));
const latencyPerTripMs = latencyArg ? Number(latencyArg.split('=')[1]) : 0.04;

function fmtMinSec(sec) {
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m === 0) return `${r} s`;
  return `${m} min ${String(r).padStart(2, '0')} s`;
}

const kr = ext.krakow_ztp_2026;
const gd = ext.gdansk_raw_gps;
const all11Old = v1.models.B1_Kilometr_Current.all.mae_s;
const all11Zero = v1.models.B0_Zero_Schedule.all.mae_s;
const all11New = v2.winner.test_metrics.mae_s;
const all11Med = v2.winner.test_metrics.med_ae_s;
const f1Old = v1.models.B1_Kilometr_Current.all.late3m_f1;
const f1New = v2.winner.test_metrics.late3m_f1;
const f1Gain = (f1New / f1Old).toFixed(1).replace('.', ',');
const covPct = Math.round(v2.winner.calibration.test_cqr_cov80 * 100);
const krDrop = Math.round((1 - kr.all.mobile_mae / kr.all.kilometr_old_mae) * 100);
const gdDrop = Math.round((1 - gd.all.mobile_mae / gd.all.kilometr_old_mae) * 100);
const allDrop = Math.round((1 - all11New / all11Old) * 100);
const krTramHit = Math.round(kr.tram.within_120s * 100);
const krRegB = fmtMinSec(kr.regime_B.mobile_mae);

const locoRows = [
  ['Kraków', v2.loco_zero_shot.krakow],
  ['Szczecin', v2.loco_zero_shot.szczecin],
  ['Poznań', v2.loco_zero_shot.poznan],
  ['Warszawa', v2.loco_zero_shot.warszawa],
];

// Skala slupkow: max 145 s -> 590 px szerokosci.
const MAX_SEC = 145;
const BAR_MAX_W = 590;
const barW = (sec) => Math.max(24, Math.round((Math.min(sec, MAX_SEC) / MAX_SEC) * BAR_MAX_W));

const latencyLabel =
  latencyPerTripMs < 0.1
    ? `${Math.round(latencyPerTripMs * 1000)} µs / kurs`
    : `${latencyPerTripMs.toFixed(2).replace('.', ',')} ms / kurs`;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderBarGroup(y, title, subtitle, rows) {
  let out = `<text x="92" y="${y}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="22" font-weight="700">${esc(title)}</text>`;
  out += `<text x="92" y="${y + 24}" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="14.5" font-weight="500">${esc(subtitle)}</text>`;
  let cy = y + 42;
  for (const r of rows) {
    const w = barW(r.sec);
    const fill = r.accent ? 'url(#mintGrad)' : r.mid ? '#42594a' : '#2d3d33';
    const labelFill = r.accent ? '#eef4ee' : '#b1bfb2';
    const valFill = r.accent ? '#7fdbb1' : '#b1bfb2';
    const fw = r.accent ? '700' : '500';
    out += `
      <text x="92" y="${cy + 19}" fill="${labelFill}" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5" font-weight="${fw}">${esc(r.label)}</text>
      <rect x="278" y="${cy + 3}" width="${BAR_MAX_W}" height="22" rx="11" fill="#121a15"/>
      <rect x="278" y="${cy + 3}" width="${w}" height="22" rx="11" fill="${fill}"/>
      <text x="${278 + w + 12}" y="${cy + 19}" fill="${valFill}" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="${fw}">${esc(fmtMinSec(r.sec))}${r.badge ? `  (${esc(r.badge)})` : ''}</text>
    `;
    cy += 33;
  }
  return out;
}

const barBlock1 = renderBarGroup(
  300,
  'Kraków (niezależny feed ZTP, 3,4 mln przejazdów)',
  `Nawet gdy cała linia nie ma GPS: ${krRegB} · Tramwaje: ${Math.round(kr.tram.mobile_mae)} s (${krTramHit}% w ±2 min)`,
  [
    { label: 'Rozkład jazdy', sec: kr.all.zero_mae },
    { label: 'Wcześniej w apce', sec: kr.all.kilometr_old_mae, mid: true },
    { label: 'Nowy model', sec: kr.all.mobile_mae, accent: true, badge: `-${krDrop}%` },
  ],
);

const barBlock2 = renderBarGroup(
  475,
  'Gdańsk (surowe migawki GPS ZTM, grudzień)',
  `Autobusy bez GPS: błąd spadł z ${fmtMinSec(gd.bus.kilometr_old_mae)} do ${fmtMinSec(gd.bus.mobile_mae)}`,
  [
    { label: 'Rozkład jazdy', sec: gd.all.zero_mae },
    { label: 'Wcześniej w apce', sec: gd.all.kilometr_old_mae, mid: true },
    { label: 'Nowy model', sec: gd.all.mobile_mae, accent: true, badge: `-${gdDrop}%` },
  ],
);

const barBlock3 = renderBarGroup(
  650,
  '11 polskich miast razem (234 tys. testów w grudniu)',
  `Połowa prognoz trafia w ±${Math.round(all11Med)} s · Z progiem pewności: 89% trafnych alertów (błąd -51%)`,
  [
    { label: 'Rozkład jazdy', sec: all11Zero },
    { label: 'Wcześniej w apce', sec: all11Old, mid: true },
    { label: 'Nowy model', sec: all11New, accent: true, badge: `-${allDrop}%` },
  ],
);

let locoSvg = '';
let ly = 326;
for (const [cityName, row] of locoRows) {
  const drop = Math.round((1 - row.zero_shot_all.mae_s / row.kilometr_old_mae) * 100);
  locoSvg += `
    <rect x="1084" y="${ly - 24}" width="424" height="44" rx="12" fill="#141e17" stroke="#26362b" stroke-width="1"/>
    <text x="1102" y="${ly + 3}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="16" font-weight="600">${esc(cityName)}</text>
    <text x="1225" y="${ly + 3}" fill="#8fa393" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">${esc(fmtMinSec(row.kilometr_old_mae))} →</text>
    <text x="1340" y="${ly + 3}" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="16.5" font-weight="700">${esc(fmtMinSec(row.zero_shot_all.mae_s))}</text>
    <rect x="1444" y="${ly - 14}" width="54" height="24" rx="12" fill="#1f3b2c"/>
    <text x="1471" y="${ly + 3}" text-anchor="middle" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5" font-weight="700">-${drop}%</text>
  `;
  ly += 54;
}

const signals = [
  ['Ruch na korytarzu', 'Inne pojazdy na tej samej trasie'],
  ['Sąsiednie kursy', 'Pojazdy jadące przed i za Tobą'],
  ['Pogoda i gołoledź', 'Śnieg, mróz i opady na żywo'],
  ['Polskie święta', 'Dni wolne, ferie i długie weekendy'],
  ['Awarie i objazdy', 'Słowa kluczowe z komunikatów'],
  ['Próg pewności', '89% trafnych alertów opóźnień'],
];
let sigSvg = '';
for (let i = 0; i < signals.length; i++) {
  const col = i % 2;
  const row = Math.floor(i / 2);
  const sx = 1084 + col * 216;
  const sy = 626 + row * 58;
  sigSvg += `
    <rect x="${sx}" y="${sy}" width="208" height="48" rx="12" fill="#141e17" stroke="#26362b" stroke-width="1"/>
    <circle cx="${sx + 16}" cy="${sy + 24}" r="4" fill="#7fdbb1"/>
    <text x="${sx + 28}" y="${sy + 21}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5" font-weight="700">${esc(signals[i][0])}</text>
    <text x="${sx + 28}" y="${sy + 38}" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="11">${esc(signals[i][1])}</text>
  `;
}

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#101713"/>
      <stop offset="100%" stop-color="#0d1410"/>
    </linearGradient>
    <radialGradient id="glowTL" cx="0.18" cy="0.12" r="0.55">
      <stop offset="0%" stop-color="#00a884" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#00a884" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowBR" cx="0.88" cy="0.88" r="0.45">
      <stop offset="0%" stop-color="#7fdbb1" stop-opacity="0.10"/>
      <stop offset="100%" stop-color="#7fdbb1" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mintGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#00a884"/>
      <stop offset="100%" stop-color="#7fdbb1"/>
    </linearGradient>
  </defs>

  <!-- Tło i delikatna siatka korytarzy komunikacyjnych -->
  <rect width="1600" height="900" fill="url(#bgGrad)"/>
  <rect width="1600" height="900" fill="url(#glowTL)"/>
  <rect width="1600" height="900" fill="url(#glowBR)"/>
  <g stroke="#1b2920" stroke-width="1.5" fill="none" opacity="0.7">
    <path d="M 0 190 L 420 190 Q 480 190 520 150 L 660 0"/>
    <path d="M 1180 0 L 1360 180 Q 1400 220 1460 220 L 1600 220"/>
    <path d="M 0 845 L 1600 845"/>
    <circle cx="480" cy="180" r="6" fill="#101713" stroke="#2c4434" stroke-width="2.5"/>
    <circle cx="1380" cy="200" r="6" fill="#101713" stroke="#2c4434" stroke-width="2.5"/>
  </g>

  <!-- Górny pasek: oficjalne logo Kilometr + metryki działania na telefonie -->
  <g transform="translate(64, 42)">
    <rect width="46" height="46" rx="12" fill="#00a884"/>
    <g transform="translate(23, 23) scale(0.037) translate(-512, -512)">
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
    <text x="60" y="32" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700" letter-spacing="-0.3">Kilometr</text>
  </g>

  <!-- Prawy gorny pasek: konkretne parametry na telefonie -->
  <rect x="856" y="45" width="680" height="40" rx="20" fill="#19231c" stroke="#2c3d31" stroke-width="1.2"/>
  <circle cx="882" cy="65" r="5" fill="#7fdbb1"/>
  <text x="898" y="71" fill="#d7e4d9" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5" font-weight="600">Lokalnie na telefonie · 200 KB · ${esc(latencyLabel)} · ${esc(f1Gain)}× lepsze wykrywanie korków</text>

  <!-- Główny tytuł -->
  <text x="64" y="152" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="48" font-weight="800" letter-spacing="-0.8">Tramwaj lub autobus nie ma GPS?</text>
  <text x="64" y="206" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="48" font-weight="800" letter-spacing="-0.8">Kilometr i tak zna jego opóźnienie.</text>
  <text x="64" y="242" fill="#b1bfb2" font-family="Inter, DejaVu Sans, sans-serif" font-size="19.5" font-weight="400">Model ocenia opóźnienie na bieżąco z ruchu na korytarzu, pogody, świąt i awarii. Działa też w nowych miastach bez douczania.</text>

  <!-- LEWA KARTA: Porównanie błędu na realnych danych -->
  <rect x="64" y="264" width="972" height="552" rx="24" fill="#19231c" stroke="#2c3d31" stroke-width="1.5"/>
  ${barBlock1}
  <line x1="92" y1="444" x2="1008" y2="444" stroke="#26362b" stroke-width="1"/>
  ${barBlock2}
  <line x1="92" y1="619" x2="1008" y2="619" stroke="#26362b" stroke-width="1"/>
  ${barBlock3}

  <!-- PRAWA GÓRA: Test w miastach niewidzianych podczas treningu -->
  <rect x="1060" y="264" width="476" height="296" rx="24" fill="#19231c" stroke="#2c3d31" stroke-width="1.5"/>
  <text x="1084" y="294" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">Działa od razu w nieznanym mieście</text>
  <text x="1084" y="316" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5">Test na miastach wyciętych z treningu (zmiana tras nic nie psuje)</text>
  <g transform="translate(0, 26)">
    ${locoSvg}
  </g>

  <!-- PRAWA DÓŁ: Co model bierze pod uwagę -->
  <rect x="1060" y="580" width="476" height="236" rx="24" fill="#19231c" stroke="#2c3d31" stroke-width="1.5"/>
  <text x="1084" y="612" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">Z czego wylicza opóźnienie na żywo?</text>
  ${sigSvg}

  <!-- Stopka: rzetelna metodologia, bez marketingu -->
  <text x="64" y="874" fill="#8fa393" font-family="Inter, DejaVu Sans, sans-serif" font-size="14.5">Trening: 775 tys. próbek z 11 polskich miast (lipiec do listopada 2026) · Test: nieznany grudzień oraz niezależne feedy ZTP Kraków i ZTM Gdańsk · Zapas przesiadek trafia w ${covPct}% kursów</text>
  <text x="1536" y="874" text-anchor="end" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15" font-weight="700">kilometr.app</text>
</svg>
`;

const svgPath = path.join(ART_DIR, 'kilometr-delay-model-twitter.svg');
const pngPath = path.join(ART_DIR, 'kilometr-delay-model-twitter.png');
fs.writeFileSync(svgPath, svg, 'utf8');

// Renderuj 2x supersampled i zmniejsz do 1600x900 Lanczos dla zyletnej typografii!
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
