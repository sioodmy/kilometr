// Generuje grafikę 1600x900 (16:9, Twitter/X) dla modelu Kilometr Duga 0.1.
// Podkład mapy: prawdziwe kafelki wektorowe OpenFreeMap (z=14) Mysłowic
// w palecie MAP_COLORS z src/map/mapStyle.ts + realna geometria linii 160 z GTFS
// oraz autentyczne kolory i ikony LineBadge z aplikacji Kilometr.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { PbfReader } from 'pbf';

const require = createRequire(import.meta.url);
const { VectorTile } = require('@mapbox/vector-tile');

const ART_DIR = path.resolve('scripts/ml/artifacts');
const MVT_DIR = '/tmp/mys_mvt';
const GTFS_SHAPES_PATH = '/tmp/myslowice_gtfs_shapes.json';

// Oficjalna ikona Jakdojade (48x48 PNG base64) osadzona bezpośrednio w SVG.
const JAKDOJADE_ICON_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAMAAABg3Am1AAAC5VBMVEX////9/f79/P3+/f7+/v7cyt/CosfEpMjh0ePy6/OWXZ1tHndjEG5kEW9vIXmfa6b49fn//v/8+/2LTZRlEnBwInqLTJOHR5BuIHhkEG+YYJ9mFHF0Kn7Krc28mMFxJHtpGXTSutWgbadiDW2RVpljDm6vhLT8/P6daKRhC2yqfLD6+Pv8+vyaY6FhDGyrfrH9/v///f21j7xlE3B9N4bm2ejZxNx2LH9nFXLGp8r8/v/k8v6Bzv/47PF2L4JoF3Osf7Gnd614L4KDQIz59vr7/f85rf0Ai/q26P/z0d55MYOBPYr+/v9JtP0AkfwBmfwEl/uw5v/w6vO5lL+ea6a/ncT38/howP0AkPwEmvwFmvwAlfwAjPqm3f+Q0f4Akvwbovy64v7///718PbZxdzbyN7C5v4AmPxDsf3v+P/+///MsM97M4SAPInYw9vy+v8dovwHm/xbvP36/f/dy+BrG3VrHHaSWJpnFnJzJ33q3uthvv0JnPxfvf2kc6thDG21jbqmdaxgCmu74/4Ak/wGm/xMtf2XYJ/ezODLrs5fCWqpeq8wqv0qp/36/P+ziriZYqDv5/Ho2+mNT5XDo8eg1/4CmfwFmfzW7v/z7PRxJXttIXlcCGuMT5X7+PsqqP0AlvyU0v7v5/CicaqFP4qPRYy8hbH28faq3P4AlPxAsP3n8PvH5fuY3v9Gtf/w+P5Dsv0CmPzO6v78/f7U7v8Alv0Aj/oAjvuv3v7R7P4EmfxmwP14x/0Al/w2rf16yP4Lm/ze8f8+r/2Hzf7//v4wqvwAjvxpwf3x+f8pp/yh2P7A6f/T7f/s9/8xqv2IzP3u4uzb4PJsyv9Tuf75/P9St/0Ai/sYpP/g3/CTVphnF3R2JHm8ibX3/f93xf2e3P+oZJ1gD2+kcqqOU5dcCGrHpsn17vSTWZv07/VrG3acaKT9//+BPorTu9a4kr2xhrZgC2yGRY/y7PPAncTIq8z49Pj9+/3JPPHJAAACUUlEQVRIx2NgGAXUAYxMTMwkKGdmQZBEqWdgYGVj5wAziFPPycXNw8vHL8BAlB2CDELCIqJi4hKSUsRZwMTALi0jy8AgJ6+gCOQQo0FJWQnkfBVVNaI0qDNoaGoxaOsw6OrpE6PBwJDByNjElIHBzNzCkggNVgzWNrZ29iYOjk4Wzi6Eg8mAwdXN3cPTS0RTT9rblHBE+DAw+Pr5BwQGBYcohYYxMKJJszAx+qA7KDwiMio6JhbMQ1fPBCdgwJUhDqg+PiExSYiRkQnd/cwMySmpLsjOdGVIi06P8svIZMjC4lxmhuwcEencPITFPgz5BdGFfkUMDMVY1DMylJSWSZVXVFbB7bBiqPar8asFMbAAJoa6+gYGhsamBpg3rBiaW1rj20BBiw0wM7RLdjAwdHZ1QzUAnd0THd3bh0M9UFV/04SJkybXT4FqcGWY6jdt+gwgjR2wMMz01pw1e87ceQw+EAt85i+IX4jVvzA3LVq8ZOmy5VA/WzGsaFm5Cpd7oDoYVq9Zu249JNANGDa0bNyEPYBgYHPSlq3btu8Au9qAYecuv904PQAP+D3xe/cx+GSBvLw/4sBBvC6ChOShlpWHgR71OcJ49NhxQhaAHHLiZPzeUwzMrgynYxacIWQB2FFnz0UsOM/AcOHipctEqAfpuHL12vUbN2/dvnOXwYcIDaBwvHf/wcNHj588JapMAfqDheHZrOcML16+IlIDg89rpjcyb99pvidWA1CdIveHpo+fiCt6QYCFYdLnL1+JLdxBgBlOEK3jGxPR7hkF2AEAjYqVXooh118AAAAASUVORK5CYII=';

