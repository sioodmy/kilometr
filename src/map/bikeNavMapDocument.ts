import { buildMapStyle } from './mapStyle';
import { scheme } from '../theme/scheme';

export interface BikeNavMapOptions {
  offlineBase: string | null;
  center?: [number, number] | null;
  mapLibreHead?: string;
  mode?: 'bike' | 'walk';
}

const bikeGlyph = '<circle cx="5" cy="16" r="3.5"/><circle cx="19" cy="16" r="3.5"/><path d="M5 16l4-8 5 8H5m9 0 3-10h3M7 8h5"/>';
const busGlyph = '<rect x="5" y="3" width="14" height="16" rx="3"/><path d="M5 12h14M7 19v2m10-2v2M8 16h1m6 0h1"/>';
const flagGlyph = '<path d="M5 21V4m0 1c5-5 9 4 14 0v9c-5 4-9-5-14 0"/>';
const zoneGlyph = '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/><circle cx="12" cy="12" r="2"/>';
const puckSvg = `
<svg viewBox="0 0 104 104" width="104" height="104" aria-hidden="true">
  <defs>
    <linearGradient id="nav-cone" x1="0" x2="0" y1="1" y2="0" gradientUnits="objectBoundingBox">
      <stop stop-color="#7ff5d5" stop-opacity=".58"/>
      <stop offset="1" stop-color="#7ff5d5" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="nav-chevron" x1="0" x2="0" y1="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#9dffe5"/>
      <stop offset="1" stop-color="#15bd99"/>
    </linearGradient>
  </defs>
  <circle class="puck-fix" cx="52" cy="52" r="8" fill="#159e85" stroke="white" stroke-width="2.7"/>
  <path class="puck-cone" d="M52 52 18 5 Q52 -5 86 5Z" fill="url(#nav-cone)"/>
  <g class="puck-chevron">
    <path d="M52 33 67 66 52 59 37 66Z" fill="url(#nav-chevron)" stroke="white" stroke-width="2.7" stroke-linejoin="round"/>
    <path d="M52 37 52 59 39 64Z" fill="#087764" opacity=".56"/>
  </g>
</svg>`;

