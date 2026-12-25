import { buildMapStyle } from './mapStyle';
import { scheme } from '../theme/scheme';

export interface BikeNavMapOptions {
  offlineBase: string | null;
  center?: [number, number] | null;
  mapLibreHead?: string;
  mode?: 'bike' | 'walk';
}

const runtime = () => `
(function () {
  var map = null;
  var following = true;
  var initialized = false;
  var routeCoords = [];
  var userMarker = null;
  var destMarker = null;
  var landmarkMarkers = [];
  var activeStepMarker = null;
  var tileContent = false;
  var lastStatus = '';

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
  function shortestBearing(current, target) {
    return current + ((target - current + 540) % 360) - 180;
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
        'line-opacity': 0.72,
      },
    });
    map.addLayer({
      id: 'bike-route-main',
      type: 'line',
      source: 'bike-route',
      filter: ['!=', ['get', 'dashed'], 1],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 13, 5, 17, 8.5],
        'line-opacity': ['case', ['==', ['get', 'passed'], 1], 0.45, 0.96],
      },
    });
    map.addLayer({
      id: 'bike-route-steps',
      type: 'line',
      source: 'bike-route',
      filter: ['==', ['get', 'dashed'], 1],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#F97316',
        'line-width': 6,
        'line-dasharray': [1.2, 1.4],
      },
    });
  }

  function colorForRoad(roadKind) {
    if (window.__BIKE_NAV__.mode === 'walk') {
      if (roadKind === 'steps') return '#F59E0B';
      if (roadKind === 'primary' || roadKind === 'secondary' || roadKind === 'tertiary') return '#F97316';
      if (roadKind === 'pedestrian' || roadKind === 'path' || roadKind === 'crossing') return '#10B981';
      return '#38BDF8';
    }
    if (roadKind === 'cycleway') return '#22C55E';
    if (roadKind === 'steps') return '#F97316';
    if (roadKind === 'primary' || roadKind === 'secondary' || roadKind === 'tertiary') return '#F59E0B';
    return '#38BDF8';
  }

  function updatePlan(msg) {
    if (!map) return;
    ensureSources();
    routeCoords = msg.coords || [];
    var segs = msg.segments || [];
    var features = [];
    for (var i = 0; i < routeCoords.length - 1; i++) {
      var rk = segs[i] ? segs[i].roadKind : 'unknown';
      features.push({
        type: 'Feature',
        properties: {
          color: colorForRoad(rk),
          dashed: rk === 'steps' ? 1 : 0,
          passed: 0,
        },
        geometry: {
          type: 'LineString',
          coordinates: [
            [routeCoords[i][1], routeCoords[i][0]],
            [routeCoords[i + 1][1], routeCoords[i + 1][0]],
          ],
        },
      });
    }
    var src = map.getSource('bike-route');
    if (src) src.setData({ type: 'FeatureCollection', features: features });

    landmarkMarkers.forEach(function (m) { m.remove(); });
    landmarkMarkers = [];
    (msg.landmarks || []).forEach(function (lm) {
      var el = document.createElement('div');
      el.className = 'lm-pin';
      el.textContent = lm.name;
      var mk = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([lm.lon, lm.lat])
        .addTo(map);
      landmarkMarkers.push(mk);
    });

    if (destMarker) destMarker.remove();
    if (routeCoords.length > 0) {
      var last = routeCoords[routeCoords.length - 1];
      var del = document.createElement('div');
      del.className = window.__BIKE_NAV__.mode === 'walk' ? 'dest-pin walk-dest' : 'dest-pin';
      del.innerHTML = window.__BIKE_NAV__.mode === 'walk' ? '<span>M</span>' : '<span>P</span>';
      destMarker = new maplibregl.Marker({ element: del, anchor: 'center' })
        .setLngLat([last[1], last[0]])
        .addTo(map);
    }

    if (!initialized && routeCoords.length > 1) {
      fitOverview();
    }
  }

  function updateLive(msg) {
    if (!map) return;
    if (msg.user) {
      if (!userMarker) {
        var el = document.createElement('div');
        el.className = 'bike-puck';
        el.innerHTML = '<div class="heading-cone"></div><div class="bike-arrow"></div>';
        userMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' })
          .setLngLat([msg.user[1], msg.user[0]])
          .addTo(map);
      } else {
        userMarker.setLngLat([msg.user[1], msg.user[0]]);
      }
      if (typeof msg.bearing === 'number') {
        userMarker.setRotation(msg.bearing);
      }
    }
    if (msg.nextStepAt) {
      if (!activeStepMarker) {
        var sel = document.createElement('div');
        sel.className = 'step-halo';
        activeStepMarker = new maplibregl.Marker({ element: sel, anchor: 'center' })
          .setLngLat([msg.nextStepAt[1], msg.nextStepAt[0]])
          .addTo(map);
      } else {
        activeStepMarker.setLngLat([msg.nextStepAt[1], msg.nextStepAt[0]]);
      }
    }
    if (following && msg.user) {
      var targetBearing = typeof msg.bearing === 'number' ? msg.bearing : map.getBearing();
      var opts = {
        center: [msg.user[1], msg.user[0]],
        bearing: shortestBearing(map.getBearing(), targetBearing),
        pitch: 46,
        zoom: 17.4,
        padding: { top: 180, bottom: 140, left: 20, right: 20 },
        duration: initialized ? 480 : 0,
        essential: false,
      };
      if (!initialized) {
        map.jumpTo(opts);
        initialized = true;
      } else {
        map.easeTo(opts);
      }
    }
  }

  function fitOverview() {
    if (!map || routeCoords.length < 2) return;
    var first = [routeCoords[0][1], routeCoords[0][0]];
    var bounds = routeCoords.reduce(function (b, p) {
      return b.extend([p[1], p[0]]);
    }, new maplibregl.LngLatBounds(first, first));
    map.fitBounds(bounds, {
      padding: { top: 150, bottom: 160, left: 40, right: 40 },
      pitch: 0,
      bearing: 0,
      maxZoom: 16.5,
      duration: 420,
    });
  }

  window.__bikePlan = updatePlan;
  window.__bikeLive = updateLive;
  window.__bikeControl = function (cmd) {
    if (!map) return;
    if (cmd === 'overview') {
      following = false;
      fitOverview();
    } else if (cmd === 'follow') {
      following = true;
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
    map.on('dragstart', function (ev) {
      if (ev.originalEvent) {
        following = false;
        post({ t: 'tracking', following: false });
      }
    });
    map.on('style.load', function () {
      ensureSources();
      post({ t: 'ready' });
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
    style: offlineBase
      ? buildMapStyle(offlineBase)
      : { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': scheme.surface } }] },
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
      .bike-puck{width:76px;height:76px;display:flex;align-items:center;justify-content:center;pointer-events:none;position:relative}
      .heading-cone{position:absolute;top:-10px;left:50%;width:54px;height:44px;transform:translateX(-50%);background:radial-gradient(ellipse at 50% 100%, ${scheme.primary}99 0%, ${scheme.primary}28 55%, transparent 80%);clip-path:polygon(50% 100%, 4% 0%, 96% 0%)}
      .bike-arrow{width:34px;height:34px;border-radius:50%;background:${scheme.primary};border:3px solid #fff;box-shadow:0 4px 14px #000a;position:relative}
      .bike-arrow:after{content:'';position:absolute;left:50%;top:-12px;transform:translateX(-50%);border-left:8px solid transparent;border-right:8px solid transparent;border-bottom:13px solid ${scheme.primary}}
      .dest-pin{width:30px;height:30px;border-radius:50%;background:#F5C400;border:3px solid #101413;color:#101413;font:800 14px system-ui;display:flex;align-items:center;justify-content:center;box-shadow:0 3px 10px #0008}
      .dest-pin.walk-dest{background:#10B981;color:#052e20}
      .step-halo{width:22px;height:22px;border-radius:50%;background:#ffffff30;border:3px solid #fff;box-shadow:0 0 0 6px ${scheme.primary}55}
      .lm-pin{background:#18211ef0;color:#eef7f3;border:1.5px solid #22c55eaa;border-radius:999px;padding:3px 9px;font:700 11px system-ui;white-space:nowrap;box-shadow:0 2px 8px #0008;transform:translateY(-6px)}
    </style></head><body><div id="map"></div>`,
    `<script>window.__BIKE_NAV__=${payload};</script>`,
    `<script>${runtime()}</script></body></html>`,
  ].join('');
}