// Dokładne ścieżki SVG Google Material Icons / Symbols (viewBox 0 0 24 24).
const ICON_PATH = {
  bus: 'M4 16c0 .88.39 1.67 1 2.22V20c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h8v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1.78c.61-.55 1-1.34 1-2.22V6c0-3.5-3.58-4-8-4s-8 .5-8 4zm3.5 1c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17m9 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5m1.5-6H6V6h12z',
  tram: 'M19 16.94V8.5c0-2.79-2.61-3.4-6.01-3.49l.76-1.51H17V2H7v1.5h4.75l-.76 1.52C7.86 5.11 5 5.73 5 8.5v8.44c0 1.45 1.19 2.66 2.59 2.97L6 21.5v.5h2.23l2-2H14l2 2h2v-.5L16.5 20h-.08c1.69 0 2.58-1.37 2.58-3.06m-7 1.56c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5m5-4.5H7V9h10z',
  rssFeed:
    'M3.588 20.413Q3 19.825 3 19t.588-1.412T5 17t1.413.588T7 19t-.587 1.413T5 21t-1.412-.587M17 21q0-2.925-1.1-5.462t-3-4.438t-4.437-3T3 7V4q3.55 0 6.625 1.325t5.4 3.65t3.65 5.4T20 21zm-6 0q0-1.675-.625-3.113T8.65 15.35t-2.537-1.725T3 13v-3q2.3 0 4.288.863t3.487 2.362t2.363 3.488T14 21z',
  schedule:
    'm15.3 16.7l1.4-1.4l-3.7-3.7V7h-2v5.4zM12 22q-2.075 0-3.9-.788t-3.175-2.137T2.788 15.9T2 12t.788-3.9t2.137-3.175T8.1 2.788T12 2t3.9.788t3.175 2.137T21.213 8.1T22 12t-.788 3.9t-2.137 3.175t-3.175 2.138T12 22',
  signalDisconnected:
    'm17.1 14.275l-1.225-1.225q.55-.65.838-1.425T17 10q0-1-.4-1.9t-1.1-1.6l1.2-1.2q.95.95 1.475 2.15T18.7 10q0 1.2-.425 2.288T17.1 14.275M14.125 11.3L10.7 7.875q.3-.175.625-.275T12 7.5q1.05 0 1.775.725T14.5 10q0 .35-.1.675t-.275.625m5.375 5.35l-1.2-1.2q1-1.125 1.5-2.537T20.3 10q0-1.65-.612-3.187T17.9 4.1l1.2-1.2q1.375 1.45 2.138 3.275T22 10q0 1.85-.638 3.563T19.5 16.65m.275 5.95L13 15.825V21h-2v-7.175L7 9.85V10q0 1 .4 1.9t1.1 1.6l-1.2 1.2q-.95-.95-1.475-2.15T5.3 10q0-.425.05-.825t.175-.825L4.25 7.075q-.275.725-.413 1.45T3.7 10q0 1.65.612 3.188T6.1 15.9l-1.2 1.2q-1.375-1.45-2.137-3.275T2 10q0-1.1.238-2.162t.712-2.063L1.4 4.225L2.8 2.8l18.4 18.4z',
  rain: 'M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z',
  web: 'M8.125 21.213q-1.825-.788-3.187-2.15t-2.15-3.188T2 11.988t.788-3.875t2.15-3.175t3.187-2.15T12.013 2t3.875.788t3.175 2.15t2.15 3.175t.787 3.875t-.787 3.887t-2.15 3.188t-3.175 2.15t-3.875.787t-3.888-.787M12 19.95q.65-.9 1.125-1.875T13.9 16h-3.8q.3 1.1.775 2.075T12 19.95m-2.6-.4q-.45-.825-.787-1.713T8.05 16H5.1q.725 1.25 1.813 2.175T9.4 19.55m5.2 0q1.4-.45 2.488-1.375T18.9 16h-2.95q-.225.95-.562 1.838T14.6 19.55M4.25 14h3.4q-.075-.5-.112-.987T7.5 12t.038-1.012T7.65 10h-3.4q-.125.5-.187.988T4 12t.063 1.013t.187.987m5.4 0h4.7q.075-.5.113-.987T14.5 12t-.038-1.012T14.35 10h-4.7q-.075.5-.112.988T9.5 12t.038 1.013t.112.987m6.7 0h3.4q.125-.5.188-.987T20 12t-.062-1.012T19.75 10h-3.4q.075.5.113.988T16.5 12t-.038 1.013t-.112.987m-.4-6h2.95q-.725-1.25-1.812-2.175T14.6 4.45q.45.825.788 1.713T15.95 8M10.1 8h3.8q-.3-1.1-.775-2.075T12 4.05q-.65.9-1.125 1.875T10.1 8m-5 0h2.95q.225-.95.563-1.838T9.4 4.45Q8 4.9 6.912 5.825T5.1 8',
};

// Paleta ciemnej mapy aplikacji (src/map/mapStyle.ts).
const MAP_COLORS = {
  land: '#101513',
  residential: '#151c19',
  park: '#14221c',
  water: '#123039',
  waterLine: '#17414e',
  building: '#1d2622',
  buildingEdge: '#25312c',
  casing: '#080c0b',
  motorway: '#52615e',
  major: '#3d4b48',
  minor: '#2a3532',
  rail: '#303b39',
};

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function r1(v) {
  return Math.round(v * 10) / 10;
}

function measureTextPx(str, fontSize) {
  let units = 0;
  for (const ch of str) {
    if ('ilI.,·:„” '.includes(ch)) units += 0.36;
    else if ('mMwW'.includes(ch)) units += 0.86;
    else if ('+°'.includes(ch)) units += 0.52;
    else units += 0.59;
  }
  return Math.ceil(units * fontSize);
}

/**
 * Renderuje autentyczny LineBadge z aplikacji (kolor bg z resolveLineBadgeIdentity,
 * czarny tekst + ikona directions-bus lub tram). Zwraca { svg, width, height }.
 */
function renderLineBadge({ x, y, line, mode, bg, fg = '#000000', size = 'medium', opacity = 1 }) {
  const isLarge = size === 'large';
  const isSmall = size === 'small';
  const isXs = size === 'xs';
  const isXxs = size === 'xxs';
  const h = isLarge ? 44 : isXxs ? 20 : isXs ? 26 : isSmall ? 28 : 36;
  const rx = isLarge ? 12 : isXxs ? 5.5 : isXs ? 7 : isSmall ? 8 : 10;
  const iconPx = isLarge ? 22 : isXxs ? 11 : isXs ? 13.5 : isSmall ? 14.5 : 18;
  const fontSize = isLarge ? 22 : isXxs ? 11 : isXs ? 13.5 : isSmall ? 14 : 17.5;
  const padX = isLarge ? 13 : isXxs ? 5.5 : isXs ? 7 : isSmall ? 7.5 : 10;
  const gap = isLarge ? 7 : isXxs ? 3 : isXs ? 4 : isSmall ? 4.5 : 5.5;
  const charW = fontSize * 0.62;
  const textW = Math.max(charW, line.length * charW);
  const w = Math.round(padX * 2 + iconPx + gap + textW);
  const iconScale = iconPx / 24;
  const iconY = y + (h - iconPx) / 2;
  const textX = x + padX + iconPx + gap;
  const textY = y + h * 0.5 + fontSize * 0.36;

  const svg = `
    <g${opacity < 1 ? ` opacity="${opacity}"` : ''}>
      <rect x="${r1(x)}" y="${r1(y)}" width="${w}" height="${h}" rx="${rx}" fill="${bg}"/>
      <g transform="translate(${r1(x + padX)}, ${r1(iconY)}) scale(${iconScale.toFixed(4)})">
        <path d="${ICON_PATH[mode]}" fill="${fg}"/>
      </g>
      <text x="${r1(textX)}" y="${r1(textY)}" fill="${fg}" font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="-0.2">${esc(line)}</text>
    </g>
  `;
  return { svg, width: w, height: h };
}

/**
 * Renderuje kompaktową etykietę Jakdojade z oficjalną ikonką po lewej (w białym zaokrąglonym kaflu).
 */
function renderJakdojadeLabel({ x, y, iconSize = 16, fontSize = 12.5, clipId }) {
  const iconY = y - iconSize + 3;
  const rx = Math.round(iconSize * 0.25);
  return `
    <g>
      <clipPath id="${clipId}">
        <rect x="${x}" y="${r1(iconY)}" width="${iconSize}" height="${iconSize}" rx="${rx}"/>
      </clipPath>
      <rect x="${x}" y="${r1(iconY)}" width="${iconSize}" height="${iconSize}" rx="${rx}" fill="#ffffff"/>
      <image href="${JAKDOJADE_ICON_DATA_URI}" x="${r1(x - 1)}" y="${r1(iconY - 1)}" width="${iconSize + 2}" height="${iconSize + 2}" clip-path="url(#${clipId})"/>
      <text x="${x + iconSize + 7}" y="${y}" fill="#eef4ee" font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="0.2">Jakdojade</text>
    </g>
  `;
}

/**
 * Renderuje kompaktową etykietę Duga 0.1 z oficjalną ikonką Kilometra po lewej.
 */
