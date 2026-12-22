import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('maplibre-gl/package.json'));
const license = readFileSync(join(root, 'LICENSE.txt'), 'utf8');
const css = readFileSync(join(root, 'dist/maplibre-gl.css'), 'utf8');

// Oba skrypty są samodzielne, także w WebView bez obsługi workerów modułowych.
function bundle(entry, format, globalName) {
  return buildSync({
    entryPoints: [join(root, entry)],
    bundle: true,
    format,
    globalName,
    minify: true,
    write: false,
    target: 'es2020',
    logLevel: 'warning',
  }).outputFiles[0].text;
}

const js = bundle('dist/maplibre-gl.mjs', 'iife', 'maplibregl');
const worker = bundle('dist/maplibre-gl-worker.mjs', 'iife');
const jsWithLicense = `/*\n${license}\n*/\n${js}`;
const escapeScript = (source) => source.replace(/<\/script/gi, '<\\/script');
const headInline =
  `<style data-maplibre>${css.replace(/<\/style/gi, '<\\/style')}</style>` +
  `<script data-maplibre>${escapeScript(jsWithLicense)}</script>` +
  `<script data-maplibre>(function(){` +
  `var url=URL.createObjectURL(new Blob([${escapeScript(JSON.stringify(worker))}],{type:'text/javascript'}));` +
  `maplibregl.setWorkerUrl(url+'#maplibre-worker.cjs');` +
  `})();</script>`;

writeFileSync(
  new URL('../src/map/maplibreAssets.generated.ts', import.meta.url),
  [
    '// Generowane przez npm postinstall z przypiętej paczki maplibre-gl.\n',
    `export const MAPLIBRE_JS = ${JSON.stringify(jsWithLicense)};\n`,
    `export const MAPLIBRE_WORKER = ${JSON.stringify(worker)};\n`,
    `export const MAPLIBRE_CSS = ${JSON.stringify(css)};\n`,
    `export const MAPLIBRE_HEAD_INLINE = ${JSON.stringify(headInline)};\n`,
  ].join(''),
);
