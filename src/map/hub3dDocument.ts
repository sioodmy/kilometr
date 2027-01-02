/**
 * Samowystarczalny dokument HTML dla pełnoekranowego widoku 3D węzła przesiadkowego.
 * Działa w 100% offline bez zewnętrznych bibliotek: natywny WebGL 1.0 z automatycznym
 * fallbackiem Canvas 2D na słabszych urządzeniach bez wsparcia WebGL.
 */

import type { Strings } from '../i18n';
import type { Hub3DStop } from '../services/hub3d';
import type { LegMode } from '../types/models';

export function formatHub3DStop(
  stop: Hub3DStop,
  strings: Strings,
  target?: { mode?: LegMode; line?: string; platformLabel?: string },
) {
  const modes = stop.modes;
  const inferredMetro = modes.length === 0 && /^metro\b/i.test(stop.name) && stop.lines.some((line) => /^M[12]$/i.test(line));
  const mode = target?.mode ?? (
    modes.includes('subway') || modes.includes('metro') || inferredMetro ? 'subway'
      : modes.includes('tram') ? 'tram' : modes.includes('train') ? 'train' : 'bus'
  );
  const pole = stop.pole.trim();
  const platform = pole.match(/^(?:peron|platform|bahnsteig|платформа)\s+(\d{1,2})$/i);
  const bay = pole.match(/^(?:(?:[a-z]{1,4}|stanowisko)\s+)?(\d{1,2})[a-z]?$/i)
    ?? pole.match(/-\d{3}(\d{2})[a-z]?$/i)
    ?? stop.name.trim().match(/\s(\d{2})[a-z]?$/i);
  const rawNumber = (platform ?? bay)?.[1];
  const number = rawNumber == null ? undefined : String(Number(rawNumber));
  const full = mode === 'subway' ? strings.settings.modeSubway
    : number ? (platform || mode === 'train' ? strings.leg.platformPeron(number) : strings.leg.platformBay(number))
    : target?.platformLabel || undefined;
  return {
    mode,
    full,
    short: mode === 'subway' ? strings.settings.modeSubway : number,
    line: target?.line,
  };
}

export interface Hub3DThemeTokens {
  dark: boolean;
  surface: string;
  surfaceContainer: string;
  onSurface: string;
  onSurfaceVariant: string;
  primary: string;
  onPrimary: string;
  outlineVariant: string;
}

export interface Hub3DUserState {
  /** Pozycja użytkownika w lokalnych metrach modelu (X = wschód, Z = południe). */
  x: number;
  z: number;
  accuracyM: number;
  /** Azymut 0..360 stopni (0 = północ) lub null, gdy kompas nieskalibrowany. */
  headingDeg: number | null;
  coneDeg: number;
  quality: 'reliable' | 'coarse' | 'uncalibrated';
}