const runtime = () => `
(function () {
  var map = null;
  var following = true;
  var initialized = false;
  var routeCoords = [];
  var userMarker = null;
  var puckElement = null;
  var accuracyMarker = null;
  var accuracyDisc = null;
  var accuracyM = null;
  var activeStepMarker = null;
  var stationMarkers = [];
  var targetBearing = null;
  var targetCenter = null;
  var cameraFrame = 0;
  var lastFrameTime = 0;
  var tileContent = false;
  var lastStatus = '';
  var lastCompact;
  var lastOverview = false;

  function post(msg) {
    if (window.ReactNativeWebView) {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    }
  }
  function status(v) {
    if (lastStatus === v) return;
    lastStatus = v;
    post({ t: 'tiles', state: v });
  }
  function compactLayout() {
    return window.innerWidth > window.innerHeight;
  }
  function reportLayout() {
    var compact = compactLayout();
    if (compact !== lastCompact) {
      lastCompact = compact;
      post({ t: 'layout', compact: compact });
    }
  }
  function cameraPadding() {
    var width = map.getContainer().clientWidth;
    var height = map.getContainer().clientHeight;
    if (compactLayout()) {
      return { top: 24, bottom: 24, left: Math.min(width * .45, 400) + 32, right: 78 };
    }
    return { top: Math.min(196, height * .32), bottom: Math.min(216, height * .35), left: 28, right: 28 };
  }
  function scheduleCamera() {
    if (following && initialized && !cameraFrame) cameraFrame = requestAnimationFrame(moveCamera);
  }
  function moveCamera(now) {
    cameraFrame = 0;
    if (!following) return;
    var elapsed = lastFrameTime ? Math.min(48, now - lastFrameTime) : 16;
    lastFrameTime = now;
    var bearing = map.getBearing();
    var turn = targetBearing === null ? 0 : ((targetBearing - bearing + 540) % 360) - 180;
    var center = map.getCenter();
    var dx = targetCenter ? ((targetCenter[0] - center.lng + 540) % 360) - 180 : 0;
    var dy = targetCenter ? targetCenter[1] - center.lat : 0;
    var turning = Math.abs(turn) > .3;
    var moving = Math.abs(dx) + Math.abs(dy) > .0000004;
    var positionBlend = 1 - Math.exp(-elapsed / 85);
    map.jumpTo({
      bearing: bearing + turn * (turning ? 1 - Math.exp(-elapsed / 45) : 1),
      center: [center.lng + dx * (moving ? positionBlend : 1), center.lat + dy * (moving ? positionBlend : 1)],
    });
    if (turning || moving) scheduleCamera();
    else lastFrameTime = 0;
  }

  function updateHeading(deg) {
    if (!Number.isFinite(deg)) return;
    targetBearing = ((deg % 360) + 360) % 360;
    if (userMarker) {
      puckElement.setAttribute('data-heading', '');
      userMarker.setRotation(targetBearing);
    }
    scheduleCamera();
  }

  function ensureSources() {
    if (!map || map.getSource('bike-route')) return;
    map.addSource('bike-route', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    });
    map.addLayer({
      id: 'bike-route-casing',
      type: 'line',
      source: 'bike-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#0b1210',
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 8, 17, 13],
        'line-opacity': 0.94,
      },
    });
    map.addLayer({
      id: 'bike-route-outline',
      type: 'line',
      source: 'bike-route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#f3fff9',
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 6, 17, 10.5],
        'line-opacity': 0.84,
      },
    });
    map.addLayer({
      id: 'bike-route-main',
      type: 'line',
      source: 'bike-route',
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 4, 17, 8],
        'line-dasharray': ['case', ['==', ['get', 'dashed'], true], ['literal', [1, 0.75]], ['literal', [1, 0]]],
      },
      layout: { 'line-cap': 'round', 'line-join': 'round' },
    });
  }

  function colorForRoad(roadKind) {
    if (roadKind === 'cycleway') return '#00aa84';
    if (roadKind === 'steps') return '#bb520e';
    if (roadKind === 'path' || roadKind === 'pedestrian' || roadKind === 'crossing') return '#387de2';
    if (window.__BIKE_NAV__.mode === 'walk') return '#387de2';
    return '#a15809';
  }

  function addStationMarker(stop) {
    if (!stop || !stop.point) return;
    var el = document.createElement('div');
    var glyph = stop.kind === 'transit' ? ${JSON.stringify(busGlyph)}
      : stop.kind === 'destination' ? ${JSON.stringify(flagGlyph)} : ${JSON.stringify(bikeGlyph)};
    el.className = 'nav-pin nav-pin--' + stop.kind;
    if (stop.kind === 'pickup' && /^#[0-9a-f]{6}$/i.test(stop.color || '')) {
      el.style.setProperty('--pin-color', stop.color);
    }
    el.title = [stop.name, stop.detail].filter(Boolean).join(' · ');
    el.innerHTML =
      '<svg viewBox="0 0 40 49" width="40" height="49" aria-hidden="true">' +
      '<path class="pin-shell" d="M20 47C16 39 2 32 2 20a18 18 0 0 1 36 0c0 12-14 19-18 27Z"/>' +
      '<circle cx="20" cy="20" r="13" fill="#142323"/>' +
      '<g transform="translate(9 9) scale(.92)" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
      glyph + '</g></svg>';
    if (stop.count != null || stop.zone) {
      var badge = document.createElement('span');
      badge.className = 'pin-badge';
      if (stop.zone) {
        badge.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' + ${JSON.stringify(zoneGlyph)} + '</svg>';
      } else {
        badge.textContent = String(stop.count);
      }
      el.appendChild(badge);
    }
    var marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
      .setLngLat([stop.point[1], stop.point[0]]).addTo(map);
    el.setAttribute('aria-label', el.title);
    stationMarkers.push(marker);
  }

  function updatePlan(msg) {
    if (!map) return;
    ensureSources();
    routeCoords = msg.coords || [];
    var segs = msg.segments || [];
    var features = [];
    var run = null;
    for (var i = 0; i < routeCoords.length - 1; i++) {
      var kind = segs[i] ? segs[i].roadKind : 'unknown';
      var color = colorForRoad(kind);
      var dashed = kind === 'steps';
      if (!run || run.properties.color !== color || run.properties.dashed !== dashed) {
        run = {
          type: 'Feature',
          properties: { color: color, dashed: dashed },
          geometry: { type: 'LineString', coordinates: [[routeCoords[i][1], routeCoords[i][0]]] },
        };
        features.push(run);
      }
      run.geometry.coordinates.push([routeCoords[i + 1][1], routeCoords[i + 1][0]]);
    }
    map.getSource('bike-route').setData({ type: 'FeatureCollection', features: features });
    stationMarkers.forEach(function (marker) { marker.remove(); });
    stationMarkers = [];
    addStationMarker(msg.pickup);
    addStationMarker(msg.destination);
    if (lastOverview || (following && !initialized)) fitOverview();
  }

  function updateAccuracy() {
    if (!accuracyMarker) return;
    var lat = accuracyMarker.getLngLat().lat * Math.PI / 180;
    var metersPerPixel = Math.max(.01, 40075017 * Math.cos(lat) / (512 * Math.pow(2, map.getZoom())));
    var diameter = accuracyM > 0 ? Math.min(440, 2 * accuracyM / metersPerPixel) : 0;
    accuracyDisc.style.transform = 'scale(' + (diameter / 440) + ')';
  }

  function startFollowing() {
    if (!targetCenter) return;
    initialized = true;
    map.jumpTo({
      center: targetCenter,
      bearing: targetBearing === null ? map.getBearing() : targetBearing,
      pitch: 46,
      zoom: 17.4,
      padding: cameraPadding(),
    });
  }

  function updateLive(msg) {
    if (!map) return;
    if (msg.user) {
      targetCenter = [msg.user[1], msg.user[0]];
      accuracyM = msg.accuracy;
      if (!userMarker) {
        var halo = document.createElement('div');
        halo.className = 'accuracy-halo';
        accuracyDisc = document.createElement('div');
        halo.appendChild(accuracyDisc);
        accuracyMarker = new maplibregl.Marker({ element: halo, pitchAlignment: 'map' })
          .setLngLat(targetCenter).addTo(map);
        puckElement = document.createElement('div');
        puckElement.className = 'bike-puck';
        if (targetBearing !== null) puckElement.setAttribute('data-heading', '');
        puckElement.innerHTML = ${JSON.stringify(puckSvg)};
        userMarker = new maplibregl.Marker({ element: puckElement, rotationAlignment: 'map', pitchAlignment: 'viewport' })
          .setLngLat(targetCenter).setRotation(targetBearing === null ? 0 : targetBearing).addTo(map);
      } else {
        accuracyMarker.setLngLat(targetCenter);
        userMarker.setLngLat(targetCenter);
      }
      updateAccuracy();
      if (following && !initialized) startFollowing();
      else scheduleCamera();
    }
    if (msg.nextStepAt) {
      var point = [msg.nextStepAt[1], msg.nextStepAt[0]];
      if (!activeStepMarker) {
        var sel = document.createElement('div');
        sel.className = 'step-halo';
        activeStepMarker = new maplibregl.Marker({ element: sel })
          .setLngLat(point).addTo(map);
      } else {
        activeStepMarker.setLngLat(point);
      }
    } else if (activeStepMarker) {
      activeStepMarker.remove();
      activeStepMarker = null;
    }
  }

  function fitOverview() {
    if (!map || routeCoords.length < 2) return;
    var first = [routeCoords[0][1], routeCoords[0][0]];
    var bounds = routeCoords.reduce(function (b, p) {
      return b.extend([p[1], p[0]]);
    }, new maplibregl.LngLatBounds(first, first));
    map.fitBounds(bounds, {
      padding: cameraPadding(),
      pitch: 0,
      bearing: 0,
      maxZoom: 16.5,
      duration: 420,
    });
  }

  window.__bikePlan = updatePlan;
  window.__bikeLive = updateLive;
  window.__bikeHeading = updateHeading;
  window.__bikeControl = function (cmd) {
    if (!map) return;
    if (cmd === 'overview') {
      following = false;
      lastOverview = true;
      fitOverview();
      post({ t: 'tracking', following: false });
    } else if (cmd === 'follow') {
      following = true;
      lastOverview = false;
      if (targetCenter) startFollowing();
      else fitOverview();
      post({ t: 'tracking', following: true });
    }
  };

  if (typeof maplibregl === 'undefined') { status('error'); return; }
  try {
    map = new maplibregl.Map({
      container: 'map',
      style: window.__BIKE_NAV__.style,
      center: window.__BIKE_NAV__.center || [17.0326, 51.1095],
      zoom: 16,
      pitch: 46,
      maxPitch: 60,
      attributionControl: false,
      fadeDuration: 0,
      renderWorldCopies: false,
    });
    function stopFollowingOnGesture(ev) {
      if (!ev.originalEvent || !following) return;
      following = false;
      lastOverview = false;
      lastFrameTime = 0;
      post({ t: 'tracking', following: false });
    }
    map.on('dragstart', stopFollowingOnGesture);
    map.on('rotatestart', stopFollowingOnGesture);
    map.on('pitchstart', stopFollowingOnGesture);
    map.on('zoomstart', stopFollowingOnGesture);
    map.on('zoom', updateAccuracy);
    map.on('resize', function () {
      reportLayout();
      if (following && initialized) map.setPadding(cameraPadding());
      else if (lastOverview || (following && !initialized)) fitOverview();
    });
    map.on('style.load', function () {
      ensureSources();
      reportLayout();
      post({ t: 'ready' });
      post({ t: 'tracking', following: following });
    });
    map.on('sourcedata', function (ev) {
      if (ev.sourceId === 'openmaptiles' && ev.tile && ev.tile.state === 'loaded') tileContent = true;
    });
    map.on('render', function () {
      if (tileContent && map.areTilesLoaded() && map.getSource('openmaptiles') && map.isSourceLoaded('openmaptiles')) status('ready');
    });
    map.on('error', function (ev) {
      if (ev && ev.error && !tileContent) status('error');
    });
  } catch (_) {
    status('error');
  }
})();
`;

