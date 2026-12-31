import type { BikeBrunnel, BikeCoord, BikeRoadKind } from './types';

const TILE_ZOOM = 14;
const EXTENT = 4096;
const TILE_COUNT = 1 << TILE_ZOOM;

type MvtVal = string | number | boolean | null;

interface RawSeg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  weight: number;
  layer: number;
  brunnel: BikeBrunnel;
  oneway: number;
  roadKind: BikeRoadKind;
  unpaved: boolean;
  dismount: boolean;
  major: boolean;
  designated: boolean;
  isConnector: boolean;
  p1End: boolean;
  p2End: boolean;
}

interface NamedWay {
  name: string;
  roadKind: BikeRoadKind;
  pts: [number, number][];
}

interface ParsedBikeTile {
  tx: number;
  ty: number;
  segs: RawSeg[];
  trams: [number, number, number, number][];
  names: NamedWay[];
  pois: Array<{ name: string; class: string; subclass: string; rank: number; gx: number; gy: number }>;
  waters: Array<{ name: string; gx: number; gy: number }>;
  parks: Array<{ name: string; gx: number; gy: number }>;
}

const USEFUL_POI_CLASSES = new Set([
  'fuel', 'grocery', 'shop', 'fast_food', 'cafe', 'restaurant', 'pharmacy', 'hospital',
  'place_of_worship', 'park', 'railway', 'bus', 'museum', 'theatre', 'cinema', 'library',
  'college', 'school', 'stadium', 'town_hall', 'post', 'bank', 'lodging', 'attraction',
  'monument', 'castle', 'garden', 'zoo',
]);

const USEFUL_POI_SUBCLASSES = new Set([
  'fuel', 'supermarket', 'convenience', 'mall', 'department_store', 'pharmacy',
  'chemist', 'station', 'subway', 'tram_stop', 'church', 'cathedral', 'park', 'university',
  'cinema', 'theatre', 'museum', 'hotel', 'fast_food', 'cafe', 'restaurant', 'hospital',
  'post_office', 'stadium', 'marketplace',
]);

const textDecoder = new TextDecoder();

export function latLonToGlobalGrid(lat: number, lon: number): [number, number] {
  const total = TILE_COUNT * EXTENT;
  const gx = ((lon + 180) / 360) * total;
  const rad = (lat * Math.PI) / 180;
  const gy = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) * 0.5) * total;
  return [Math.round(gx), Math.round(gy)];
}

export function tilesForCorridor(waypoints: readonly BikeCoord[]): [number, number][] {
  const map = new Map<string, [number, number]>();
  const padLat = 0.0045;
  const padLon = 0.0072;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const cosLat = Math.cos(((a[0] + b[0]) * Math.PI) / 360);
    const dist = Math.hypot((b[0] - a[0]) * 111320, (b[1] - a[1]) * 111320 * cosLat);
    const steps = Math.max(1, Math.min(36, Math.ceil(dist / 500)));
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      const lat = a[0] + (b[0] - a[0]) * f;
      const lon = a[1] + (b[1] - a[1]) * f;
      const x0 = Math.floor((((lon - padLon) + 180) / 360) * TILE_COUNT);
      const x1 = Math.floor((((lon + padLon) + 180) / 360) * TILE_COUNT);
      const yFromLat = (la: number) => {
        const r = (la * Math.PI) / 180;
        return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) * 0.5) * TILE_COUNT);
      };
      const y0 = yFromLat(lat + padLat);
      const y1 = yFromLat(lat - padLat);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          map.set(`${x}/${y}`, [x, y]);
        }
      }
    }
  }
  return Array.from(map.values());
}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [val, pos];
    shift += 7;
    if (shift > 53) break;
  }
  return [val, pos];
}

function skipField(buf: Uint8Array, wire: number, pos: number): number {
  if (wire === 0) return readVarint(buf, pos)[1];
  if (wire === 1) return pos + 8;
  if (wire === 2) {
    const [len, p2] = readVarint(buf, pos);
    return p2 + len;
  }
  if (wire === 5) return pos + 4;
  return buf.length;
}

function unzigzag32(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

function parseMvtValue(buf: Uint8Array): MvtVal {
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const [len, p2] = readVarint(buf, pos);
      return textDecoder.decode(buf.subarray(p2, p2 + len));
    }
    if ((field === 4 || field === 5) && wire === 0) {
      return readVarint(buf, pos)[0];
    }
    if (field === 6 && wire === 0) {
      const [v] = readVarint(buf, pos);
      return unzigzag32(v);
    }
    if (field === 7 && wire === 0) {
      return readVarint(buf, pos)[0] !== 0;
    }
    pos = skipField(buf, wire, pos);
  }
  return null;
}