function renderDugaLabel({ x, y, iconSize = 16, fontSize = 12.5 }) {
  const iconY = y - iconSize + 3;
  const rx = Math.round(iconSize * 0.25);
  const scale = (iconSize / 54) * 0.043;
  const cx = x + iconSize / 2;
  const cy = iconY + iconSize / 2;
  return `
    <g>
      <rect x="${x}" y="${r1(iconY)}" width="${iconSize}" height="${iconSize}" rx="${rx}" fill="#00a884"/>
      <g transform="translate(${r1(cx)}, ${r1(cy)}) scale(${scale.toFixed(5)}) translate(-512, -512)">
        <g fill="none" stroke="#04362c" stroke-width="88" stroke-linecap="round" stroke-linejoin="round">
          <line x1="352" y1="180" x2="352" y2="794"/>
          <path d="M 352 512 C 390 380, 480 300, 600 220"/>
          <path d="M 352 512 C 400 664, 510 754, 672 754"/>
        </g>
        <g transform="translate(605, 215) rotate(-35)">
          <path d="M -18 -68 L 96 0 L -18 68 L 8 0 Z" fill="#04362c" stroke="#04362c" stroke-width="44" stroke-linejoin="round" stroke-linecap="round"/>
        </g>
        <circle cx="352" cy="512" r="106" fill="#04362c"/>
        <circle cx="352" cy="512" r="50" fill="#00a884"/>
        <circle cx="672" cy="754" r="36" fill="#04362c"/>
      </g>
      <text x="${x + iconSize + 7}" y="${y}" fill="#7fdbb1" font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="0.2">Duga 0.1</text>
    </g>
  `;
}

// Parametry rzutu Web Mercator dla mapy Mysłowic (górna część lewej karty).
const MAP_X = 64;
const MAP_Y = 176;
const MAP_W = 856;
const MAP_H = 316;
const MAP_Z = 14.15;
const CENTER_LAT = 50.2426;
const CENTER_LON = 19.1422;

function latLonToWorld(lat, lon) {
  const s = 256 * Math.pow(2, MAP_Z);
  const x = ((lon + 180) / 360) * s;
  const rad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * s;
  return [x, y];
}

const [CENTER_WX, CENTER_WY] = latLonToWorld(CENTER_LAT, CENTER_LON);
const TILE14_SCALE = 256 * Math.pow(2, MAP_Z - 14);

function latLonToScreen(lat, lon) {
  const [wx, wy] = latLonToWorld(lat, lon);
  return [MAP_X + MAP_W / 2 + (wx - CENTER_WX), MAP_Y + MAP_H / 2 + (wy - CENTER_WY)];
}

function tile14ToScreen(tx, ty, gx, gy, extent) {
  const wx = (tx + gx / extent) * TILE14_SCALE;
  const wy = (ty + gy / extent) * TILE14_SCALE;
  return [MAP_X + MAP_W / 2 + (wx - CENTER_WX), MAP_Y + MAP_H / 2 + (wy - CENTER_WY)];
}

// Dokładna pozycja GPS docelowego kursu bez GPS: GZM 160, 22.12.2026 15:03 (Mysłowice).
const target160 = {
  line: '160',
  mode: 'bus',
  bg: '#ABCAE5',
  lat: 50.24323,
  lon: 19.14410,
};
const [t160X, t160Y] = latLonToScreen(target160.lat, target160.lon);

function buildMyslowiceMapSvg() {
  const PAD = 30;
  const inView = (x, y) =>
    x >= MAP_X - PAD && x <= MAP_X + MAP_W + PAD && y >= MAP_Y - PAD && y <= MAP_Y + MAP_H + PAD;

  const layers = {
    landuse: [],
    park: [],
    water: [],
    waterway: [],
    building: [],
    rail: [],
    minor: [],
    major: [],
    motorway: [],
  };

  for (const tx of [9061, 9062, 9063, 9064, 9065]) {
    for (const ty of [5538, 5539, 5540]) {
      const pbfPath = path.join(MVT_DIR, `14_${tx}_${ty}.pbf`);
      if (!fs.existsSync(pbfPath)) continue;
      const tile = new VectorTile(new PbfReader(fs.readFileSync(pbfPath)));

      const collectPolys = (layerName, outArr, pred) => {
        const layer = tile.layers[layerName];
        if (!layer) return;
        for (let i = 0; i < layer.length; i++) {
          const f = layer.feature(i);
          if (f.type !== 3 || (pred && !pred(f.properties))) continue;
          const rings = f.loadGeometry();
          let anyIn = false;
          const dParts = [];
          for (const ring of rings) {
            if (ring.length < 3) continue;
            let seg = '';
            for (let j = 0; j < ring.length; j++) {
              const [sx, sy] = tile14ToScreen(tx, ty, ring[j].x, ring[j].y, f.extent);
              if (inView(sx, sy)) anyIn = true;
              seg += `${j === 0 ? 'M' : 'L'}${r1(sx)} ${r1(sy)}`;
            }
            seg += 'Z';
            dParts.push(seg);
          }
          if (anyIn && dParts.length) outArr.push(dParts.join(''));
        }
      };

      const collectLines = (layerName, outArr, pred) => {
        const layer = tile.layers[layerName];
        if (!layer) return;
        for (let i = 0; i < layer.length; i++) {
          const f = layer.feature(i);
          if (f.type !== 2 || (pred && !pred(f.properties))) continue;
          for (const line of f.loadGeometry()) {
            if (line.length < 2) continue;
            let anyIn = false;
            let seg = '';
            for (let j = 0; j < line.length; j++) {
              const [sx, sy] = tile14ToScreen(tx, ty, line[j].x, line[j].y, f.extent);
              if (inView(sx, sy)) anyIn = true;
              seg += `${j === 0 ? 'M' : 'L'}${r1(sx)} ${r1(sy)}`;
            }
            if (anyIn) outArr.push(seg);
          }
        }
      };

      collectPolys('landuse', layers.landuse, (p) =>
        ['residential', 'commercial', 'industrial', 'retail'].includes(p.class),
      );
      collectPolys('landcover', layers.park, (p) => ['wood', 'grass', 'wetland'].includes(p.class));
      collectPolys('park', layers.park, () => true);
      collectPolys('water', layers.water, () => true);
      collectLines('waterway', layers.waterway, () => true);
      collectPolys('building', layers.building, () => true);

      collectLines('transportation', layers.rail, (p) => p.class === 'rail' || p.class === 'transit');
      collectLines('transportation', layers.minor, (p) => ['minor', 'service', 'track'].includes(p.class));
      collectLines('transportation', layers.major, (p) =>
        ['primary', 'secondary', 'tertiary', 'trunk'].includes(p.class),
      );
      collectLines('transportation', layers.motorway, (p) => p.class === 'motorway');
    }
  }

  // Realna geometria linii 160 z GTFS GZM: gruba trasa z radialnym gradientem zielonym w centrum.
  let route160Path = '';
  if (fs.existsSync(GTFS_SHAPES_PATH)) {
    const shapes = JSON.parse(fs.readFileSync(GTFS_SHAPES_PATH, 'utf8'));
    const pts = shapes.route160 || [];
    route160Path = pts
      .map(([lat, lon], idx) => {
        const [sx, sy] = latLonToScreen(lat, lon);
        return `${idx === 0 ? 'M' : 'L'}${r1(sx)} ${r1(sy)}`;
      })
      .join('');
  }

  return `
    <rect x="${MAP_X}" y="${MAP_Y}" width="${MAP_W}" height="${MAP_H}" fill="${MAP_COLORS.land}"/>
    <path d="${layers.landuse.join('')}" fill="${MAP_COLORS.residential}" fill-opacity="0.8"/>
    <path d="${layers.park.join('')}" fill="${MAP_COLORS.park}"/>
    <path d="${layers.water.join('')}" fill="${MAP_COLORS.water}"/>
    <path d="${layers.waterway.join('')}" fill="none" stroke="${MAP_COLORS.waterLine}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${layers.building.join('')}" fill="${MAP_COLORS.building}" stroke="${MAP_COLORS.buildingEdge}" stroke-width="0.6"/>
    <path d="${layers.rail.join('')}" fill="none" stroke="${MAP_COLORS.rail}" stroke-width="1.3" stroke-dasharray="4 3"/>
    <path d="${layers.minor.join('')}" fill="none" stroke="${MAP_COLORS.minor}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${layers.major.join('')}" fill="none" stroke="${MAP_COLORS.casing}" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${layers.major.join('')}" fill="none" stroke="${MAP_COLORS.major}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${layers.motorway.join('')}" fill="none" stroke="${MAP_COLORS.casing}" stroke-width="7.2" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="${layers.motorway.join('')}" fill="none" stroke="${MAP_COLORS.motorway}" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/>
    ${
      route160Path
        ? `
      <!-- Gruba, wyraźna trasa linii 160 z zielonym gradientem tylko na środku (bez rozmytego glow) -->
      <path d="${route160Path}" fill="none" stroke="#080c0b" stroke-width="10.5" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="${route160Path}" fill="none" stroke="url(#route160Grad)" stroke-width="6.0" stroke-linecap="round" stroke-linejoin="round"/>
    `
        : ''
    }
  `;
}