export function buildBikeNavMapDocument({
  offlineBase,
  center,
  mapLibreHead = '',
  mode = 'bike',
}: BikeNavMapOptions): string {
  const payload = JSON.stringify({
    style: buildMapStyle(offlineBase, { routes: false }),
    center: center ?? null,
    mode,
  }).replace(/</g, '\\u003c');

  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
    mapLibreHead,
    `<style>
      html,body,#map{position:absolute;inset:0;width:100%;height:100%;margin:0;overflow:hidden;background:#0f1412}
      *{box-sizing:border-box}.maplibregl-ctrl-attrib{display:none!important}
      .accuracy-halo,.bike-puck,.step-halo,.nav-pin{pointer-events:none}
      .accuracy-halo{width:440px;height:440px;z-index:1}
      .accuracy-halo>div{width:100%;height:100%;border-radius:50%;border:5px solid ${scheme.primary}80;background:${scheme.primary}29;transform:scale(0);transition:transform 150ms ease-out}
      .step-halo{width:14px;height:14px;border:3px solid white;border-radius:50%;background:#213d3c;box-shadow:0 0 0 4px #173a3980;z-index:2}
      .nav-pin{--pin-color:#8cebd6;position:relative;width:40px;height:49px;z-index:3;filter:drop-shadow(0 3px 4px #000a)}
      .nav-pin--return{--pin-color:#ffcf80;z-index:4}
      .nav-pin--destination,.nav-pin--transit{--pin-color:#c5d8ff}
      .pin-shell{fill:var(--pin-color);stroke:white;stroke-width:1.75;stroke-linejoin:round}
      .pin-badge{position:absolute;left:30px;top:2px;display:grid;place-items:center;min-width:22px;height:21px;padding:0 4px;border:1.5px solid #fff;border-radius:11px;background:#142323;color:#fff;font:700 12px system-ui}
      .bike-puck{width:104px;height:104px;z-index:5}
      .puck-chevron,.puck-cone,.bike-puck[data-heading] .puck-fix{display:none}
      .bike-puck[data-heading] .puck-chevron,.bike-puck[data-heading] .puck-cone{display:inline}
      .puck-chevron,.puck-fix{filter:drop-shadow(0 3px 4px #001c18d9)}
    </style></head><body><div id="map"></div>`,
    `<script>window.__BIKE_NAV__=${payload};</script>`,
    `<script>${runtime()}</script></body></html>`,
  ].join('');
}