function classifyRoadKind(cls: string, sub: string, bike: string): BikeRoadKind {
  if (sub === 'cycleway' || bike === 'designated') return 'cycleway';
  if (cls === 'path') {
    if (sub === 'steps') return 'steps';
    if (sub === 'crossing') return 'crossing';
    if (sub === 'pedestrian') return 'pedestrian';
    if (sub === 'living_street') return 'living_street';
    if (sub === 'platform') return 'platform';
    return 'path';
  }
  if (cls === 'platform') return 'platform';
  if (cls === 'living_street') return 'living_street';
  if (cls === 'pedestrian' || cls === 'footway') return 'pedestrian';
  if (cls === 'minor' || cls === 'residential' || cls === 'unclassified') return 'residential';
  if (cls === 'tertiary' || cls === 'tertiary_link') return 'tertiary';
  if (cls === 'secondary' || cls === 'secondary_link') return 'secondary';
  if (cls === 'primary' || cls === 'primary_link') return 'primary';
  if (cls === 'service') return 'service';
  if (cls === 'track') return 'track';
  return 'unknown';
}

function classifyBikeSeg(
  cls: string,
  sub: string,
  bike: string,
  foot: string,
  access: string,
  service: string,
  surface: string,
  brunnel: string,
  ramp: boolean,
): {
  weight: number;
  roadKind: BikeRoadKind;
  unpaved: boolean;
  dismount: boolean;
  major: boolean;
  designated: boolean;
  isConnector: boolean;
} | null {
  if (cls.endsWith('_construction')) return null;
  if (
    cls === 'rail' || cls === 'transit' || cls === 'motorway' || cls === 'motorway_link' ||
    cls === 'trunk' || cls === 'trunk_link' || cls === 'aerialway' || cls === 'ferry' ||
    cls === 'pier' || cls === 'bridge' || cls === 'raceway' || cls === 'busway'
  ) {
    return null;
  }
  if (bike === 'no' || bike === 'private') return null;
  const bikeOk = bike === 'designated' || bike === 'yes' || bike === 'permissive' || bike === 'official';
  if ((access === 'no' || access === 'private' || access === 'customers' || access === 'delivery' || access === 'military') && !bikeOk) {
    return null;
  }
  if ((service === 'driveway' || service === 'emergency_access') && !bikeOk) return null;

  const unpaved = surface === 'unpaved';
  const designated = sub === 'cycleway' || bike === 'designated';
  const roadKind = classifyRoadKind(cls, sub, bike);
  const isConnector =
    ramp || Boolean(brunnel) || sub === 'cycleway' || sub === 'crossing' || sub === 'footway' || sub === 'pedestrian' || sub === 'steps';

  let weight = 1.15;
  let major = false;
  let dismount = false;
  switch (roadKind) {
    case 'cycleway': weight = 0.72; break;
    case 'living_street': weight = 0.86; break;
    case 'residential': weight = 0.93; break;
    case 'crossing': weight = 0.98; break;
    case 'path': weight = bikeOk ? 0.82 : sub === 'footway' ? 1.26 : 1.04; break;
    case 'pedestrian': weight = bikeOk ? 0.92 : 1.32; break;
    case 'service': weight = service === 'parking_aisle' ? 1.36 : 1.04; break;
    case 'tertiary': weight = 1.06; major = true; break;
    case 'secondary': weight = 1.28; major = true; break;
    case 'primary': weight = 1.54; major = true; break;
    case 'track': weight = 1.22; break;
    case 'steps': weight = ramp ? 3.2 : 18.0; dismount = true; break;
    default:
      if ((foot === 'no' || foot === 'private') && !bikeOk) return null;
      weight = 1.15;
  }
  if (bike === 'dismount') {
    dismount = true;
    weight += 0.9;
  }
  if (unpaved) weight += 0.32;
  return { weight, roadKind, unpaved, dismount, major, designated, isConnector };
}