// 4 prawdziwe sąsiednie autobusy z GPS: mniejsze od centralnego Duga 0.1 dla wyraźnej hierarchii wizualnej.
const realNeighbors = [
  { line: '150', mode: 'bus', bg: '#DAB9FF', delay: '+29 min', lat: 50.24687, lon: 19.13251, dx: -162, dy: -14 },
  { line: '149', mode: 'bus', bg: '#CECC50', delay: '+10 min', lat: 50.24293, lon: 19.13421, dx: -166, dy: -15 },
  { line: 'M13', mode: 'bus', bg: '#FFB1C5', delay: '+12 min', lat: 50.23761, lon: 19.13175, dx: -170, dy: -15 },
  { line: '35',  mode: 'bus', bg: '#FFB95A', delay: '+8 min',  lat: 50.24775, lon: 19.15331, dx: 18,   dy: -13 },
];

let signalLinesSvg = '';
let neighborPinsSvg = '';
for (const n of realNeighbors) {
  const [px, py] = latLonToScreen(n.lat, n.lon);
  signalLinesSvg += `<line x1="${r1(px)}" y1="${r1(py)}" x2="${r1(t160X)}" y2="${r1(t160Y)}" stroke="#7fdbb1" stroke-width="1.3" stroke-dasharray="4 5" opacity="0.40"/>`;

  const bx = px + n.dx;
  const by = py + n.dy;
  const badge = renderLineBadge({ x: bx + 5, y: by + 4.5, line: n.line, mode: n.mode, bg: n.bg, size: 'xxs' });
  const delayW = measureTextPx(n.delay, 11.5);
  const iconSize = 12;
  const tagW = badge.width + 10 + delayW + 6 + iconSize + 9;
  const tagH = badge.height + 9;

  const anchorX = n.dx < 0 ? bx + tagW : bx;
  const anchorY = by + tagH / 2;
  const rssX = bx + badge.width + 10 + delayW + 6;
  const rssY = by + (tagH - iconSize) / 2;

  neighborPinsSvg += `
    <g>
      <line x1="${r1(px)}" y1="${r1(py)}" x2="${r1(anchorX)}" y2="${r1(anchorY)}" stroke="#7fdbb1" stroke-width="1.1" opacity="0.52"/>
      <circle cx="${r1(px)}" cy="${r1(py)}" r="5.2" fill="#0b110d" opacity="0.85"/>
      <circle cx="${r1(px)}" cy="${r1(py)}" r="3.4" fill="#eef4ee" stroke="#00a884" stroke-width="1.4"/>
      <rect x="${r1(bx)}" y="${r1(by)}" width="${tagW}" height="${tagH}" rx="9" fill="#0d1511" fill-opacity="0.92" stroke="#25382c" stroke-width="1.1"/>
      ${badge.svg}
      <text x="${r1(bx + badge.width + 10)}" y="${r1(by + tagH / 2 + 4)}" fill="#d8e4db" font-family="Inter, DejaVu Sans, sans-serif" font-size="11.5" font-weight="700">${esc(n.delay)}</text>
      <g transform="translate(${r1(rssX)}, ${r1(rssY)}) scale(${(iconSize / 24).toFixed(4)})">
        <path d="${ICON_PATH.rssFeed}" fill="#7fdbb1" opacity="0.9"/>
      </g>
    </g>
  `;
}

// 3 kompaktowe węzły kontekstowe po prawej stronie mapy: czas + pogoda + komunikaty (jasne web nad ciemniejszym GZM).
const timeNode = {
  accent: '#b9c6e8',
  stroke: '#39425c',
  text: '15:03, dzień roboczy',
  rightX: 892,
  y: 294,
};
const weatherNode = {
  accent: '#8cc8e8',
  stroke: '#325466',
  text: '5°C · deszcz',
  rightX: 892,
  y: 342,
};
const keywordNode = {
  accent: '#e8be78',
  stroke: '#54452a',
  text: '„objazd” · „prace”',
  rightX: 892,
  y: 390,
};

let contextNodesSvg = '';
{
  const tagH = 33;
  const textW = measureTextPx(timeNode.text, 12.2);
  const tagW = 10 + 15 + 8 + textW + 12;
  const bx = timeNode.rightX - tagW;
  const by = timeNode.y;
  const anchorX = bx;
  const anchorY = by + tagH / 2;
  signalLinesSvg += `<line x1="${r1(t160X)}" y1="${r1(t160Y)}" x2="${r1(anchorX)}" y2="${r1(anchorY)}" stroke="${timeNode.accent}" stroke-width="1.4" stroke-dasharray="5 5" opacity="0.68"/>`;
  contextNodesSvg += `
    <g>
      <rect x="${r1(bx)}" y="${r1(by)}" width="${tagW}" height="${tagH}" rx="9.5" fill="#0d1511" fill-opacity="0.93" stroke="${timeNode.stroke}" stroke-width="1.2"/>
      <circle cx="${r1(anchorX)}" cy="${r1(anchorY)}" r="3.4" fill="#0d1511" stroke="${timeNode.accent}" stroke-width="1.5"/>
      <g transform="translate(${r1(bx + 10)}, ${r1(by + 9)}) scale(0.625)">
        <path d="${ICON_PATH.schedule}" fill="${timeNode.accent}"/>
      </g>
      <text x="${r1(bx + 32)}" y="${r1(by + tagH / 2 + 4.3)}" fill="#dde7df" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.2" font-weight="700">${esc(timeNode.text)}</text>
    </g>
  `;
}