export type Hub3DOutMessage =
  | { t: 'ready' }
  | { t: 'loaded'; engine: 'webgl' | 'canvas2d' }
  | { t: 'stopTap'; key: string }
  | { t: 'compassManualOff' }
  | { t: 'error'; message: string };

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function buildHub3DDocument(theme: Hub3DThemeTokens, motionEnabled = true): string {
  const themeJson = safeInlineJson(theme);
  const bg = theme.surface;

  return `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<style>
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; user-select: none; -webkit-user-select: none; }
html, body {
  margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
  background: ${bg};
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  touch-action: none;
}
#c { position: fixed; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
#labels { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
.pin {
  position: absolute; transform: translate(-50%, -100%);
  pointer-events: auto; cursor: pointer;
  display: inline-flex; align-items: center; gap: 5px;
  min-height: 28px; padding: 3px 7px; border-radius: 9px;
  font-family: inherit; font-size: 12px; font-weight: 700; line-height: 1.2;
  white-space: nowrap;
  border: 1px solid ${theme.outlineVariant};
  color: ${theme.onSurface};
  background: ${theme.surfaceContainer};
  box-shadow: 0 2px 6px rgba(0,0,0,0.22);
}
.pin::before {
  content: ''; position: absolute; inset: -8px -8px;
}
.pin svg { width: 15px; height: 15px; flex: none; }
.pin.target {
  min-height: 36px; border-radius: 12px; padding: 5px 10px; gap: 7px;
  font-size: 13px; z-index: 40;
  color: ${theme.onPrimary}; background: ${theme.primary};
  border-color: ${theme.primary};
}
.pin.target::after {
  content: ''; position: absolute; top: calc(100% - 1px); left: calc(50% - 4px);
  border: 4px solid transparent; border-top-color: ${theme.primary}; pointer-events: none;
}
.pin.selected-other { z-index: 35; border-color: ${theme.primary}; }
.pin-line {
  padding: 2px 5px; border-radius: 5px; font-size: 11px;
  color: ${theme.primary}; background: ${theme.onPrimary};
}
.pin-title { max-width: 46vw; overflow: hidden; text-overflow: ellipsis; }
.pin:focus-visible { outline: 2px solid ${theme.onSurface}; outline-offset: 3px; }
.lm {
  position: absolute; transform: translate(-50%, -50%);
  padding: 3px 8px; border-radius: 8px;
  font-size: 10.5px; font-weight: 600; white-space: nowrap;
  pointer-events: none; z-index: 8;
  letter-spacing: 0.01em;
}
.lm.light { background: rgba(255,255,255,0.86); color: #1e293b; border: 1px solid rgba(15,23,42,0.10); }
.lm.dark { background: rgba(15,23,42,0.80); color: #e2e8f0; border: 1px solid rgba(148,163,184,0.20); }
.lm.station { background: rgba(146,64,14,0.92); color: #fff; border: none; }
.lm.mall { background: rgba(14,116,144,0.90); color: #fff; border: none; }
</style>
</head>
<body>
<canvas id="c"></canvas>
<div id="labels"></div>
<script>
(function() {
  var THEME = ${themeJson};
  var motionEnabled = ${motionEnabled} && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var pulseStart = 0;
  var targetPulse = 0;
  var stopLabels = {};
  var bridge = window.ReactNativeWebView;
  function send(msg) {
    try { if (bridge && bridge.postMessage) bridge.postMessage(JSON.stringify(msg)); } catch (e) {}
  }

  var canvas = document.getElementById('c');
  var labelsEl = document.getElementById('labels');
  var W = window.innerWidth || 360;
  var H = window.innerHeight || 640;
  var DPR = Math.min(window.devicePixelRatio || 1, 2);

  function hexToRgb01(hex, fb) {
    if (!hex || typeof hex !== 'string') return fb;
    var m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return fb;
    var n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  var BG_RGB = hexToRgb01(THEME.surface, THEME.dark ? [0.06, 0.08, 0.12] : [0.95, 0.96, 0.98]);

  // --- Matematyka macierzy 4x4 (kolumnowo, zgodna z WebGL) ---
  function mat4Mul(a, b) {
    var o = new Float32Array(16);
    for (var c = 0; c < 4; c++) {
      var b0 = b[c*4], b1 = b[c*4+1], b2 = b[c*4+2], b3 = b[c*4+3];
      o[c*4]   = a[0]*b0 + a[4]*b1 + a[8]*b2  + a[12]*b3;
      o[c*4+1] = a[1]*b0 + a[5]*b1 + a[9]*b2  + a[13]*b3;
      o[c*4+2] = a[2]*b0 + a[6]*b1 + a[10]*b2 + a[14]*b3;
      o[c*4+3] = a[3]*b0 + a[7]*b1 + a[11]*b2 + a[15]*b3;
    }
    return o;
  }
  function mat4Perspective(fovRad, aspect, near, far) {
    var f = 1 / Math.tan(fovRad * 0.5);
    var nf = 1 / (near - far);
    var o = new Float32Array(16);
    o[0] = f / aspect; o[5] = f; o[10] = (far + near) * nf; o[11] = -1; o[14] = 2 * far * near * nf;
    return o;
  }
  function mat4LookAt(ex, ey, ez, tx, ty, tz) {
    var zx = ex - tx, zy = ey - ty, zz = ez - tz;
    var zl = Math.hypot(zx, zy, zz) || 1; zx /= zl; zy /= zl; zz /= zl;
    var xx = zz, xy = 0, xz = -zx;
    var xl = Math.hypot(xx, xy, xz) || 1; xx /= xl; xz /= xl;
    var yx = zy*xz - zz*xy, yy = zz*xx - zx*xz, yz = zx*xy - zy*xx;
    var o = new Float32Array(16);
    o[0] = xx; o[1] = yx; o[2] = zx; o[3] = 0;
    o[4] = xy; o[5] = yy; o[6] = zy; o[7] = 0;
    o[8] = xz; o[9] = yz; o[10] = zz; o[11] = 0;
    o[12] = -(xx*ex + xy*ey + xz*ez);
    o[13] = -(yx*ex + yy*ey + yz*ez);
    o[14] = -(zx*ex + zy*ey + zz*ez);
    o[15] = 1;
    return o;
  }
  function projectPoint(vp, x, y, z) {
    var cx = vp[0]*x + vp[4]*y + vp[8]*z + vp[12];
    var cy = vp[1]*x + vp[5]*y + vp[9]*z + vp[13];
    var cz = vp[2]*x + vp[6]*y + vp[10]*z + vp[14];
    var cw = vp[3]*x + vp[7]*y + vp[11]*z + vp[15];
    if (cw <= 0.1) return null;
    var ndcX = cx / cw, ndcY = cy / cw, ndcZ = cz / cw;
    if (ndcZ < -1 || ndcZ > 1.05) return null;
    return { x: (ndcX * 0.5 + 0.5) * W, y: (0.5 - ndcY * 0.5) * H, depth: cw };
  }

  // --- Parser binarnego GLB v2 ---
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }
  var guideSegs = { tram: [], road: [], plat: [] };

  function pushGuideSegs(bucket, pos, idx, minLen) {
    var count = idx ? idx.length : pos.length / 3;
    for (var t = 0; t + 2 < count; t += 3) {
      var i0 = idx ? idx[t] : t;
      var i1 = idx ? idx[t + 1] : t + 1;
      var i2 = idx ? idx[t + 2] : t + 2;
      var verts = [i0, i1, i2];
      for (var e = 0; e < 3; e++) {
        var a = verts[e] * 3;
        var b = verts[(e + 1) % 3] * 3;
        var ax = pos[a], az = pos[a + 2];
        var bx = pos[b], bz = pos[b + 2];
        var len = Math.hypot(bx - ax, bz - az);
        if (len < minLen) continue;
        bucket.push(ax, az, bx, bz, (bx - ax) / len, (bz - az) / len);
      }
    }
  }

  // Wyrównuje wektor kierunku do krawędzi torowiska/peronu/jezdni z modelu GLB,
  // a dla przybliżonych wektorów z manifestu ukrywa strzałki niemal prostopadłe.
  function alignStopDir(stop, rawDir, exact) {
    if (!stop || !rawDir || rawDir.length !== 2) return null;
    var rLen = Math.hypot(rawDir[0], rawDir[1]);
    if (!rLen || !isFinite(rLen)) return null;
    var rx = rawDir[0] / rLen, rz = rawDir[1] / rLen;

    var isTram = false;
    if (stop.modes) {
      for (var m = 0; m < stop.modes.length; m++) {
        if (stop.modes[m] === 'tram') { isTram = true; break; }
      }
    }
    var pools = isTram
      ? [guideSegs.tram.concat(guideSegs.plat), guideSegs.road]
      : [guideSegs.plat.concat(guideSegs.road), guideSegs.tram];
    var pool = pools[0].length ? pools[0] : pools[1];
    if (!pool.length) return [rx, rz];

    var near = [];
    var minD = Infinity;
    for (var i = 0; i < pool.length; i += 6) {
      var ax = pool[i], az = pool[i + 1], bx = pool[i + 2], bz = pool[i + 3];
      var vx = bx - ax, vz = bz - az;
      var len2 = vx * vx + vz * vz;
      var t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((stop.x - ax) * vx + (stop.z - az) * vz) / len2)) : 0;
      var d = Math.hypot(stop.x - (ax + t * vx), stop.z - (az + t * vz));
      if (d <= 14) {
        if (d < minD) minD = d;
        near.push(d, pool[i + 4], pool[i + 5]);
      }
    }
    if (!near.length) return [rx, rz];

    var band = Math.min(14, minD + 5);
    var bestAbs = -1, bestDot = 0, bestDx = 0, bestDz = 0;
    for (var j = 0; j < near.length; j += 3) {
      if (near[j] > band) continue;
      var dx = near[j + 1], dz = near[j + 2];
      var dot = rx * dx + rz * dz;
      var absDot = Math.abs(dot);
      if (absDot > bestAbs) {
        bestAbs = absDot; bestDot = dot; bestDx = dx; bestDz = dz;
      }
    }
    if (exact) {
      if (bestAbs < 0.76) return [rx, rz];
      var sExact = bestDot >= 0 ? 1 : -1;
      return [sExact * bestDx, sExact * bestDz];
    }
    if (bestAbs < 0.45) return null;
    var sign = bestDot >= 0 ? 1 : -1;
    return [sign * bestDx, sign * bestDz];
  }

  function parseGlb(bytes) {
    guideSegs = { tram: [], road: [], plat: [] };
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== 0x46546C67) throw new Error('Invalid GLB header');
    var jsonLen = dv.getUint32(12, true);
    var jsonStr = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
    var gltf = JSON.parse(jsonStr);
    var binOff = 20 + jsonLen;
    var binLen = dv.getUint32(binOff, true);
    var binStart = binOff + 8;
    var binBuf = bytes.buffer.slice(bytes.byteOffset + binStart, bytes.byteOffset + binStart + binLen);

    function readAcc(idx) {
      var acc = gltf.accessors[idx];
      var bv = gltf.bufferViews[acc.bufferView];
      var off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
      var comps = acc.type === 'VEC3' ? 3 : acc.type === 'VEC2' ? 2 : 1;
      var cnt = acc.count * comps;
      if (acc.componentType === 5126) return new Float32Array(binBuf, off, cnt);
      if (acc.componentType === 5125) return new Uint32Array(binBuf, off, cnt);
      if (acc.componentType === 5123) return new Uint16Array(binBuf, off, cnt);
      return new Uint8Array(binBuf, off, cnt);
    }

    var parts = [];
    for (var m = 0; m < (gltf.meshes || []).length; m++) {
      var mesh = gltf.meshes[m];
      for (var p = 0; p < mesh.primitives.length; p++) {
        var prim = mesh.primitives[p];
        var mat = (gltf.materials && gltf.materials[prim.material]) || {};
        var name = mat.name || '';
        var pbr = mat.pbrMetallicRoughness || {};
        var col = (pbr.baseColorFactor || [0.7, 0.72, 0.76, 1]).slice();
        var isGlass = name === 'GlassCanopy' || mat.alphaMode === 'BLEND' || col[3] < 0.95;

        // Dopasowanie tonacji podłoża i budynków do ciemnego motywu aplikacji
        if (THEME.dark) {
          if (name === 'ContextWall') col = [0.24, 0.28, 0.36, 1];
          else if (name === 'ContextRoof') col = [0.30, 0.35, 0.44, 1];
          else if (name === 'RoadMajor') col = [0.16, 0.19, 0.25, 1];
          else if (name === 'RoadMinor') col = [0.20, 0.23, 0.30, 1];
          else if (name === 'Green') col = [0.14, 0.26, 0.21, 1];
          else if (name === 'Platform') col = [0.34, 0.38, 0.46, 1];
          else if (name === 'GlassCanopy') col = [0.55, 0.74, 0.94, 0.24];
        }

        var pos = readAcc(prim.attributes.POSITION);
        var norm = prim.attributes.NORMAL !== undefined ? readAcc(prim.attributes.NORMAL) : null;
        var idx = prim.indices !== undefined ? readAcc(prim.indices) : null;
        if (name === 'TramTrack') pushGuideSegs(guideSegs.tram, pos, idx, 8);
        else if (name === 'RoadMajor' || name === 'RoadMinor') pushGuideSegs(guideSegs.road, pos, idx, 8);
        else if (name === 'Platform') pushGuideSegs(guideSegs.plat, pos, idx, 12);
        parts.push({ name: name, pos: pos, norm: norm, idx: idx, col: col, isGlass: isGlass });
      }
    }
    return parts;
  }

  // --- Dynamiczna geometria nakładek (pierścień przystanku, strzałka, pozycja GPS, stożek kompasu) ---
  function buildRingVerts(cx, cz, rIn, rOut, y, segs) {
    var out = [];
    for (var i = 0; i < segs; i++) {
      var a0 = (i / segs) * Math.PI * 2;
      var a1 = ((i + 1) / segs) * Math.PI * 2;
      var c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      out.push(
        cx + c0 * rIn, y, cz + s0 * rIn,
        cx + c0 * rOut, y, cz + s0 * rOut,
        cx + c1 * rOut, y, cz + s1 * rOut,
        cx + c0 * rIn, y, cz + s0 * rIn,
        cx + c1 * rOut, y, cz + s1 * rOut,
        cx + c1 * rIn, y, cz + s1 * rIn
      );
    }
    return new Float32Array(out);
  }
  function buildDiskVerts(cx, cz, r, y, segs) {
    var out = [];
    for (var i = 0; i < segs; i++) {
      var a0 = (i / segs) * Math.PI * 2;
      var a1 = ((i + 1) / segs) * Math.PI * 2;
      out.push(
        cx, y, cz,
        cx + Math.cos(a0) * r, y, cz + Math.sin(a0) * r,
        cx + Math.cos(a1) * r, y, cz + Math.sin(a1) * r
      );
    }
    return new Float32Array(out);
  }
  function buildConeVerts(cx, cz, radius, headingDeg, coneDeg, y) {
    var segs = 20;
    var hRad = (headingDeg * Math.PI) / 180;
    var half = ((coneDeg * 0.5) * Math.PI) / 180;
    var out = [];
    for (var i = 0; i < segs; i++) {
      var a0 = hRad - half + (i / segs) * (half * 2);
      var a1 = hRad - half + ((i + 1) / segs) * (half * 2);
      out.push(
        cx, y, cz,
        cx + Math.sin(a0) * radius, y, cz - Math.cos(a0) * radius,
        cx + Math.sin(a1) * radius, y, cz - Math.cos(a1) * radius
      );
    }
    return new Float32Array(out);
  }
  function buildArrowVerts(cx, cz, dx, dz, y) {
    var len = Math.hypot(dx, dz) || 1;
    var ux = dx / len, uz = dz / len;
    var px = -uz, pz = ux;
    var s0 = 4.2, s1 = 15.5, s2 = 21.5, hw = 1.6, aw = 4.2;
    var p0x = cx + ux*s0, p0z = cz + uz*s0;
    var p1x = cx + ux*s1, p1z = cz + uz*s1;
    var p2x = cx + ux*s2, p2z = cz + uz*s2;
    return new Float32Array([
      p0x - px*hw, y, p0z - pz*hw, p1x - px*hw, y, p1z - pz*hw, p1x + px*hw, y, p1z + pz*hw,
      p0x - px*hw, y, p0z - pz*hw, p1x + px*hw, y, p1z + pz*hw, p0x + px*hw, y, p0z + pz*hw,
      p1x - px*aw, y, p1z - pz*aw, p2x, y, p2z, p1x + px*aw, y, p1z + pz*aw
    ]);
  }

  // --- Inicjalizacja WebGL 1.0 z fallbackiem Canvas 2D ---
  var gl = null;
  var ctx2d = null;
  var useWebGL = false;
  try {
    gl = canvas.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'default' })
      || canvas.getContext('experimental-webgl', { antialias: true, alpha: false });
    if (gl) useWebGL = true;
  } catch (e) { gl = null; }
  if (!useWebGL) {
    ctx2d = canvas.getContext('2d');
  }

  var glProg = null, glOverlayProg = null;
  var glParts = [];
  var glDynBuf = null;
  var swTris = [], swGlassTris = [], swDiskRadius = 380;

  if (useWebGL) {
    var vsSrc = 'attribute vec3 aPos; attribute vec3 aNorm; uniform mat4 uVP; varying vec3 vNorm; varying float vY; varying float vR;'
      + 'void main(){ gl_Position = uVP * vec4(aPos, 1.0); vNorm = aNorm; vY = aPos.y; vR = length(aPos.xz); }';
    var fsSrc = 'precision mediump float; uniform vec4 uColor; uniform vec3 uBg; uniform float uFogStart; uniform float uFogEnd; uniform float uDark;'
      + 'varying vec3 vNorm; varying float vY; varying float vR;'
      + 'void main(){ vec3 n = normalize(vNorm);'
      + '  float sun = max(dot(n, normalize(vec3(0.45, 0.84, 0.30))), 0.0);'
      + '  float fill = max(dot(n, normalize(vec3(-0.6, 0.4, -0.5))), 0.0);'
      + '  float hemi = 0.5 + 0.5 * n.y;'
      + '  float ao = 0.86 + 0.14 * smoothstep(0.0, 3.2, vY);'
      + '  float lit = mix(0.56, 0.44, uDark) + hemi * 0.18 + sun * 0.42 + fill * 0.10;'
      + '  vec3 c = uColor.rgb * lit * ao;'
      + '  float fog = smoothstep(uFogStart, uFogEnd, vR);'
      + '  c = mix(c, uBg, fog * 0.92);'
      + '  gl_FragColor = vec4(c, uColor.a * (1.0 - fog * 0.85)); }';
    var ovVs = 'attribute vec3 aPos; uniform mat4 uVP; void main(){ gl_Position = uVP * vec4(aPos, 1.0); }';
    var ovFs = 'precision mediump float; uniform vec4 uColor; void main(){ gl_FragColor = uColor; }';

    function compile(type, src) {
      var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      return s;
    }
    function link(vs, fs) {
      var p = gl.createProgram(); gl.attachShader(p, compile(gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p); return p;
    }
    glProg = link(vsSrc, fsSrc);
    glOverlayProg = link(ovVs, ovFs);
    glDynBuf = gl.createBuffer();
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
  }

  function resize() {
    W = window.innerWidth || 360;
    H = window.innerHeight || 640;
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    if (useWebGL) gl.viewport(0, 0, canvas.width, canvas.height);
    dirty = true;
  }
  window.addEventListener('resize', resize);
  resize();

  // --- Stan sceny i kamery ---
  var hub = null;
  var targetStopKey = null;
  var selectedStopKey = null;
  var userState = null;
  var compassDeg = null;
  var compassFollow = false;
  var stopEls = new Map();
  var lmEls = [];

  var cam = { tx: 0, ty: 4, tz: 0, yaw: -0.46, pitch: 0.78, dist: 320 };
  var goal = null;
  var velYaw = 0, velPitch = 0;
  var dirty = true;
  var lastDrawMs = 0;
  var activeTouch = false;

  function stopMetroLine(s) {
    if (!s || !s.lines) return null;
    var hasM1 = false, hasM2 = false;
    for (var i = 0; i < s.lines.length; i++) {
      var l = String(s.lines[i] || '').toUpperCase();
      if (l === 'M1') hasM1 = true;
      else if (l === 'M2') hasM2 = true;
    }
    if (hasM1 && hasM2) return 'BOTH';
    if (hasM1) return 'M1';
    if (hasM2) return 'M2';
    return null;
  }
  function isSubwayStop(s) {
    return !!(s && s.modes && (s.modes.indexOf('subway') >= 0 || s.modes.indexOf('metro') >= 0));
  }
  function stopColorHex(s) {
    if (isSubwayStop(s)) {
      var ml = stopMetroLine(s);
      if (ml === 'M1') return '#0051A2';
      if (ml === 'M2') return '#D61F26';
      return '#4F46E5';
    }
    if (s.modes && s.modes.length > 1) return '#6d28d9';
    return s.modes && s.modes[0] === 'tram' ? '#1d4ed8' : '#c2410c';
  }
  function stopColorRgb01(s) {
    if (isSubwayStop(s)) {
      var ml = stopMetroLine(s);
      if (ml === 'M1') return [0.0, 0.32, 0.64];
      if (ml === 'M2') return [0.84, 0.12, 0.15];
      return [0.31, 0.27, 0.90];
    }
    if (s.modes && s.modes.length > 1) return [0.43, 0.16, 0.85];
    return s.modes && s.modes[0] === 'tram' ? [0.11, 0.31, 0.85] : [0.76, 0.25, 0.05];
  }
  function stopIcon(mode) {
    var rail = 'M6 15V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zm2 2-3 4m11-4 3 4M6 10h12M9 14h.01M15 14h.01';
    var path = {
      bus: 'M5 17h14V7H5zm2 0v3m10-3v3M5 11h14M8 14h.01M16 14h.01M7 7V5h10v2',
      tram: 'M6 17h12V6H6zm2 0-3 4m11-4 3 4M6 10h12M9 14h.01M15 14h.01M9 3h6m-3 0v3M7 19h10',
      train: rail,
      subway: rail,
    };
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    var glyph = document.createElementNS(ns, 'path');
    glyph.setAttribute('d', path[mode] || path.bus);
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '2');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    glyph.setAttribute('fill', 'none');
    svg.appendChild(glyph);
    return svg;
  }

  function clampTarget() {
    var lim = swDiskRadius * 0.72;
    var r = Math.hypot(cam.tx, cam.tz);
    if (r > lim) { cam.tx *= lim / r; cam.tz *= lim / r; }
  }

  function focusOnStop(stop, instant) {
    if (!stop || !hub) return;
    var baseDist = Math.min(310, Math.max(185, (hub.camera && hub.camera.dist ? hub.camera.dist * 0.56 : 240)));
    var next = {
      tx: stop.x, ty: 4, tz: stop.z,
      yaw: compassFollow && userState && userState.headingDeg != null ? (-userState.headingDeg * Math.PI / 180) : (hub.camera ? hub.camera.yaw : -0.46),
      pitch: 0.78,
      dist: baseDist
    };
    if (instant) {
      cam = next; goal = null;
    } else {
      goal = next;
    }
    dirty = true;
  }

  function focusOnUser() {
    if (!userState) return;
    var tgt = hub && hub.stops ? hub.stops.find(function(s){ return s.key === targetStopKey; }) : null;
    var mx = userState.x, mz = userState.z, dist = 210;
    if (tgt) {
      var d = Math.hypot(tgt.x - userState.x, tgt.z - userState.z);
      if (d < 220) {
        mx = (userState.x + tgt.x) * 0.5;
        mz = (userState.z + tgt.z) * 0.5;
        dist = Math.max(190, Math.min(380, d * 2.1 + 120));
      }
    }
    goal = { tx: mx, ty: 4, tz: mz, yaw: cam.yaw, pitch: 0.80, dist: dist };
    dirty = true;
  }

  function buildDomLabels() {
    labelsEl.innerHTML = '';
    stopEls.clear();
    lmEls = [];
    if (!hub) return;

    // Maksymalnie 4 najważniejsze punkty orientacyjne
    var lms = (hub.landmarks || []).slice(0, 4);
    for (var i = 0; i < lms.length; i++) {
      var l = lms[i];
      var el = document.createElement('div');
      var cls = 'lm ' + (THEME.dark ? 'dark' : 'light');
      if (l.kind === 'station' || l.kind === 'mall') cls = 'lm ' + l.kind;
      el.className = cls;
      el.textContent = l.name;
      labelsEl.appendChild(el);
      lmEls.push({ el: el, data: l });
    }

    for (var j = 0; j < (hub.stops || []).length; j++) {
      (function(s) {
        var el = document.createElement('button');
        el.type = 'button';
        el.className = 'pin';
        var label = Object.prototype.hasOwnProperty.call(stopLabels, s.key) ? stopLabels[s.key] : {};
        var target = s.key === targetStopKey;
        el.appendChild(stopIcon(label.mode));
        var title = target ? (label.full || s.name) : label.short;
        if (title) {
          var titleEl = document.createElement('span');
          titleEl.className = 'pin-title';
          titleEl.textContent = title;
          el.appendChild(titleEl);
        }
        if (target && label.line) {
          var lineEl = document.createElement('span');
          lineEl.className = 'pin-line';
          lineEl.textContent = label.line;
          el.appendChild(lineEl);
        }
        el.setAttribute('aria-label', [s.name, label.full, label.line].filter(Boolean).join(', '));
        el.addEventListener('click', function(ev) {
          ev.stopPropagation();
          selectedStopKey = s.key;
          refreshPinClasses();
          focusOnStop(s, false);
          send({ t: 'stopTap', key: s.key });
        });
        labelsEl.appendChild(el);
        stopEls.set(s.key, { el: el, data: s });
      })(hub.stops[j]);
    }
    refreshPinClasses();
    stopEls.forEach(function(entry) {
      entry.width = entry.el.offsetWidth + 8;
      entry.height = entry.el.offsetHeight + 8;
    });
  }

  function refreshPinClasses() {
    stopEls.forEach(function(entry, key) {
      var cls = 'pin';
      if (key === targetStopKey) cls += ' target';
      else if (key === selectedStopKey) cls += ' selected-other';
      entry.el.className = cls;
    });
    dirty = true;
  }

  function uploadGlParts(parts) {
    if (useWebGL) {
      for (var i = 0; i < glParts.length; i++) {
        gl.deleteBuffer(glParts[i].vbo);
        if (glParts[i].nbo) gl.deleteBuffer(glParts[i].nbo);
        if (glParts[i].ibo) gl.deleteBuffer(glParts[i].ibo);
      }
      glParts = [];
      var maxR = 260;
      for (var p = 0; p < parts.length; p++) {
        var part = parts[p];
        var pos = part.pos;
        var norm = part.norm;
        var idx = part.idx;
        var drawPos, drawNorm;

        // Gdy brak normalnych lub indeksy Uint32 w WebGL1 bez OES_element_index_uint, rozwijamy płaskie trójkąty
        var needExpand = !norm || (idx && idx instanceof Uint32Array);
        if (needExpand) {
          var count = idx ? idx.length : (pos.length / 3);
          drawPos = new Float32Array(count * 3);
          drawNorm = new Float32Array(count * 3);
          for (var t = 0; t < count; t += 3) {
            var i0 = idx ? idx[t] : t, i1 = idx ? idx[t+1] : t+1, i2 = idx ? idx[t+2] : t+2;
            var x0 = pos[i0*3], y0 = pos[i0*3+1], z0 = pos[i0*3+2];
            var x1 = pos[i1*3], y1 = pos[i1*3+1], z1 = pos[i1*3+2];
            var x2 = pos[i2*3], y2 = pos[i2*3+1], z2 = pos[i2*3+2];
            var r0 = Math.hypot(x0, z0); if (r0 > maxR) maxR = r0;
            drawPos[t*3]=x0; drawPos[t*3+1]=y0; drawPos[t*3+2]=z0;
            drawPos[t*3+3]=x1; drawPos[t*3+4]=y1; drawPos[t*3+5]=z1;
            drawPos[t*3+6]=x2; drawPos[t*3+7]=y2; drawPos[t*3+8]=z2;
            var ux = x1-x0, uy = y1-y0, uz = z1-z0;
            var vx = x2-x0, vy = y2-y0, vz = z2-z0;
            var nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
            var nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl; ny /= nl; nz /= nl;
            for (var k = 0; k < 3; k++) {
              drawNorm[(t+k)*3] = nx; drawNorm[(t+k)*3+1] = ny; drawNorm[(t+k)*3+2] = nz;
            }
          }
          var vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, drawPos, gl.STATIC_DRAW);
          var nbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nbo); gl.bufferData(gl.ARRAY_BUFFER, drawNorm, gl.STATIC_DRAW);
          glParts.push({ vbo: vbo, nbo: nbo, ibo: null, count: count, col: part.col, isGlass: part.isGlass, name: part.name });
        } else {
          for (var vi = 0; vi < pos.length; vi += 9) {
            var rr = Math.hypot(pos[vi], pos[vi+2]); if (rr > maxR) maxR = rr;
          }
          var vbo2 = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo2); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
          var nbo2 = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, nbo2); gl.bufferData(gl.ARRAY_BUFFER, norm, gl.STATIC_DRAW);
          var ibo2 = null, cnt2 = pos.length / 3;
          if (idx) {
            ibo2 = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo2); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
            cnt2 = idx.length;
          }
          glParts.push({ vbo: vbo2, nbo: nbo2, ibo: ibo2, count: cnt2, col: part.col, isGlass: part.isGlass, name: part.name });
        }
      }
      swDiskRadius = Math.max(240, maxR + 24);
    } else {
      // Fallback Canvas 2D
      swTris = []; swGlassTris = [];
      var maxR2 = 240;
      var order = { Green: 1, RoadMinor: 2, RoadMajor: 3, RailTrack: 4, Platform: 5, PlatformEdge: 6, TramBed: 7, TramTrack: 8 };
      for (var q = 0; q < parts.length; q++) {
        var pt = parts[q];
        var pp = pt.pos, ii = pt.idx;
        var c = pt.col;
        var flat = Boolean(order[pt.name]);
        var ord = order[pt.name] || 20;
        var nIdx = ii ? ii.length : (pp.length / 3);
        for (var u = 0; u < nIdx; u += 3) {
          var a = ii ? ii[u] : u, b = ii ? ii[u+1] : u+1, d = ii ? ii[u+2] : u+2;
          var ax = pp[a*3], ay = pp[a*3+1], az = pp[a*3+2];
          var bx = pp[b*3], by = pp[b*3+1], bz = pp[b*3+2];
          var cx = pp[d*3], cy = pp[d*3+1], cz = pp[d*3+2];
          var rr2 = Math.hypot(ax, az); if (rr2 > maxR2) maxR2 = rr2;
          var ux2 = bx-ax, uy2 = by-ay, uz2 = bz-az;
          var vx2 = cx-ax, vy2 = cy-ay, vz2 = cz-az;
          var nx2 = uy2*vz2 - uz2*vy2, ny2 = uz2*vx2 - ux2*vz2, nz2 = ux2*vy2 - uy2*vx2;
          var nl2 = Math.hypot(nx2, ny2, nz2) || 1;
          nx2 /= nl2; ny2 /= nl2; nz2 /= nl2;
          var sun2 = Math.max(0, nx2*0.45 + ny2*0.84 + nz2*0.30);
          var lit2 = (THEME.dark ? 0.50 : 0.62) + sun2 * 0.40;
          var rr = Math.min(255, Math.round(c[0]*255*lit2));
          var gg = Math.min(255, Math.round(c[1]*255*lit2));
          var bb = Math.min(255, Math.round(c[2]*255*lit2));
          var tri = {
            ax: ax, ay: ay, az: az, bx: bx, by: by, bz: bz, cx: cx, cy: cy, cz: cz,
            mx: (ax+bx+cx)/3, my: (ay+by+cy)/3, mz: (az+bz+cz)/3,
            flat: flat, ord: ord, alpha: c[3], fill: 'rgb(' + rr + ',' + gg + ',' + bb + ')'
          };
          if (pt.isGlass) swGlassTris.push(tri); else swTris.push(tri);
        }
      }
      swDiskRadius = Math.max(240, maxR2 + 24);
    }
  }

  function drawOverlayWebGL(vp, verts, rgba, mode) {
    if (!verts || !verts.length) return;
    gl.useProgram(glOverlayProg);
    var locVP = gl.getUniformLocation(glOverlayProg, 'uVP');
    var locCol = gl.getUniformLocation(glOverlayProg, 'uColor');
    var locPos = gl.getAttribLocation(glOverlayProg, 'aPos');
    gl.uniformMatrix4fv(locVP, false, vp);
    gl.uniform4f(locCol, rgba[0], rgba[1], rgba[2], rgba[3]);
    gl.bindBuffer(gl.ARRAY_BUFFER, glDynBuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(mode || gl.TRIANGLES, 0, verts.length / 3);
  }

  function renderWebGL(vp) {
    gl.clearColor(BG_RGB[0], BG_RGB[1], BG_RGB[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(glProg);
    var locVP = gl.getUniformLocation(glProg, 'uVP');
    var locCol = gl.getUniformLocation(glProg, 'uColor');
    var locBg = gl.getUniformLocation(glProg, 'uBg');
    var locFS = gl.getUniformLocation(glProg, 'uFogStart');
    var locFE = gl.getUniformLocation(glProg, 'uFogEnd');
    var locDark = gl.getUniformLocation(glProg, 'uDark');
    var locPos = gl.getAttribLocation(glProg, 'aPos');
    var locNorm = gl.getAttribLocation(glProg, 'aNorm');

    gl.uniformMatrix4fv(locVP, false, vp);
    gl.uniform3f(locBg, BG_RGB[0], BG_RGB[1], BG_RGB[2]);
    gl.uniform1f(locFS, swDiskRadius * 0.72);
    gl.uniform1f(locFE, swDiskRadius * 1.04);
    gl.uniform1f(locDark, THEME.dark ? 1.0 : 0.0);

    // 1. Bryły nieprzezroczyste
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    for (var i = 0; i < glParts.length; i++) {
      var pt = glParts[i];
      if (pt.isGlass) continue;
      // Elementy płaskie bez cull face dla bezpieczeństwa orientacji
      if (pt.name === 'TramTrack' || pt.name === 'TramBed' || pt.name === 'Platform' || pt.name === 'PlatformEdge' || pt.name === 'RoadMajor' || pt.name === 'RoadMinor' || pt.name === 'Green' || pt.name === 'RailTrack') {
        gl.disable(gl.CULL_FACE);
      } else {
        gl.enable(gl.CULL_FACE);
      }
      gl.uniform4f(locCol, pt.col[0], pt.col[1], pt.col[2], pt.col[3]);
      gl.bindBuffer(gl.ARRAY_BUFFER, pt.vbo);
      gl.enableVertexAttribArray(locPos);
      gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, pt.nbo);
      gl.enableVertexAttribArray(locNorm);
      gl.vertexAttribPointer(locNorm, 3, gl.FLOAT, false, 0, 0);
      if (pt.ibo) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, pt.ibo);
        gl.drawElements(gl.TRIANGLES, pt.count, gl.UNSIGNED_SHORT, 0);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, pt.count);
      }
    }

    // 2. Nakładki na peronach/jezdni (przystanek docelowy + strzałka + GPS + stożek kompasu)
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);

    if (hub && hub.stops) {
      var activeKey = selectedStopKey || targetStopKey;
      for (var sIdx = 0; sIdx < hub.stops.length; sIdx++) {
        var st = hub.stops[sIdx];
        var isActive = st.key === targetStopKey || st.key === activeKey;
        var target = st.key === targetStopKey;
        var col = target ? hexToRgb01(THEME.primary, stopColorRgb01(st)) : stopColorRgb01(st);
        if (isActive) {
          if (target) {
            var inner = 3.8 + targetPulse * 3.2;
            drawOverlayWebGL(vp, buildRingVerts(st.x, st.z, inner, inner + 1.3, 1.45, 28),
              [col[0], col[1], col[2], 0.52 - targetPulse * 0.32]);
          }
          drawOverlayWebGL(vp, buildDiskVerts(st.x, st.z, 3.4, 1.55, 22), [1, 1, 1, 0.96]);
          drawOverlayWebGL(vp, buildDiskVerts(st.x, st.z, 2.3, 1.62, 20), [col[0], col[1], col[2], 1.0]);
          if (st.dir) {
            drawOverlayWebGL(vp, buildArrowVerts(st.x, st.z, st.dir[0], st.dir[1], 1.50), [col[0], col[1], col[2], 0.94]);
          }
        } else {
          drawOverlayWebGL(vp, buildDiskVerts(st.x, st.z, 2.0, 1.35, 14), [col[0], col[1], col[2], 0.58]);
        }
      }
    }

    // Pozycja użytkownika GPS + stożek kompasu (tylko gdy w obszarze węzła)
    if (userState) {
      var accR = Math.max(4.5, Math.min(34, userState.accuracyM || 10));
      var uCol = THEME.dark ? [0.38, 0.65, 0.98] : [0.15, 0.39, 0.92];
      drawOverlayWebGL(vp, buildDiskVerts(userState.x, userState.z, accR, 1.32, 32), [uCol[0], uCol[1], uCol[2], 0.14]);
      drawOverlayWebGL(vp, buildRingVerts(userState.x, userState.z, accR - 0.55, accR, 1.36, 32), [uCol[0], uCol[1], uCol[2], 0.36]);
      if (userState.headingDeg != null) {
        var coneAlpha = userState.quality === 'reliable' ? 0.34 : 0.19;
        var coneLen = userState.quality === 'reliable' ? 28 : 22;
        drawOverlayWebGL(vp, buildConeVerts(userState.x, userState.z, coneLen, userState.headingDeg, userState.coneDeg || 48, 1.48), [uCol[0], uCol[1], uCol[2], coneAlpha]);
      }
      drawOverlayWebGL(vp, buildDiskVerts(userState.x, userState.z, 4.0, 1.80, 24), [1, 1, 1, 1]);
      drawOverlayWebGL(vp, buildDiskVerts(userState.x, userState.z, 2.8, 1.88, 22), [uCol[0], uCol[1], uCol[2], 1]);
    }

    // 3. Półprzezroczyste zadaszenia (np. Rondo Reagana) na końcu z depthMask(false)
    gl.useProgram(glProg);
    for (var g = 0; g < glParts.length; g++) {
      var gp = glParts[g];
      if (!gp.isGlass) continue;
      gl.uniform4f(locCol, gp.col[0], gp.col[1], gp.col[2], gp.col[3]);
      gl.bindBuffer(gl.ARRAY_BUFFER, gp.vbo);
      gl.enableVertexAttribArray(locPos);
      gl.vertexAttribPointer(locPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, gp.nbo);
      gl.enableVertexAttribArray(locNorm);
      gl.vertexAttribPointer(locNorm, 3, gl.FLOAT, false, 0, 0);
      if (gp.ibo) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gp.ibo);
        gl.drawElements(gl.TRIANGLES, gp.count, gl.UNSIGNED_SHORT, 0);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, gp.count);
      }
    }
    gl.depthMask(true);
  }

  function renderCanvas2D(vp, ex, ey, ez) {
    ctx2d.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx2d.fillStyle = THEME.surface;
    ctx2d.fillRect(0, 0, W, H);

    var flats = [], solids = [];
    for (var i = 0; i < swTris.length; i++) {
      var t = swTris[i];
      var pa = projectPoint(vp, t.ax, t.ay, t.az);
      var pb = projectPoint(vp, t.bx, t.by, t.bz);
      var pc = projectPoint(vp, t.cx, t.cy, t.cz);
      if (!pa || !pb || !pc) continue;
      var dx = t.mx - ex, dy = t.my - ey, dz = t.mz - ez;
      var item = { pa: pa, pb: pb, pc: pc, fill: t.fill, ord: t.ord, d2: dx*dx + dy*dy + dz*dz, a: t.alpha };
      if (t.flat) flats.push(item); else solids.push(item);
    }
    flats.sort(function(a, b) { return a.ord - b.ord || b.d2 - a.d2; });
    solids.sort(function(a, b) { return b.d2 - a.d2; });

    function drawList(list) {
      for (var k = 0; k < list.length; k++) {
        var tr = list[k];
        ctx2d.fillStyle = tr.fill;
        ctx2d.beginPath();
        ctx2d.moveTo(tr.pa.x, tr.pa.y);
        ctx2d.lineTo(tr.pb.x, tr.pb.y);
        ctx2d.lineTo(tr.pc.x, tr.pc.y);
        ctx2d.closePath();
        ctx2d.fill();
      }
    }
    drawList(flats);
    drawList(solids);

    // Przystanki i GPS w 2D fallback
    if (hub && hub.stops) {
      var activeKey = selectedStopKey || targetStopKey;
      for (var sIdx = 0; sIdx < hub.stops.length; sIdx++) {
        var st = hub.stops[sIdx];
        var p = projectPoint(vp, st.x, 1.5, st.z);
        if (!p) continue;
        var target = st.key === targetStopKey;
        var col = target ? THEME.primary : stopColorHex(st);
        if (target) {
          ctx2d.save();
          ctx2d.globalAlpha = 0.68 - targetPulse * 0.42;
          ctx2d.strokeStyle = col;
          ctx2d.lineWidth = 2;
          ctx2d.beginPath();
          ctx2d.ellipse(p.x, p.y, 11 + targetPulse * 10, 7 + targetPulse * 6, 0, 0, Math.PI * 2);
          ctx2d.stroke();
          ctx2d.restore();
        }
        var isActive = st.key === targetStopKey || st.key === activeKey;
        if (isActive && st.dir) {
          var pEnd = projectPoint(vp, st.x + st.dir[0] * 20, 1.5, st.z + st.dir[1] * 20);
          if (pEnd) {
            ctx2d.strokeStyle = col; ctx2d.lineWidth = 3.5; ctx2d.lineCap = 'round';
            ctx2d.beginPath(); ctx2d.moveTo(p.x, p.y); ctx2d.lineTo(pEnd.x, pEnd.y); ctx2d.stroke();
          }
        }
        ctx2d.beginPath();
        ctx2d.arc(p.x, p.y, isActive ? 7 : 4, 0, Math.PI * 2);
        ctx2d.fillStyle = isActive ? '#fff' : col;
        ctx2d.fill();
        if (isActive) {
          ctx2d.beginPath(); ctx2d.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
          ctx2d.fillStyle = col; ctx2d.fill();
        }
      }
    }
    if (userState) {
      var up = projectPoint(vp, userState.x, 1.8, userState.z);
      if (up) {
        if (userState.headingDeg != null) {
          var hRad = (userState.headingDeg * Math.PI) / 180;
          var half = ((userState.coneDeg || 48) * 0.5 * Math.PI) / 180;
          var cL = projectPoint(vp, userState.x + Math.sin(hRad - half) * 26, 1.6, userState.z - Math.cos(hRad - half) * 26);
          var cR = projectPoint(vp, userState.x + Math.sin(hRad + half) * 26, 1.6, userState.z - Math.cos(hRad + half) * 26);
          if (cL && cR) {
            ctx2d.fillStyle = userState.quality === 'reliable' ? 'rgba(37,99,235,0.32)' : 'rgba(37,99,235,0.18)';
            ctx2d.beginPath(); ctx2d.moveTo(up.x, up.y); ctx2d.lineTo(cL.x, cL.y); ctx2d.lineTo(cR.x, cR.y); ctx2d.closePath(); ctx2d.fill();
          }
        }
        ctx2d.beginPath(); ctx2d.arc(up.x, up.y, 8, 0, Math.PI * 2); ctx2d.fillStyle = '#fff'; ctx2d.fill();
        ctx2d.beginPath(); ctx2d.arc(up.x, up.y, 5.5, 0, Math.PI * 2); ctx2d.fillStyle = '#2563eb'; ctx2d.fill();
      }
    }

    if (swGlassTris.length) {
      ctx2d.save();
      for (var g = 0; g < swGlassTris.length; g++) {
        var gt = swGlassTris[g];
        var ga = projectPoint(vp, gt.ax, gt.ay, gt.az);
        var gb = projectPoint(vp, gt.bx, gt.by, gt.bz);
        var gc = projectPoint(vp, gt.cx, gt.cy, gt.cz);
        if (!ga || !gb || !gc) continue;
        ctx2d.globalAlpha = gt.alpha;
        ctx2d.fillStyle = gt.fill;
        ctx2d.beginPath(); ctx2d.moveTo(ga.x, ga.y); ctx2d.lineTo(gb.x, gb.y); ctx2d.lineTo(gc.x, gc.y); ctx2d.closePath(); ctx2d.fill();
      }
      ctx2d.restore();
    }
  }

  function updateDomLabels(vp) {
    var occupied = [];
    function overlaps(x, y, w, h) {
      for (var i = 0; i < occupied.length; i++) {
        var o = occupied[i];
        if (Math.abs(x - o.x) < (w + o.w) * 0.5 && Math.abs(y - o.y) < (h + o.h) * 0.5) return true;
      }
      return false;
    }

    // 1. Najpierw priorytetowy przystanek docelowy i wybrany
    var activeKey = selectedStopKey || targetStopKey;
    var priorityStops = [];
    var otherStops = [];
    stopEls.forEach(function(entry, key) {
      if (key === targetStopKey || key === activeKey) priorityStops.push(entry);
      else otherStops.push(entry);
    });

    function placePin(entry, forceVisible) {
      var p = projectPoint(vp, entry.data.x, 7.5, entry.data.z);
      if (!p || p.x < 18 || p.x > W - 18 || p.y < 60 || p.y > H - 140) {
        entry.el.style.display = 'none';
        return;
      }
      var estW = Math.min(entry.width, W);
      var estH = entry.height;
      var x = Math.max(estW / 2, Math.min(W - estW / 2, p.x));
      if (!forceVisible && overlaps(x, p.y - estH * 0.5, estW, estH)) {
        entry.el.style.display = 'none';
        return;
      }
      entry.el.style.display = 'inline-flex';
      entry.el.style.left = x.toFixed(1) + 'px';
      entry.el.style.top = (p.y - 6).toFixed(1) + 'px';
      occupied.push({ x: x, y: p.y - estH * 0.5, w: estW, h: estH });
    }

    for (var i = 0; i < priorityStops.length; i++) placePin(priorityStops[i], true);
    for (var j = 0; j < otherStops.length; j++) placePin(otherStops[j], false);

    // 2. Punkty orientacyjne tylko tam, gdzie nie nachodzą na przystanki
    for (var k = 0; k < lmEls.length; k++) {
      var lm = lmEls[k];
      var lp = projectPoint(vp, lm.data.x, (lm.data.y || 14) + 5, lm.data.z);
      if (!lp || lp.x < 40 || lp.x > W - 40 || lp.y < 68 || lp.y > H - 155) {
        lm.el.style.display = 'none';
        continue;
      }
      var lw = Math.min(150, lm.data.name.length * 6.5 + 18);
      if (overlaps(lp.x, lp.y, lw, 24)) {
        lm.el.style.display = 'none';
        continue;
      }
      lm.el.style.display = 'block';
      lm.el.style.left = lp.x.toFixed(1) + 'px';
      lm.el.style.top = lp.y.toFixed(1) + 'px';
      occupied.push({ x: lp.x, y: lp.y, w: lw, h: 24 });
    }
  }

  // --- Gesty dotykowe (1 palec: obrót 360 + pochylenie, 2 palce: pinch-zoom + pan) ---
  var touches = {};
  var lastDist = 0, lastMidX = 0, lastMidY = 0;
  var lastSingleX = 0, lastSingleY = 0;

  function breakCompassIfActive() {
    if (compassFollow) {
      compassFollow = false;
      send({ t: 'compassManualOff' });
    }
  }

  canvas.addEventListener('touchstart', function(e) {
    e.preventDefault();
    activeTouch = true;
    goal = null;
    velYaw = 0; velPitch = 0;
    for (var i = 0; i < e.changedTouches.length; i++) {
      var t = e.changedTouches[i];
      touches[t.identifier] = { x: t.clientX, y: t.clientY };
    }
    var ids = Object.keys(touches);
    if (ids.length === 1) {
      lastSingleX = touches[ids[0]].x;
      lastSingleY = touches[ids[0]].y;
    } else if (ids.length >= 2) {
      var a = touches[ids[0]], b = touches[ids[1]];
      lastDist = Math.hypot(b.x - a.x, b.y - a.y);
      lastMidX = (a.x + b.x) * 0.5;
      lastMidY = (a.y + b.y) * 0.5;
    }
    dirty = true;
  }, { passive: false });

  canvas.addEventListener('touchmove', function(e) {
    e.preventDefault();
    for (var i = 0; i < e.changedTouches.length; i++) {
      var t = e.changedTouches[i];
      if (touches[t.identifier]) touches[t.identifier] = { x: t.clientX, y: t.clientY };
    }
    var ids = Object.keys(touches);
    if (ids.length === 1) {
      var p = touches[ids[0]];
      var dx = p.x - lastSingleX, dy = p.y - lastSingleY;
      lastSingleX = p.x; lastSingleY = p.y;
      if (Math.abs(dx) > 1.5) breakCompassIfActive();
      var dYaw = -dx * 0.0075;
      var dPitch = dy * 0.006;
      cam.yaw += dYaw;
      cam.pitch = Math.max(0.38, Math.min(1.38, cam.pitch + dPitch));
      velYaw = dYaw * 0.65;
      velPitch = dPitch * 0.45;
      dirty = true;
    } else if (ids.length >= 2) {
      var a = touches[ids[0]], b = touches[ids[1]];
      var dist = Math.hypot(b.x - a.x, b.y - a.y);
      var midX = (a.x + b.x) * 0.5, midY = (a.y + b.y) * 0.5;
      if (lastDist > 10 && dist > 10) {
        cam.dist = Math.max(95, Math.min(880, cam.dist * (lastDist / dist)));
      }
      var panX = midX - lastMidX, panY = midY - lastMidY;
      var scale = cam.dist * 0.00145;
      var cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
      cam.tx -= (panX * cy + panY * sy) * scale;
      cam.tz -= (-panX * sy + panY * cy) * scale;
      clampTarget();
      lastDist = dist; lastMidX = midX; lastMidY = midY;
      dirty = true;
    }
  }, { passive: false });

  function onTouchEnd(e) {
    for (var i = 0; i < e.changedTouches.length; i++) delete touches[e.changedTouches[i].identifier];
    var ids = Object.keys(touches);
    if (ids.length === 1) {
      lastSingleX = touches[ids[0]].x;
      lastSingleY = touches[ids[0]].y;
      velYaw = 0; velPitch = 0;
    } else if (ids.length === 0) {
      activeTouch = false;
    }
  }
  canvas.addEventListener('touchend', onTouchEnd, { passive: true });
  canvas.addEventListener('touchcancel', onTouchEnd, { passive: true });

  // Obsługa myszy do testów podglądu desktopowego
  var mouseDown = false, mx0 = 0, my0 = 0;
  canvas.addEventListener('mousedown', function(e) { mouseDown = true; goal = null; mx0 = e.clientX; my0 = e.clientY; });
  window.addEventListener('mousemove', function(e) {
    if (!mouseDown) return;
    var dx = e.clientX - mx0, dy = e.clientY - my0; mx0 = e.clientX; my0 = e.clientY;
    breakCompassIfActive();
    cam.yaw -= dx * 0.007;
    cam.pitch = Math.max(0.38, Math.min(1.38, cam.pitch + dy * 0.006));
    dirty = true;
  });
  window.addEventListener('mouseup', function() { mouseDown = false; });
  canvas.addEventListener('wheel', function(e) {
    e.preventDefault();
    cam.dist = Math.max(95, Math.min(880, cam.dist * (e.deltaY > 0 ? 1.12 : 0.89)));
    dirty = true;
  }, { passive: false });

  // --- Pętla renderowania oszczędzająca baterię ---
  function tick(now) {
    requestAnimationFrame(tick);
    if (!hub) return;

    var moving = activeTouch || mouseDown;
    if (goal) {
      moving = true;
      var k = 0.16;
      cam.tx += (goal.tx - cam.tx) * k;
      cam.ty += (goal.ty - cam.ty) * k;
      cam.tz += (goal.tz - cam.tz) * k;
      cam.pitch += (goal.pitch - cam.pitch) * k;
      cam.dist += (goal.dist - cam.dist) * k;
      var dyaw = Math.atan2(Math.sin(goal.yaw - cam.yaw), Math.cos(goal.yaw - cam.yaw));
      cam.yaw += dyaw * k;
      if (Math.abs(goal.tx - cam.tx) < 0.2 && Math.abs(goal.tz - cam.tz) < 0.2 && Math.abs(goal.dist - cam.dist) < 0.5 && Math.abs(dyaw) < 0.004) {
        cam = goal; goal = null;
      }
      dirty = true;
    } else if (!activeTouch && (Math.abs(velYaw) > 0.0005 || Math.abs(velPitch) > 0.0005)) {
      moving = true;
      cam.yaw += velYaw;
      cam.pitch = Math.max(0.38, Math.min(1.38, cam.pitch + velPitch));
      velYaw *= 0.88; velPitch *= 0.85;
      dirty = true;
    }

    var activeCompassDeg = compassDeg != null ? compassDeg : (userState && userState.headingDeg != null ? userState.headingDeg : null);
    if (compassFollow && activeCompassDeg != null && !activeTouch) {
      var wantYaw = -(activeCompassDeg * Math.PI) / 180;
      var diff = Math.atan2(Math.sin(wantYaw - cam.yaw), Math.cos(wantYaw - cam.yaw));
      if (Math.abs(diff) > 0.005) {
        cam.yaw += diff * 0.16;
        moving = true;
        dirty = true;
      }
    }

    var elapsed = now - pulseStart;
    var pulsing = motionEnabled && targetStopKey && elapsed < 4800;
    var nextPulse = pulsing ? 0.5 - 0.5 * Math.cos(elapsed * Math.PI / 800) : 0;
    if (!dirty && !moving && (pulsing ? now - lastDrawMs < 55 : targetPulse === nextPulse)) return;
    targetPulse = nextPulse;
    lastDrawMs = now;
    dirty = false;

    var ex = cam.tx + Math.sin(cam.yaw) * Math.cos(cam.pitch) * cam.dist;
    var ey = cam.ty + Math.sin(cam.pitch) * cam.dist;
    var ez = cam.tz + Math.cos(cam.yaw) * Math.cos(cam.pitch) * cam.dist;
    var proj = mat4Perspective(42 * Math.PI / 180, W / Math.max(1, H), 4, 2800);
    var view = mat4LookAt(ex, ey, ez, cam.tx, cam.ty, cam.tz);
    var vp = mat4Mul(proj, view);

    if (useWebGL) renderWebGL(vp);
    else if (ctx2d) renderCanvas2D(vp, ex, ey, ez);
    updateDomLabels(vp);
  }
  requestAnimationFrame(tick);

  // --- API wywoływane z aplikacji przez evaluate() ---
  window.__hub3dLoad = function(payload) {
    try {
      hub = payload.hub;
      stopLabels = payload.stopLabels || {};
      pulseStart = performance.now();
      targetStopKey = payload.targetStopKey || (hub.stops && hub.stops[0] ? hub.stops[0].key : null);
      selectedStopKey = targetStopKey;
      var parts = parseGlb(b64ToBytes(payload.glbBase64));
      uploadGlParts(parts);
      if (hub && hub.stops) {
        for (var si = 0; si < hub.stops.length; si++) {
          var stItem = hub.stops[si];
          var isTargetOverride = stItem.key === targetStopKey && payload.targetDir;
          stItem.dir = isTargetOverride
            ? alignStopDir(stItem, payload.targetDir, true)
            : alignStopDir(stItem, stItem.dir, false);
        }
      }
      buildDomLabels();
      var tgt = hub.stops && hub.stops.find(function(s) { return s.key === targetStopKey; });
      if (tgt) focusOnStop(tgt, true);
      else if (hub.camera) {
        cam = { tx: hub.camera.target[0], ty: hub.camera.target[1], tz: hub.camera.target[2], yaw: hub.camera.yaw, pitch: hub.camera.pitch, dist: hub.camera.dist };
      }
      dirty = true;
      send({ t: 'loaded', engine: useWebGL ? 'webgl' : 'canvas2d' });
    } catch (err) {
      send({ t: 'error', message: String(err && err.message ? err.message : err) });
    }
  };

  window.__hub3dUser = function(next) {
    userState = next || null;
    dirty = true;
  };

  window.__hub3dHeading = function(deg) {
    compassDeg = typeof deg === 'number' && isFinite(deg) ? deg : null;
    if (compassFollow) dirty = true;
  };

  window.__hub3dSetDir = function(stopKey, dir) {
    if (!hub || !hub.stops || !stopKey || !dir) return;
    for (var i = 0; i < hub.stops.length; i++) {
      if (hub.stops[i].key === stopKey) {
        hub.stops[i].dir = alignStopDir(hub.stops[i], dir, true);
        dirty = true;
        break;
      }
    }
  };

  window.__hub3dControl = function(cmd) {
    if (!cmd) return;
    if (cmd.action === 'focusStop') {
      selectedStopKey = targetStopKey;
      refreshPinClasses();
      var tgt = hub && hub.stops && hub.stops.find(function(s) { return s.key === targetStopKey; });
      if (tgt) focusOnStop(tgt, false);
    } else if (cmd.action === 'focusUser') {
      focusOnUser();
    } else if (cmd.action === 'compass') {
      compassFollow = Boolean(cmd.enabled);
      dirty = true;
    }
  };

  send({ t: 'ready' });
})();
</script>
</body>
</html>`;
}
