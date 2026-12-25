// WILGA_PYTHON wskazuje środowisko z wilga==0.3.0 i lameenc.
// Uruchomienie: nix develop .#ci -c bun scripts/bike-nav-demo.ts [plik.html]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildBikeNavigationPlan } from '../src/services/bikeNavigation/maneuverBuilder';
import {
  latLonToGlobalGrid,
  parseMvtTileForBike,
  tilesForCorridor,
} from '../src/services/bikeNavigation/mvtBikeRouterJs';
import { shortDistanceMeters } from '../src/gtfs/geo';
import { BikeNavigationTracker } from '../src/services/bikeNavigation/tracker';
import type { BikeCoord, BikeDetailedRoute, BikeNavigationPlan } from '../src/services/bikeNavigation/types';

const routes: { city: string; from: BikeCoord; to: BikeCoord; origin: string; destination: string }[] = [
  { city: 'Wrocław', from: [51.10978, 17.03017], to: [51.11125, 17.06035], origin: 'Rynek', destination: 'Plac Grunwaldzki' },
  { city: 'Katowice', from: [50.26082, 19.02162], to: [50.24395, 19.00790], origin: 'Rynek', destination: 'Park Kościuszki' },
  { city: 'Warszawa', from: [52.21755, 21.01565], to: [52.24175, 21.02875], origin: 'Metro Politechnika', destination: 'Centrum Nauki Kopernik' },
];

const output = path.resolve(process.argv[2] ?? '/tmp/kilometr-bike-nav.html');
const cache = path.join(path.dirname(output), '.kilometr-bike-nav-cache');
const manifest = path.resolve('modules/kilometr-raptor/rust/Cargo.toml');

async function cachedDownload(url: string, file: string): Promise<Uint8Array> {
  const local = path.join(cache, file);
  const bytes = await fs.readFile(local).catch(() => undefined);
  if (bytes?.length) return bytes;
  const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const result = new Uint8Array(await response.arrayBuffer());
  await fs.writeFile(local, result);
  return result;
}

function simulate(plan: BikeNavigationPlan) {
  const tracker = new BikeNavigationTracker(plan);
  const fixes = [];
  let distance = 0;
  let nextFix = 0;
  const speed = 5;
  for (let i = 1; i < plan.coords.length; i++) {
    const [lat, lon] = plan.coords[i - 1];
    const [nextLat, nextLon] = plan.coords[i];
    const length = shortDistanceMeters(lat, lon, nextLat, nextLon);
    while (length > 0 && distance + length >= nextFix) {
      const t = (nextFix - distance) / length;
      const at: BikeCoord = [lat + (nextLat - lat) * t, lon + (nextLon - lon) * t];
      const snap = tracker.update({
        lat: at[0], lon: at[1], speedMps: speed, accuracyM: 4, timestampMs: (nextFix / speed) * 1000,
      });
      fixes.push({
        point: latLonToGlobalGrid(...at),
        along: Math.round(snap.alongM),
        next: snap.currentStepIndex,
        cues: snap.triggeredCues.map(cue => cue.text),
      });
      nextFix += speed;
    }
    distance += length;
  }
  return fixes;
}

async function main() {
  await fs.mkdir(cache, { recursive: true });
  const tileJsonUrl = 'https://tiles.openfreemap.org/planet';
  const tileJson = JSON.parse(new TextDecoder().decode(await cachedDownload(tileJsonUrl, 'planet.json'))) as { tiles: string[] };
  const computed = [];
  for (const route of routes) {
    const waypoints = [route.from, route.to];
    const tiles = await Promise.all(tilesForCorridor(waypoints).map(async ([x, y]) => {
      const file = `14-${x}-${y}.pbf`;
      const url = tileJson.tiles[0].replace('{z}', '14').replace('{x}', String(x)).replace('{y}', String(y));
      const bytes = await cachedDownload(url, file);
      return { x, y, file: path.join(cache, file), parsed: parseMvtTileForBike(x, y, bytes) };
    }));
    const detailed = JSON.parse(execFileSync('cargo', [
      'run', '--quiet', '--manifest-path', manifest, '--example', 'bike_demo', '--',
      ...waypoints.flat().map(String), ...tiles.flatMap(tile => [String(tile.x), String(tile.y), tile.file]),
    ], { encoding: 'utf8' })) as BikeDetailedRoute;
    const plan = buildBikeNavigationPlan(detailed, {
      pickupStation: { name: route.origin },
      dropoffStation: { name: route.destination },
    });
    const grid = plan.coords.map(coord => latLonToGlobalGrid(...coord));
    const margin = 700;
    const minX = Math.min(...grid.map(([x]) => x)) - margin;
    const maxX = Math.max(...grid.map(([x]) => x)) + margin;
    const minY = Math.min(...grid.map(([, y]) => y)) - margin;
    const maxY = Math.max(...grid.map(([, y]) => y)) + margin;
    const inside = (x: number, y: number) => x >= minX && x <= maxX && y >= minY && y <= maxY;
    const roads = tiles.flatMap(tile => tile.parsed.segs
      .filter(s => inside(s.x1, s.y1) || inside(s.x2, s.y2))
      .map(s => [s.x1, s.y1, s.x2, s.y2, s.roadKind === 'cycleway' ? 1 : 0]));
    const names = new Map<string, [string, number, number]>();
    for (const tile of tiles) {
      for (const way of tile.parsed.names) {
        const [x, y] = way.pts[Math.floor(way.pts.length / 2)];
        if (inside(x, y)) names.set(way.name, [way.name, x, y]);
      }
    }
    const steps = plan.steps.map(step => ({
      title: step.visualTitle,
      along: step.alongM,
      at: latLonToGlobalGrid(...step.at),
      cues: step.cues,
    }));
    computed.push({
      ...route, grid, roads, names: [...names.values()], steps, fixes: simulate(plan),
      bounds: [minX, minY, maxX, maxY],
      distance: plan.totalDistanceM,
      cycleways: Math.round(plan.cyclewayRatio * 100),
      landmarks: plan.poisUsed.map(poi => ({ name: poi.name, at: latLonToGlobalGrid(poi.lat, poi.lon) })),
    });
    console.log(`${route.city}: ${plan.totalDistanceM} m, ${steps.length} manewrów`);
  }

  const phrases = [...new Set(computed.flatMap(route => [
    ...route.steps.flatMap(step => Object.values(step.cues).filter(Boolean)),
    ...route.fixes.flatMap(fix => fix.cues),
  ]))];
  const modelDir = 'wilga-pl-0.3.0';
  await fs.mkdir(path.join(cache, modelDir), { recursive: true });
  await Promise.all(['model.onnx', 'config.json'].map(file =>
    cachedDownload(`https://huggingface.co/lion-ai/wilga/resolve/21dc156d4550354d88b2d47da02da6f18b86a87c/pl/${file}`, path.join(modelDir, file)),
  ));
  const audio = execFileSync(process.env.WILGA_PYTHON ?? 'python3', [
    path.join(path.dirname(process.argv[1]), 'bike-nav-demo-audio.py'), path.join(cache, modelDir),
  ], { input: JSON.stringify(phrases), encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 });
  const template = await fs.readFile(path.join(path.dirname(process.argv[1]), 'bike-nav-demo.html'), 'utf8');
  const data = JSON.stringify({ routes: computed, audio: JSON.parse(audio) }).replace(/</g, '\\u003c');
  await fs.writeFile(output, template.replace('/* DEMO_DATA */', () => data));
  console.log(`${phrases.length} nagrań Marty. ${output}`);
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