{
  const tagH = 33;
  const textW = measureTextPx(weatherNode.text, 12.2);
  const tagW = 10 + 16 + 8 + textW + 12;
  const bx = weatherNode.rightX - tagW;
  const by = weatherNode.y;
  const anchorX = bx;
  const anchorY = by + tagH / 2;
  signalLinesSvg += `<line x1="${r1(t160X)}" y1="${r1(t160Y)}" x2="${r1(anchorX)}" y2="${r1(anchorY)}" stroke="${weatherNode.accent}" stroke-width="1.4" stroke-dasharray="5 5" opacity="0.68"/>`;
  contextNodesSvg += `
    <g>
      <rect x="${r1(bx)}" y="${r1(by)}" width="${tagW}" height="${tagH}" rx="9.5" fill="#0d1511" fill-opacity="0.93" stroke="${weatherNode.stroke}" stroke-width="1.2"/>
      <circle cx="${r1(anchorX)}" cy="${r1(anchorY)}" r="3.4" fill="#0d1511" stroke="${weatherNode.accent}" stroke-width="1.5"/>
      <g transform="translate(${r1(bx + 10)}, ${r1(by + 6)}) scale(0.66)">
        <path d="${ICON_PATH.rain}" fill="${weatherNode.accent}"/>
        <line x1="7" y1="22" x2="5.5" y2="25.5" stroke="${weatherNode.accent}" stroke-width="2.1" stroke-linecap="round"/>
        <line x1="12.5" y1="22" x2="11" y2="25.5" stroke="${weatherNode.accent}" stroke-width="2.1" stroke-linecap="round"/>
        <line x1="18" y1="22" x2="16.5" y2="25.5" stroke="${weatherNode.accent}" stroke-width="2.1" stroke-linecap="round"/>
      </g>
      <text x="${r1(bx + 32)}" y="${r1(by + tagH / 2 + 4.3)}" fill="#dde7df" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.2" font-weight="700">${esc(weatherNode.text)}</text>
    </g>
  `;
}

{
  // Węzeł słów kluczowych: ciemniejszy favicon GZM POD spodem, a jasna wyraźna ikona web NA WIERZCHU.
  const tagH = 33;
  const textW = measureTextPx(keywordNode.text, 12.2);
  const iconsBlockW = 36;
  const tagW = 9 + iconsBlockW + 8 + textW + 12;
  const bx = keywordNode.rightX - tagW;
  const by = keywordNode.y;
  const anchorX = bx;
  const anchorY = by + tagH / 2;
  const cy = by + tagH / 2;
  const cWebX = bx + 18.5;
  const cGzmX = bx + 32;

  signalLinesSvg += `<line x1="${r1(t160X)}" y1="${r1(t160Y)}" x2="${r1(anchorX)}" y2="${r1(anchorY)}" stroke="${keywordNode.accent}" stroke-width="1.4" stroke-dasharray="5 5" opacity="0.68"/>`;
  contextNodesSvg += `
    <g>
      <rect x="${r1(bx)}" y="${r1(by)}" width="${tagW}" height="${tagH}" rx="9.5" fill="#0d1511" fill-opacity="0.93" stroke="${keywordNode.stroke}" stroke-width="1.2"/>
      <circle cx="${r1(anchorX)}" cy="${r1(anchorY)}" r="3.4" fill="#0d1511" stroke="${keywordNode.accent}" stroke-width="1.5"/>
      <!-- Kółko pod spodem: przyciemniony favicon Metropolii GZM -->
      <circle cx="${r1(cGzmX)}" cy="${r1(cy)}" r="9.5" fill="#b4bcbf" stroke="#0d1511" stroke-width="1.7"/>
      <g transform="translate(${r1(cGzmX - 5.6)}, ${r1(cy - 5.6)}) scale(0.467)">
        <path d="M12 10.6 L7.8 6.4 L10.0 4.2 L12 6.2 L14.0 4.2 L16.2 6.4 Z" fill="#940050"/>
        <path d="M3 20.5 V6.2 L12 14.5 L21 6.2 V20.5 H16.8 V13.8 L12 18.2 L7.2 13.8 V20.5 Z" fill="#940050"/>
      </g>
      <!-- Kółko na wierzchu: jasna, wyraźna ikona web -->
      <circle cx="${r1(cWebX)}" cy="${r1(cy)}" r="9.8" fill="#ebf4f8" stroke="#0d1511" stroke-width="1.8"/>
      <g transform="translate(${r1(cWebX - 6.9)}, ${r1(cy - 6.9)}) scale(0.575)">
        <path d="${ICON_PATH.web}" fill="#143242"/>
      </g>
      <text x="${r1(bx + 9 + iconsBlockW + 7)}" y="${r1(by + tagH / 2 + 4.3)}" fill="#dde7df" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.2" font-weight="700">${esc(keywordNode.text)}</text>
    </g>
  `;
}

// Kompaktowy, wyszarzały "ghost" autobusu 160 bez GPS na trasie przejazdu
// z grubszym zielonym przerywanym obrysem i czystą strzałką łukową do predykcji Duga 0.1.
const ghostDotX = 413.0;
const ghostDotY = 398.1;
const ghostBadgeProbe = renderLineBadge({ x: 0, y: 0, line: '160', mode: 'bus', bg: '#798285', fg: '#151b1a', size: 'xxs' });
const ghostSigSize = 11.5;
const ghostW = 5 + ghostBadgeProbe.width + 6 + ghostSigSize + 7;
const ghostH = ghostBadgeProbe.height + 8;
const ghostX = Math.round(ghostDotX - ghostW - 14);
const ghostY = Math.round(ghostDotY - ghostH / 2);
const ghostBadge = renderLineBadge({
  x: ghostX + 5,
  y: ghostY + 4,
  line: '160',
  mode: 'bus',
  bg: '#7d8689',
  fg: '#141a19',
  size: 'xxs',
});