function splitSegmentsOnIntersections(raw: RawSeg[]): RawSeg[] {
  if (raw.length < 2) return raw;
  const splits: Array<Array<[number, number, number]>> = raw.map(() => []);
  const grid = new Map<number, number[]>();
  const CELL = 128;

  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    const x0 = Math.floor(Math.min(s.x1, s.x2) / CELL);
    const x1 = Math.floor(Math.max(s.x1, s.x2) / CELL);
    const y0 = Math.floor(Math.min(s.y1, s.y2) / CELL);
    const y1 = Math.floor(Math.max(s.y1, s.y2) / CELL);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = (cx & 0xffff) | ((cy & 0xffff) << 16);
        let arr = grid.get(key);
        if (!arr) {
          arr = [];
          grid.set(key, arr);
        }
        arr.push(i);
      }
    }
  }

  for (const bucket of grid.values()) {
    if (bucket.length < 2 || bucket.length > 96) continue;
    for (let bi = 0; bi < bucket.length; bi++) {
      const i = bucket[bi];
      const a = raw[i];
      const adx = a.x2 - a.x1;
      const ady = a.y2 - a.y1;
      const alenSq = adx * adx + ady * ady;
      if (alenSq < 4) continue;
      for (let bj = bi + 1; bj < bucket.length; bj++) {
        const j = bucket[bj];
        const b = raw[j];
        if (Math.max(a.x1, a.x2) + 4 < Math.min(b.x1, b.x2) || Math.min(a.x1, a.x2) - 4 > Math.max(b.x1, b.x2)) continue;
        if (Math.max(a.y1, a.y2) + 4 < Math.min(b.y1, b.y2) || Math.min(a.y1, a.y2) - 4 > Math.max(b.y1, b.y2)) continue;
        const bdx = b.x2 - b.x1;
        const bdy = b.y2 - b.y1;
        const blenSq = bdx * bdx + bdy * bdy;
        if (blenSq < 4) continue;
        const sameLevel = a.layer === b.layer && a.brunnel === b.brunnel;

        if (sameLevel) {
          const denom = adx * bdy - ady * bdx;
          if (Math.abs(denom) > 1e-6) {
            const ox = b.x1 - a.x1;
            const oy = b.y1 - a.y1;
            const t = (ox * bdy - oy * bdx) / denom;
            const u = (ox * ady - oy * adx) / denom;
            if (t > 0.01 && t < 0.99 && u > 0.01 && u < 0.99) {
              const ix = Math.round(a.x1 + t * adx);
              const iy = Math.round(a.y1 + t * ady);
              splits[i].push([t, ix, iy]);
              splits[j].push([u, ix, iy]);
            }
          }
        }

        if (sameLevel || a.isConnector || b.isConnector) {
          for (const [px, py] of [[b.x1, b.y1], [b.x2, b.y2]] as const) {
            const t = ((px - a.x1) * adx + (py - a.y1) * ady) / alenSq;
            if (t > 0.01 && t < 0.99) {
              const cx = a.x1 + t * adx;
              const cy = a.y1 + t * ady;
              if ((px - cx) ** 2 + (py - cy) ** 2 <= 9) splits[i].push([t, px, py]);
            }
          }
          for (const [px, py] of [[a.x1, a.y1], [a.x2, a.y2]] as const) {
            const u = ((px - b.x1) * bdx + (py - b.y1) * bdy) / blenSq;
            if (u > 0.01 && u < 0.99) {
              const cx = b.x1 + u * bdx;
              const cy = b.y1 + u * bdy;
              if ((px - cx) ** 2 + (py - cy) ** 2 <= 9) splits[j].push([u, px, py]);
            }
          }
        }
      }
    }
  }

  const out: RawSeg[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    if (splits[i].length === 0) {
      out.push(s);
      continue;
    }
    const pts: Array<[number, number, number]> = [[0, s.x1, s.y1], ...splits[i], [1, s.x2, s.y2]];
    pts.sort((p, q) => p[0] - q[0]);
    for (let k = 0; k < pts.length - 1; k++) {
      const [, x1, y1] = pts[k];
      const [, x2, y2] = pts[k + 1];
      if (x1 === x2 && y1 === y2) continue;
      out.push({
        ...s,
        x1,
        y1,
        x2,
        y2,
        p1End: k === 0 && s.p1End,
        p2End: k === pts.length - 2 && s.p2End,
      });
    }
  }
  return out;
}

