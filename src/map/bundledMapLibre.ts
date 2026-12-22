const escapeScript = (source: string) => source.replace(/<\/script/gi, '<\\/script');

let cachedHead: string | null = null;
let headPromise: Promise<string> | null = null;

function isWebBrowserWithBlobUrls(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

/** Buduje nagłówek HTML z silnikiem MapLibre i jego workerem bez wstrzykiwania 1.5 MB do startowego bundla. */
export function getCachedBundledMapLibreHead(): string | null {
  return cachedHead;
}

/** Leniwie ładuje silnik MapLibre oraz worker i zwraca gotowy fragment `<head>`. */
export async function loadBundledMapLibreHead(): Promise<string> {
  if (cachedHead !== null) return cachedHead;
  if (!headPromise) {
    headPromise = import('./maplibreAssets.generated')
      .then((assets) => {
        // W przeglądarce (iframe srcDoc tego samego originu) serwujemy CSS, JS i worker przez
        // stałe Blob URL zamiast wklejać 1.5 MB tekstu do każdego srcDoc: brak ponownego
        // parsowania HTML i zachowany bytecode cache V8 między otwarciami mapy.
        if (isWebBrowserWithBlobUrls()) {
          const cssUrl = URL.createObjectURL(new Blob([assets.MAPLIBRE_CSS], { type: 'text/css' }));
          const jsUrl = URL.createObjectURL(
            new Blob([assets.MAPLIBRE_JS], { type: 'text/javascript' }),
          );
          const workerUrl =
            URL.createObjectURL(new Blob([assets.MAPLIBRE_WORKER], { type: 'text/javascript' })) +
            '#maplibre-worker.cjs';
          cachedHead =
            `<link rel="stylesheet" data-maplibre href="${cssUrl}">` +
            `<script data-maplibre src="${jsUrl}"></script>` +
            `<script data-maplibre>maplibregl.setWorkerUrl(${JSON.stringify(workerUrl)});</script>`;
          return cachedHead;
        }

        const prebuilt = (assets as { MAPLIBRE_HEAD_INLINE?: string }).MAPLIBRE_HEAD_INLINE;
        if (typeof prebuilt === 'string' && prebuilt.length > 0) {
          cachedHead = prebuilt;
          return cachedHead;
        }

        const worker = escapeScript(JSON.stringify(assets.MAPLIBRE_WORKER));
        cachedHead =
          `<style data-maplibre>${assets.MAPLIBRE_CSS.replace(/<\/style/gi, '<\\/style')}</style>` +
          `<script data-maplibre>${escapeScript(assets.MAPLIBRE_JS)}</script>` +
          `<script data-maplibre>(function(){` +
          `var url=URL.createObjectURL(new Blob([${worker}],{type:'text/javascript'}));` +
          // MapLibre 6 wybiera klasyczny Worker po końcówce .cjs, również we fragmencie URL.
          `maplibregl.setWorkerUrl(url+'#maplibre-worker.cjs');` +
          `})();</script>`;
        return cachedHead;
      })
      .catch((err) => {
        headPromise = null;
        throw err;
      });
  }
  return headPromise;
}

/** Wskazówki sieciowe dla dokumentów online (omijane przy lokalnym serwerze offline). */
export function mapPreconnectHead(offlineBase: string | null | undefined, sourceUrl: string): string {
  if (offlineBase) return '';
  try {
    const origin = new URL(sourceUrl).origin;
    return (
      `<link rel="dns-prefetch" href="${origin}">` +
      `<link rel="preconnect" href="${origin}" crossorigin>`
    );
  } catch {
    return '';
  }
}

export function mapDocumentSource(html: string, offlineBase: string | null) {
  return { html, baseUrl: offlineBase ? `${offlineBase}/` : 'https://kilometr.app/' };
}