// Pole kropek (dot-matrix / halftone probability field) zamiast rozmytego glow i strzałki:
// rozlewa się organicznie od ghosta 160 wzdłuż korytarza i koncentruje w punkcie predykcji Duga 0.1.
function buildDottedFieldSvg() {
  const ghostCx = ghostX + ghostW * 0.56;
  const ghostCy = ghostY + ghostH * 0.5;
  // Krzywa przejścia od chipa ghosta 160 przez punkt na trasie wprost do punktu Duga 0.1.
  const ctrlX = 434;
  const ctrlY = 342;
  const samples = [];
  const N = 32;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const mt = 1 - t;
    const sx = mt * mt * ghostCx + 2 * mt * t * ctrlX + t * t * t160X;
    const sy = mt * mt * ghostCy + 2 * mt * t * ctrlY + t * t * t160Y;
    samples.push([sx, sy, t]);
  }

  const step = 7.5;
  const minX = Math.max(MAP_X + 6, Math.floor((ghostX - 42) / step) * step);
  const maxX = Math.min(MAP_X + MAP_W - 6, Math.ceil((t160X + 115) / step) * step);
  const minY = Math.max(MAP_Y + 6, Math.floor((t160Y - 102) / step) * step);
  const maxY = Math.min(MAP_Y + MAP_H - 6, Math.ceil((ghostY + ghostH + 46) / step) * step);

  const dots = [];
  for (let gy = minY; gy <= maxY; gy += step) {
    for (let gx = minX; gx <= maxX; gx += step) {
      // 1. Główne ognisko predykcji w punkcie Duga 0.1 (rozszerzone lekko wzdłuż korytarza).
      const dxM = gx - t160X;
      const dyM = gy - t160Y;
      const dMainSq = dxM * dxM * 0.82 + dyM * dyM * 1.08;
      const fMain = Math.exp(-dMainSq / (2 * 48 * 48));

      // 2. Rozlewający się strumień łączący ghosta 160 z punktem Duga 0.1.
      let bestBridge = 0;
      let bestT = 0;
      for (let i = 0; i < samples.length; i++) {
        const [sx, sy, t] = samples[i];
        const dSq = (gx - sx) * (gx - sx) + (gy - sy) * (gy - sy);
        const sigma = 18 + t * 23;
        const amp = 0.56 + 0.44 * Math.pow(t, 0.7);
        const v = amp * Math.exp(-dSq / (2 * sigma * sigma));
        if (v > bestBridge) {
          bestBridge = v;
          bestT = t;
        }
      }

      // 3. Miękka obwódka kropek wypływająca spod ghosta 160.
      const dxG = gx - ghostCx;
      const dyG = gy - ghostCy;
      const fGhost = 0.64 * Math.exp(-(dxG * dxG + dyG * dyG) / (2 * 27 * 27));

      // Gładka fuzja metaball (bez szwów).
      let val = 1 - (1 - fMain) * (1 - bestBridge * 0.88) * (1 - fGhost * 0.68);

      // Subtelna, deterministyczna modulacja brzegu dla organicznego efektu rozlania.
      const organic = 0.90 + 0.10 * Math.sin(gx * 0.095 + gy * 0.07) * Math.cos(gx * 0.05 - gy * 0.11);
      val *= organic;

      if (val < 0.12) continue;

      // Subtelny oddech wokół samych punktów Dugi i rzeczywistej pozycji, żeby punkty były ostre.
      const dReal = Math.hypot(gx - realDotX, gy - realDotY);
      const dPin = Math.hypot(gx - t160X, gy - t160Y);
      if (dReal < 9.5 || dPin < 10) continue;

      const norm = Math.min(1, (val - 0.12) / 0.88);
      const radius = 0.65 + Math.pow(norm, 1.05) * 1.85;
      const opacity = 0.22 + Math.pow(norm, 0.85) * 0.74;
      const color =
        norm > 0.70
          ? '#a6f7d2'
          : norm > 0.40
            ? '#64d9a6'
            : bestT > 0.30
              ? '#34bf8e'
              : '#3ea887';

      dots.push(
        `<circle cx="${r1(gx)}" cy="${r1(gy)}" r="${radius.toFixed(2)}" fill="${color}" opacity="${opacity.toFixed(2)}"/>`,
      );
    }
  }
  return dots.join('');
}

const ghostSvg = `
  <g>
    <!-- Punkt ghosta na trasie -->
    <g opacity="0.72">
      <line x1="${r1(ghostDotX)}" y1="${r1(ghostDotY)}" x2="${r1(ghostX + ghostW)}" y2="${r1(ghostY + ghostH / 2)}" stroke="#6e7875" stroke-width="1.1" stroke-dasharray="3 3"/>
      <circle cx="${r1(ghostDotX)}" cy="${r1(ghostDotY)}" r="4.5" fill="#0b110d"/>
      <circle cx="${r1(ghostDotX)}" cy="${r1(ghostDotY)}" r="3.0" fill="#828c89"/>
    </g>

    <!-- Mały chip ghosta: wyszarzałe wnętrze + wyraźny zielony przerywany obrys z długimi przerwami -->
    <rect x="${ghostX}" y="${ghostY}" width="${ghostW}" height="${ghostH}" rx="8.5" fill="#121716" fill-opacity="0.92"/>
    <g opacity="0.72">
      ${ghostBadge.svg}
      <g transform="translate(${r1(ghostX + 5 + ghostBadge.width + 6)}, ${r1(ghostY + (ghostH - ghostSigSize) / 2)}) scale(${(ghostSigSize / 24).toFixed(4)})">
        <path d="${ICON_PATH.signalDisconnected}" fill="#97a19e"/>
      </g>
    </g>
    <rect x="${ghostX}" y="${ghostY}" width="${ghostW}" height="${ghostH}" rx="8.5" fill="none" stroke="#7fdbb1" stroke-width="2.1" stroke-dasharray="10 8" stroke-linecap="round"/>
  </g>
`;

// Centralny, bardzo wyszczególniony chip "Duga 0.1" jako wizualne rozwiązanie problemu.
const dugaChipIcon = 24;
const dugaChipText = 'Duga 0.1';
const dugaChipTextW = measureTextPx(dugaChipText, 19);
const dugaChipW = 12 + dugaChipIcon + 10 + dugaChipTextW + 16;
const dugaChipH = 44;
const dugaChipX = Math.round(t160X - dugaChipW / 2);
const dugaChipY = Math.round(t160Y - dugaChipH - 22);
const dugaChipScale = (dugaChipIcon / 54) * 0.043;
const dugaChipIconCx = dugaChipX + 12 + dugaChipIcon / 2;
const dugaChipIconCy = dugaChipY + dugaChipH / 2;

// Symboliczna złota kropeczka rzeczywistej pozycji tuż obok punktu Dugi (1 s różnicy)
// z wyraźną, elegancką złotą etykietą poniżej.
const realDotX = t160X + 11;
const realDotY = t160Y + 4;
const realTagText = 'Rzeczywista pozycja';
const realTagW = measureTextPx(realTagText, 11.8) + 18;
const realTagH = 24;
const realTagX = Math.round(realDotX - realTagW / 2);
const realTagY = Math.round(realDotY + 19);

const dottedFieldSvg = buildDottedFieldSvg();

/**
 * Renderuje czytelny, stonowany koralowo-czerwony pill opóźnienia (Material 3 dark errorContainer).
 */
function renderDelayPill({ x, y, text, large = false }) {
  const fontSize = large ? 15 : 13;
  const h = large ? 28 : 23;
  const rx = large ? 8 : 7;
  const padX = large ? 10 : 8;
  const w = measureTextPx(text, fontSize) + padX * 2;
  const textY = y + h * 0.5 + fontSize * 0.35;
  return `
    <g>
      <rect x="${r1(x)}" y="${r1(y)}" width="${w}" height="${h}" rx="${rx}" fill="#3c1f22" stroke="#74393f" stroke-width="1.2"/>
      <text x="${r1(x + w / 2)}" y="${r1(textY)}" text-anchor="middle" fill="#ffb4ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="800">${esc(text)}</text>
    </g>
  `;
}

// 2 zwarte wiersze porównawcze pod mapą (prawdziwe kursy z grudnia + realne kolory LineBadge).
const SEP_X = 508;
const compactRows = [
  {
    y: 608,
    line: '111',
    mode: 'bus',
    bg: '#96CCFF',
    city: 'Gdańsk',
    ctx: '17 gru · deszcz',
    sched: '16:05',
    dugaTime: '16:20',
    dugaDelta: '+15 min 06 s',
    realTime: '16:20',
    delayBadge: '+15 min',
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
    delayBadge: '+5 min',
    err: '3 s',
  },
];