export function parseMvtTileForBike(tx: number, ty: number, bytes: Uint8Array): ParsedBikeTile {
  const rawSegs: RawSeg[] = [];
  const trams: [number, number, number, number][] = [];
  const names: NamedWay[] = [];
  const pois: ParsedBikeTile['pois'] = [];
  const waters: ParsedBikeTile['waters'] = [];
  const parks: ParsedBikeTile['parks'] = [];

  const baseGx = tx * EXTENT;
  const baseGy = ty * EXTENT;
  let pos = 0;

  while (pos < bytes.length) {
    const [tag, p1] = readVarint(bytes, pos);
    pos = p1;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field !== 3 || wire !== 2) {
      pos = skipField(bytes, wire, pos);
      continue;
    }
    const [len, p2] = readVarint(bytes, pos);
    const layerBuf = bytes.subarray(p2, p2 + len);
    pos = p2 + len;

    let layerName = '';
    let extent = EXTENT;
    const keys: string[] = [];
    const vals: MvtVal[] = [];
    const feats: Uint8Array[] = [];
    let lp = 0;
    while (lp < layerBuf.length) {
      const [ltag, lp1] = readVarint(layerBuf, lp);
      lp = lp1;
      const lf = ltag >>> 3;
      const lw = ltag & 7;
      if (lf === 1 && lw === 2) {
        const [sl, lp2] = readVarint(layerBuf, lp);
        layerName = textDecoder.decode(layerBuf.subarray(lp2, lp2 + sl));
        lp = lp2 + sl;
      } else if (lf === 2 && lw === 2) {
        const [sl, lp2] = readVarint(layerBuf, lp);
        feats.push(layerBuf.subarray(lp2, lp2 + sl));
        lp = lp2 + sl;
      } else if (lf === 3 && lw === 2) {
        const [sl, lp2] = readVarint(layerBuf, lp);
        keys.push(textDecoder.decode(layerBuf.subarray(lp2, lp2 + sl)));
        lp = lp2 + sl;
      } else if (lf === 4 && lw === 2) {
        const [sl, lp2] = readVarint(layerBuf, lp);
        vals.push(parseMvtValue(layerBuf.subarray(lp2, lp2 + sl)));
        lp = lp2 + sl;
      } else if (lf === 5 && lw === 0) {
        const [ext, lp2] = readVarint(layerBuf, lp);
        if (ext > 0) extent = ext;
        lp = lp2;
      } else {
        lp = skipField(layerBuf, lw, lp);
      }
    }

    if (
      layerName !== 'transportation' &&
      layerName !== 'transportation_name' &&
      layerName !== 'poi' &&
      layerName !== 'water_name' &&
      layerName !== 'park'
    ) {
      continue;
    }

    const toGlobal = (lx: number, ly: number): [number, number] =>
      extent === EXTENT
        ? [baseGx + lx, baseGy + ly]
        : [baseGx + Math.round((lx * EXTENT) / extent), baseGy + Math.round((ly * EXTENT) / extent)];

    for (const feat of feats) {
      let fp = 0;
      let gtype = 0;
      let tagsBuf: Uint8Array | null = null;
      let geomBuf: Uint8Array | null = null;
      while (fp < feat.length) {
        const [ftag, fp1] = readVarint(feat, fp);
        fp = fp1;
        const ff = ftag >>> 3;
        const fw = ftag & 7;
        if (ff === 3 && fw === 0) {
          const [gt, fp2] = readVarint(feat, fp);
          gtype = gt;
          fp = fp2;
        } else if (ff === 2 && fw === 2) {
          const [sl, fp2] = readVarint(feat, fp);
          tagsBuf = feat.subarray(fp2, fp2 + sl);
          fp = fp2 + sl;
        } else if (ff === 4 && fw === 2) {
          const [sl, fp2] = readVarint(feat, fp);
          geomBuf = feat.subarray(fp2, fp2 + sl);
          fp = fp2 + sl;
        } else {
          fp = skipField(feat, fw, fp);
        }
      }
      if (!geomBuf) continue;

      const tags: Record<string, MvtVal> = {};
      if (tagsBuf) {
        let tp = 0;
        while (tp < tagsBuf.length) {
          const [ki, tp1] = readVarint(tagsBuf, tp);
          const [vi, tp2] = readVarint(tagsBuf, tp1);
          tp = tp2;
          if (ki < keys.length && vi < vals.length) tags[keys[ki]] = vals[vi];
        }
      }

      const rings: [number, number][][] = [];
      let curRing: [number, number][] = [];
      let cx = 0;
      let cy = 0;
      let gp = 0;
      while (gp < geomBuf.length) {
        const [cmdInt, gp1] = readVarint(geomBuf, gp);
        gp = gp1;
        const cmd = cmdInt & 7;
        const count = cmdInt >>> 3;
        if (cmd === 1) {
          for (let c = 0; c < count; c++) {
            if (curRing.length > 0) rings.push(curRing);
            curRing = [];
            const [dx, gp2] = readVarint(geomBuf, gp);
            const [dy, gp3] = readVarint(geomBuf, gp2);
            gp = gp3;
            cx += unzigzag32(dx);
            cy += unzigzag32(dy);
            curRing.push(toGlobal(cx, cy));
          }
        } else if (cmd === 2) {
          for (let c = 0; c < count; c++) {
            const [dx, gp2] = readVarint(geomBuf, gp);
            const [dy, gp3] = readVarint(geomBuf, gp2);
            gp = gp3;
            cx += unzigzag32(dx);
            cy += unzigzag32(dy);
            curRing.push(toGlobal(cx, cy));
          }
        } else if (cmd === 7) {
          if (curRing.length > 0) curRing.push(curRing[0]);
        } else {
          break;
        }
      }
      if (curRing.length > 0) rings.push(curRing);
      if (rings.length === 0) continue;

      if (layerName === 'transportation') {
        const cls = String(tags.class ?? '');
        const sub = String(tags.subclass ?? '');
        if ((cls === 'transit' || cls === 'rail') && (sub === 'tram' || sub === 'light_rail') && gtype === 2) {
          for (const ring of rings) {
            for (let i = 0; i < ring.length - 1; i++) {
              trams.push([ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]]);
            }
          }
          continue;
        }
        if (gtype !== 2 && gtype !== 3) continue;
        const bike = String(tags.bicycle ?? '');
        const foot = String(tags.foot ?? '');
        const access = String(tags.access ?? '');
        const service = String(tags.service ?? '');
        const surface = String(tags.surface ?? '');
        const brunnelRaw = String(tags.brunnel ?? '');
        const brunnel: BikeBrunnel =
          brunnelRaw === 'bridge' ? 'bridge' : brunnelRaw === 'tunnel' ? 'tunnel' : 'surface';
        const layerVal = typeof tags.layer === 'number' ? Math.max(-10, Math.min(10, tags.layer)) : 0;
        const onewayRaw = tags.oneway;
        const onewayNum =
          typeof onewayRaw === 'number'
            ? onewayRaw > 0 ? 1 : onewayRaw < 0 ? -1 : 0
            : onewayRaw === true ? 1 : 0;
        const ramp = tags.ramp === true || (typeof tags.ramp === 'number' && tags.ramp !== 0);
        const info = classifyBikeSeg(cls, sub, bike, foot, access, service, surface, brunnelRaw, ramp);
        if (!info) continue;
        const oneway =
          info.roadKind === 'cycleway' ||
          info.roadKind === 'path' ||
          info.roadKind === 'pedestrian' ||
          info.roadKind === 'crossing'
            ? 0
            : onewayNum;
        for (const ring of rings) {
          for (let i = 0; i < ring.length - 1; i++) {
            const [x1, y1] = ring[i];
            const [x2, y2] = ring[i + 1];
            if (x1 === x2 && y1 === y2) continue;
            rawSegs.push({
              x1,
              y1,
              x2,
              y2,
              weight: info.weight,
              layer: layerVal,
              brunnel,
              oneway,
              roadKind: info.roadKind,
              unpaved: info.unpaved,
              dismount: info.dismount,
              major: info.major,
              designated: info.designated,
              isConnector: info.isConnector,
              p1End: i === 0,
              p2End: i === ring.length - 2,
            });
          }
        }
      } else {
        const name = String(tags['name:pl'] ?? tags.name ?? '').trim();
        if (!name) continue;
        const cls = String(tags.class ?? '');
        const sub = String(tags.subclass ?? '');
        if (layerName === 'transportation_name' && gtype === 2) {
          const rk = classifyRoadKind(cls, sub, '');
          for (const ring of rings) {
            if (ring.length >= 2) names.push({ name, roadKind: rk, pts: ring });
          }
        } else if (layerName === 'poi') {
          if (!USEFUL_POI_CLASSES.has(cls) && !USEFUL_POI_SUBCLASSES.has(sub)) continue;
          const pt = rings[0][0];
          const rank = typeof tags.rank === 'number' ? tags.rank : 100;
          pois.push({ name, class: cls, subclass: sub, rank, gx: pt[0], gy: pt[1] });
        } else if (layerName === 'water_name' || layerName === 'park') {
          const allPts = rings[0];
          let sx = 0;
          let sy = 0;
          for (const [x, y] of allPts) {
            sx += x;
            sy += y;
          }
          const spot = { name, gx: Math.round(sx / allPts.length), gy: Math.round(sy / allPts.length) };
          if (layerName === 'water_name') waters.push(spot);
          else parks.push(spot);
        }
      }
    }
  }

  return {
    tx,
    ty,
    segs: splitSegmentsOnIntersections(rawSegs),
    trams,
    names,
    pois,
    waters,
    parks,
  };
}