let rowsSvg = '';
for (let idx = 0; idx < compactRows.length; idx++) {
  const r = compactRows[idx];
  const b = renderLineBadge({ x: 88, y: r.y + 30, line: r.line, mode: r.mode, bg: r.bg, size: 'medium' });
  rowsSvg += `
    <rect x="64" y="${r.y}" width="856" height="96" rx="20" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
    ${b.svg}
    <text x="${88 + b.width + 14}" y="${r.y + 44}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="20" font-weight="700">${esc(r.city)}</text>
    <text x="${88 + b.width + 14}" y="${r.y + 66}" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="14">${esc(r.ctx)}</text>

    <!-- Rzeczywisty odjazd po lewej: godzina + koralowy pill opóźnienia + przekreślony planowy odjazd -->
    <text x="332" y="${r.y + 29}" fill="#b7c6b9" font-family="Inter, DejaVu Sans, sans-serif" font-size="11.5" font-weight="600" letter-spacing="0.4">RZECZYWISTY ODJAZD</text>
    <text x="332" y="${r.y + 60}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="25" font-weight="800">${esc(r.realTime)}</text>
    ${renderDelayPill({ x: 412, y: r.y + 39, text: r.delayBadge, large: false })}
    <text x="332" y="${r.y + 81}" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">
      <tspan fill="#7e9183">planowo</tspan><tspan dx="6" fill="#8fa394" text-decoration="line-through">${esc(r.sched)}</tspan>
    </text>

    <!-- Pionowy separator oddzielający benchmarki po prawej -->
    <line x1="${SEP_X}" y1="${r.y + 16}" x2="${SEP_X}" y2="${r.y + 80}" stroke="#2b3f32" stroke-width="1.4"/>

    <!-- Benchmarki po prawej: Jakdojade -> Duga 0.1 + błąd szacowania -->
    ${renderJakdojadeLabel({ x: 534, y: r.y + 31, iconSize: 15, fontSize: 12.5, clipId: `jdRow${idx}` })}
    <text x="534" y="${r.y + 63}" fill="#f2f6f3" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="25" font-weight="700">${esc(r.sched)}</text>

    <path d="M 632 ${r.y + 55} H 654 M 648 ${r.y + 49} L 655 ${r.y + 55} L 648 ${r.y + 61}" stroke="#597563" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>

    ${renderDugaLabel({ x: 676, y: r.y + 31, iconSize: 15, fontSize: 12.5 })}
    <text x="676" y="${r.y + 62}" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="25" font-weight="800">${esc(r.dugaTime)}</text>
    <text x="676" y="${r.y + 81}" fill="#98c9b0" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">${esc(r.dugaDelta)}</text>

    <text x="892" y="${r.y + 48}" text-anchor="end" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="22" font-weight="800">${esc(r.err)}</text>
    <text x="892" y="${r.y + 68}" text-anchor="end" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="12.5">błędu</text>
  `;
}

const mapVectorSvg = buildMyslowiceMapSvg();

const subtitleText = 'Wyznaczanie opóźnień pojazdów bez pozycji live';
const subtitleFontSize = 24;
const subtitleIconSize = 23;
const subtitleGap = 11;
// Zmierzone na wyrenderowanym PNG (589 px dla pary ikona + tekst), żeby środek był równo w x=800.
const subtitleStartX = 504;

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
    <linearGradient id="mapTopFade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0b110d" stop-opacity="0.86"/>
      <stop offset="65%" stop-color="#0b110d" stop-opacity="0.42"/>
      <stop offset="100%" stop-color="#0b110d" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="mapBottomFade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#152019" stop-opacity="0"/>
      <stop offset="100%" stop-color="#152019" stop-opacity="0.78"/>
    </linearGradient>

    <!-- Gradient trasy 160: zielony wyłącznie w samym środku wokół autobusu, dalej stonowany grafit -->
    <radialGradient id="route160Grad" gradientUnits="userSpaceOnUse" cx="${r1(t160X)}" cy="${r1(t160Y)}" r="155">
      <stop offset="0%" stop-color="#a2f5ce"/>
      <stop offset="28%" stop-color="#45cf9b"/>
      <stop offset="62%" stop-color="#3b544c"/>
      <stop offset="100%" stop-color="#3a4643"/>
    </radialGradient>

    <clipPath id="mapCardClip">
      <path d="M 88 176 H 896 Q 920 176 920 200 V 492 H 64 V 200 Q 64 176 88 176 Z"/>
    </clipPath>
  </defs>

  <!-- Tło -->
  <rect width="1600" height="900" fill="url(#bgGrad)"/>
  <rect width="1600" height="900" fill="url(#topGlow)"/>

  <!-- Wyśrodkowany nagłówek: oficjalne logo + "Kilometr Duga 0.1" -->
  <g transform="translate(555, 40)">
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
  <!-- Subheading offline: ikonka signal_disconnected + opis -->
  <g>
    <g transform="translate(${subtitleStartX}, 119) scale(${(subtitleIconSize / 24).toFixed(4)})">
      <path d="${ICON_PATH.signalDisconnected}" fill="#909b97"/>
    </g>
    <text x="${subtitleStartX + subtitleIconSize + subtitleGap}" y="139" fill="#9ba5a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="${subtitleFontSize}" font-weight="500" letter-spacing="-0.2">${subtitleText}</text>
  </g>

  <!-- LEWA KOLUMNA: GÓRA (Prawdziwa wektorowa mapa Mysłowic + kurs GZM 160 bez GPS) -->
  <rect x="64" y="176" width="856" height="416" rx="24" fill="#152019" stroke="#283a2e" stroke-width="1.4"/>

  <g clip-path="url(#mapCardClip)">
    <!-- Prawdziwe warstwy wektorowe OSM/OpenFreeMap Mysłowic + trasa linii 160 -->
    ${mapVectorSvg}

    <!-- Geometryczne pole kropek (dot-matrix) rozlewające się od ghosta 160 do punktu Duga 0.1 -->
    <g>${dottedFieldSvg}</g>

    <!-- Linie sygnału od sąsiednich pojazdów GPS, czasu, pogody i słów kluczowych do Duga 0.1 -->
    ${signalLinesSvg}

    <!-- Górny i dolny gradient winietujący mapę -->
    <rect x="${MAP_X}" y="${MAP_Y}" width="${MAP_W}" height="64" fill="url(#mapTopFade)"/>
    <rect x="${MAP_X}" y="${MAP_Y + MAP_H - 36}" width="${MAP_W}" height="36" fill="url(#mapBottomFade)"/>

    <!-- Wyszarzały ghost linii 160 bez GPS na trasie przejazdu -->
    ${ghostSvg}

    <!-- Prawdziwi sąsiedzi z GPS (rss_feed) + kontekst (czas, pogoda, web+GZM komunikaty) -->
    ${neighborPinsSvg}
    ${contextNodesSvg}

    <!-- Ostry punkt Duga 0.1 na trasie + symboliczna złota kropeczka rzeczywistej pozycji -->
    <circle cx="${r1(t160X)}" cy="${r1(t160Y)}" r="7.5" fill="#0b110d" stroke="#7fdbb1" stroke-width="2.4"/>
    <circle cx="${r1(t160X)}" cy="${r1(t160Y)}" r="3.4" fill="#a2f5ce"/>

    <!-- Złota kropeczka + wyszczególniona złota etykieta "Rzeczywista pozycja" -->
    <circle cx="${r1(realDotX)}" cy="${r1(realDotY)}" r="5.0" fill="#ffd166" stroke="#0b110d" stroke-width="1.8"/>
    <line x1="${r1(realDotX)}" y1="${r1(realDotY + 6)}" x2="${r1(realDotX)}" y2="${realTagY}" stroke="#d8b256" stroke-width="1.4" opacity="0.88"/>
    <rect x="${realTagX}" y="${realTagY}" width="${realTagW}" height="${realTagH}" rx="7.5" fill="#18150d" fill-opacity="0.94" stroke="#997b36" stroke-width="1.3"/>
    <text x="${r1(realTagX + realTagW / 2)}" y="${r1(realTagY + realTagH / 2 + 4)}" text-anchor="middle" fill="#ffd678" font-family="Inter, DejaVu Sans, sans-serif" font-size="11.8" font-weight="700">${realTagText}</text>

    <!-- Wyszczególniony centralny chip Duga 0.1 (rozwiązanie problemu) -->
    <line x1="${r1(t160X)}" y1="${r1(t160Y - 9)}" x2="${r1(t160X)}" y2="${dugaChipY + dugaChipH}" stroke="#7fdbb1" stroke-width="2"/>
    <rect x="${dugaChipX}" y="${dugaChipY}" width="${dugaChipW}" height="${dugaChipH}" rx="13" fill="#091912" fill-opacity="0.97" stroke="#7fdbb1" stroke-width="2"/>
    <rect x="${dugaChipX + 12}" y="${r1(dugaChipY + (dugaChipH - dugaChipIcon) / 2)}" width="${dugaChipIcon}" height="${dugaChipIcon}" rx="6.5" fill="#00a884"/>
    <g transform="translate(${r1(dugaChipIconCx)}, ${r1(dugaChipIconCy)}) scale(${dugaChipScale.toFixed(5)}) translate(-512, -512)">
      <g fill="none" stroke="#04362c" stroke-width="84" stroke-linecap="round" stroke-linejoin="round">
        <line x1="352" y1="180" x2="352" y2="794"/>
        <path d="M 352 512 C 390 380, 480 300, 600 220"/>
        <path d="M 352 512 C 400 664, 510 754, 672 754"/>
      </g>
      <g transform="translate(605, 215) rotate(-35)">
        <path d="M -18 -68 L 96 0 L -18 68 L 8 0 Z" fill="#04362c" stroke="#04362c" stroke-width="42" stroke-linejoin="round" stroke-linecap="round"/>
      </g>
      <circle cx="352" cy="512" r="104" fill="#04362c"/>
      <circle cx="352" cy="512" r="50" fill="#00a884"/>
      <circle cx="672" cy="754" r="34" fill="#04362c"/>
    </g>
    <text x="${dugaChipX + 12 + dugaChipIcon + 10}" y="${dugaChipY + dugaChipH / 2 + 6.5}" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="19" font-weight="800" letter-spacing="-0.2">Duga <tspan fill="#7fdbb1">0.1</tspan></text>

    <!-- Minimalistyczny nagłówek mapy -->
    <text x="92" y="213" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="19" font-weight="700">GZM · Mysłowice, 22 grudnia</text>
  </g>

  <!-- Ramka zewnętrzna karty mapy -->
  <rect x="64" y="176" width="856" height="416" rx="24" fill="none" stroke="#283a2e" stroke-width="1.4"/>

  <!-- Dolny pasek wyniku mapy: Rzeczywisty odjazd (lewa) | Jakdojade -> Duga 0.1 + błąd (prawa) -->
  <line x1="64" y1="492" x2="920" y2="492" stroke="#26392d" stroke-width="1.3"/>

  <text x="92" y="518" fill="#b7c6b9" font-family="Inter, DejaVu Sans, sans-serif" font-size="12" font-weight="600" letter-spacing="0.4">RZECZYWISTY ODJAZD</text>
  <text x="92" y="554" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="32" font-weight="800">15:15</text>
  ${renderDelayPill({ x: 192, y: 528, text: '+12 min', large: true })}
  <text x="92" y="577" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5">
    <tspan fill="#7e9183">planowo</tspan><tspan dx="6" fill="#8fa394" text-decoration="line-through">15:03</tspan>
  </text>

  <!-- Pionowy separator wyrównany idealnie z dolnymi wierszami -->
  <line x1="${SEP_X}" y1="508" x2="${SEP_X}" y2="576" stroke="#2b3f32" stroke-width="1.4"/>

  <!-- Benchmarki po prawej wyrównane w jednej kolumnie z wierszami poniżej -->
  ${renderJakdojadeLabel({ x: 534, y: 520, iconSize: 16, fontSize: 13, clipId: 'jdMain' })}
  <text x="534" y="557" fill="#f2f6f3" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">15:03</text>

  <path d="M 632 548 H 654 M 648 542 L 655 548 L 648 554" stroke="#597563" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>

  ${renderDugaLabel({ x: 676, y: 520, iconSize: 16, fontSize: 13 })}
  <text x="676" y="556" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="29" font-weight="800">15:15</text>
  <text x="676" y="576" fill="#98c9b0" font-family="Inter, DejaVu Sans, sans-serif" font-size="13.5" font-weight="600">+12 min 14 s</text>

  <text x="892" y="544" text-anchor="end" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="26" font-weight="800">1 s</text>
  <text x="892" y="566" text-anchor="end" fill="#93a897" font-family="Inter, DejaVu Sans, sans-serif" font-size="13">błędu</text>

  <!-- LEWA KOLUMNA: DÓŁ (2 szybkie wiersze z prawdziwymi LineBadge) -->
  ${rowsSvg}

  <!-- PRAWA KOLUMNA: GÓRA (Skuteczność co do minuty) -->
  <rect x="948" y="176" width="588" height="318" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  <text x="984" y="298" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="112" font-weight="800" letter-spacing="-3">89%</text>
  <text x="1252" y="254" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">zgodności</text>
  <text x="1252" y="288" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="28" font-weight="700">co do minuty</text>
  <text x="984" y="348" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="17">Dla szacunków powyżej progu pewności (błąd ≤ 60 s)</text>
  <line x1="984" y1="380" x2="1504" y2="380" stroke="#243429" stroke-width="1"/>
  <text x="984" y="432" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="34" font-weight="700">99%</text>
  <text x="984" y="458" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">w granicach ±2 min</text>
  <text x="1264" y="432" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="34" font-weight="700">31 s</text>
  <text x="1264" y="458" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">średni błąd po progu</text>

  <!-- PRAWA KOLUMNA: DÓŁ (Wydajność modelu lokalnie na telefonie) -->
  <rect x="948" y="512" width="588" height="300" rx="24" fill="#17221b" stroke="#283a2e" stroke-width="1.4"/>
  <text x="984" y="624" fill="#7fdbb1" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="104" font-weight="800" letter-spacing="-3">22<tspan font-size="48" font-weight="700" dx="4">ms</tspan></text>
  <text x="1252" y="582" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="27" font-weight="700">na całe miasto</text>
  <text x="1252" y="616" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="27" font-weight="700">500 kursów naraz</text>
  <text x="984" y="672" fill="#a8b9ab" font-family="Inter, DejaVu Sans, sans-serif" font-size="17">0,045 ms na pojazd, liczone lokalnie na telefonie</text>
  <line x1="984" y1="702" x2="1504" y2="702" stroke="#243429" stroke-width="1"/>
  <text x="984" y="752" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="34" font-weight="700">200 KB</text>
  <text x="984" y="778" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">waga modelu w aplikacji</text>
  <text x="1264" y="752" fill="#eef4ee" font-family="Inter Display, Inter, DejaVu Sans, sans-serif" font-size="34" font-weight="700">Offline</text>
  <text x="1264" y="778" fill="#9eb0a1" font-family="Inter, DejaVu Sans, sans-serif" font-size="15.5">zero zapytań do serwera</text>

  <!-- Minimalna stopka -->
  <text x="64" y="866" fill="#7c9080" font-family="Inter, DejaVu Sans, sans-serif" font-size="15">Trening: 775 tys. kursów z 11 polskich miast · prawdziwe przejazdy z grudniowego testu</text>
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
