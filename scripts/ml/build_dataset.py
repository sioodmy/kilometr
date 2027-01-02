"""Budowa bezwyciekowego zbioru snapshotow UT-Nowcast z 11 miast (easy-GTFS-RT).

Symuluje dokladny stan aplikacji Kilometr w chwili t:
- Kurs docelowy u nie ma GPS (usuniety z kontekstu + w trybach B/C maskujemy tez
  cala linie u lub 50% floty).
- Wirtualna pozycja i przebyte przystanki u wynikaja wylacznie ze statycznego
  rozkladu i zegara t (zero wycieku z obs_time kursu u).
- Wszystkie pojazdy kontekstowe v maja scisle przyczynowe obs_time <= t.
- Dolacza pogode (Open-Meteo), polskie swieta i komunikaty pasazerskie (<= t).
- Zapisuje tablice cech (Parquet) + tensor 16 najblizszych sasiadow (float16 .npy)
  pod trening GBDT i PyTorch Spatial-Attention na RTX 4060.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import glob
import gzip
import json
import math
import multiprocessing as mp
import os
import random
import time
import zipfile
from collections import defaultdict
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from features_common import (
    FEATURE_NAMES,
    MAX_NEIGHBORS,
    NEIGHBOR_DIM,
    bearing_rad,
    calendar_features,
    classify_announcement_text,
    classify_weather_severity,
    haversine_m,
    normalize_polish,
    polish_holidays_for_year,
)

WARSAW_TZ = ZoneInfo("Europe/Warsaw")
TRAM_ROUTE_TYPES = {"0", "900"}
BUS_ROUTE_TYPES = {"3", "11", "700", "800"}


def load_city_static_gtfs(raw_base: str, city: str) -> dict:
    gtfs_dir = os.path.join(raw_base, "gtfs-static", "trojmiasto" if city == "gdansk" else city)
    zips = sorted(glob.glob(os.path.join(gtfs_dir, "*.zip")))
    if city == "gdansk":
        zips = [z for z in zips if "gdansk" in os.path.basename(z)]

    route_mode: dict[str, int] = {}  # route_short_name_upper -> 1 (tram) / 0 (bus)
    route_id_to_mode: dict[str, int] = {}
    stop_id_coords: dict[str, tuple[float, float, str]] = {}
    stop_name_acc: dict[str, list[tuple[float, float]]] = defaultdict(list)
    stop_routes_by_name: dict[str, set[str]] = defaultdict(set)

    for zp in zips:
        with zipfile.ZipFile(zp) as zf:
            names = set(zf.namelist())
            local_route_key: dict[str, str] = {}
            if "routes.txt" in names:
                with zf.open("routes.txt") as rf:
                    for row in csv.DictReader(line.decode("utf-8-sig", "ignore") for line in rf):
                        rt = (row.get("route_type") or "").strip()
                        sn = (row.get("route_short_name") or "").strip().upper()
                        rid = (row.get("route_id") or "").strip()
                        if rt in TRAM_ROUTE_TYPES:
                            mode = 1
                        elif rt in BUS_ROUTE_TYPES:
                            mode = 0
                        else:
                            continue
                        if sn:
                            route_mode[sn] = mode
                        if rid:
                            route_id_to_mode[rid] = mode
                            local_route_key[rid] = f"{mode}:{sn or rid}"

            local_stop_norm: dict[str, str] = {}
            if "stops.txt" in names:
                with zf.open("stops.txt") as sf:
                    for row in csv.DictReader(line.decode("utf-8-sig", "ignore") for line in sf):
                        sid = (row.get("stop_id") or "").strip()
                        sname = normalize_polish(row.get("stop_name") or "")
                        try:
                            lat = float(row.get("stop_lat") or "")
                            lon = float(row.get("stop_lon") or "")
                        except ValueError:
                            continue
                        if not (math.isfinite(lat) and math.isfinite(lon)):
                            continue
                        if sid:
                            stop_id_coords[sid] = (lat, lon, sname)
                            local_stop_norm[sid] = sname
                        if sname:
                            stop_name_acc[sname].append((lat, lon))

            # Wylicz stop_degree (liczba roznych linii na przystanku) ze static GTFS.
            if "trips.txt" in names and "stop_times.txt" in names:
                trip_to_rkey: dict[str, str] = {}
                with zf.open("trips.txt") as tf:
                    for row in csv.DictReader(line.decode("utf-8-sig", "ignore") for line in tf):
                        tid = (row.get("trip_id") or "").strip()
                        rid = (row.get("route_id") or "").strip()
                        rk = local_route_key.get(rid)
                        if tid and rk:
                            trip_to_rkey[tid] = rk
                # Przelec po unikalnych parach (route_key, stop): jedna reprezentatywna trasa per route+direction wystarcza,
                # ale pelny odczyt stop_times z szybkim buforem jest dokladniejszy i trwa ~0.4s.
                seen_r_trip: set[str] = set()
                # Limitujemy do max 12 tripow na linie zeby nie mielic 5M wierszy dla Warszawy (pokrywa >99% wariantow).
                r_trip_cnt: dict[str, int] = defaultdict(int)
                keep_trips: dict[str, str] = {}
                for tid, rk in trip_to_rkey.items():
                    if r_trip_cnt[rk] < 24:
                        r_trip_cnt[rk] += 1
                        keep_trips[tid] = rk
                with zf.open("stop_times.txt") as stf:
                    reader = csv.reader(line.decode("utf-8-sig", "ignore") for line in stf)
                    hdr = next(reader, None)
                    if hdr and "trip_id" in hdr and "stop_id" in hdr:
                        ti = hdr.index("trip_id")
                        si = hdr.index("stop_id")
                        for row in reader:
                            if len(row) <= max(ti, si):
                                continue
                            rk = keep_trips.get(row[ti])
                            if rk is None:
                                continue
                            sn = local_stop_norm.get(row[si])
                            if sn:
                                stop_routes_by_name[sn].add(rk)

    stop_name_coords: dict[str, tuple[float, float]] = {}
    all_lats: list[float] = []
    all_lons: list[float] = []
    for sn, pts in stop_name_acc.items():
        mlat = sum(p[0] for p in pts) / len(pts)
        mlon = sum(p[1] for p in pts) / len(pts)
        stop_name_coords[sn] = (mlat, mlon)
        all_lats.append(mlat)
        all_lons.append(mlon)

    if all_lats:
        center_lat = float(np.median(all_lats))
        center_lon = float(np.median(all_lons))
        dists = [haversine_m(center_lat, center_lon, la, lo) / 1000.0 for la, lo in zip(all_lats, all_lons)]
        p90_radius_km = max(3.0, float(np.percentile(dists, 90)))
    else:
        center_lat, center_lon, p90_radius_km = 52.0, 19.0, 10.0

    stop_degree = {sn: len(rset) for sn, rset in stop_routes_by_name.items()}
    return {
        "route_mode": route_mode,
        "stop_id_coords": stop_id_coords,
        "stop_name_coords": stop_name_coords,
        "stop_degree": stop_degree,
        "center_lat": center_lat,
        "center_lon": center_lon,
        "p90_radius_km": p90_radius_km,
    }


def load_city_weather(raw_base: str, city: str) -> dict[int, tuple[float, float, float, float]]:
    """Zwraca mapa epoch_hour_utc -> (temp_c, precip_mm, snowfall_cm, weather_severity)."""
    wcity = "trojmiasto" if city == "gdansk" else city
    path = os.path.join(raw_base, "weather", f"{wcity}.csv.gz")
    out: dict[int, tuple[float, float, float, float]] = {}
    if not os.path.exists(path):
        return out
    with gzip.open(path, "rt", errors="ignore") as f:
        for row in csv.DictReader(f):
            try:
                ep = int(row["epoch_sec"])
                temp_c = float(row["temp_c"] or 0.0)
                precip = max(0.0, float(row["precip_mm"] or 0.0))
                snow = max(0.0, float(row["snowfall_cm"] or 0.0))
                wcode = int(float(row["weather_code"] or 0))
            except (ValueError, KeyError):
                continue
            sev = classify_weather_severity(temp_c, precip, snow, wcode)
            out[ep] = (temp_c, precip, snow, sev)
    return out


def load_city_announcements(raw_base: str, city: str) -> list[tuple[int, bool, bool, frozenset[str]]]:
    """Zwraca posortowana liste (pub_epoch_sec, is_emergency, is_detour, frozenset(lines_upper))."""
    acity = "trojmiasto" if city == "gdansk" else city
    path = os.path.join(raw_base, "announcements", f"{acity}.ndjson.gz")
    items: list[tuple[int, bool, bool, frozenset[str]]] = []
    if not os.path.exists(path):
        return items
    with gzip.open(path, "rt", errors="ignore") as f:
        for line in f:
            try:
                obj = json.loads(line)
            except Exception:
                continue
            pub_raw = obj.get("published_at")
            if not pub_raw:
                continue
            try:
                pub_dt = dt.datetime.fromisoformat(pub_raw.replace("Z", "+00:00"))
                if pub_dt.tzinfo is None:
                    pub_dt = pub_dt.replace(tzinfo=WARSAW_TZ)
                ep = int(pub_dt.timestamp())
            except Exception:
                continue
            if ep < 1775000000:  # przed kwietniem 2026 niepotrzebne
                continue
            is_em, is_det = classify_announcement_text(obj.get("title") or "", obj.get("body") or "")
            if not (is_em or is_det):
                continue
            lines = frozenset(str(x).strip().upper() for x in (obj.get("lines") or []) if str(x).strip())
            items.append((ep, is_em, is_det, lines))
    items.sort(key=lambda x: x[0])
    return items


def parse_iso_utc_epoch(s: str) -> float | None:
    if not s:
        return None
    try:
        # Format: "2026-09-29 03:56:00+00:00" lub "... .293870+00:00"
        return dt.datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def quantile_fast(vals: list[float], q: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(round((len(s) - 1) * q))))
    return s[idx]


def median_fast(vals: list[float]) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    n = len(s)
    m = n // 2
    return s[m] if (n & 1) else 0.5 * (s[m - 1] + s[m])


def std_fast(vals: list[float]) -> float:
    n = len(vals)
    if n < 2:
        return 0.0
    mean = sum(vals) / n
    return math.sqrt(sum((x - mean) ** 2 for x in vals) / n)


def build_snapshot_examples_for_day(args: tuple) -> tuple[str, str, list[list[float]], list[dict], np.ndarray]:
    """Przetwarza jeden dzien jednego miasta i zwraca (city, date, X_rows, meta_rows, neighbors_f16)."""
    (
        city,
        date_str,
        tidy_path,
        static_info,
        weather_map,
        announcements,
        split_name,
        n_snapshots,
        max_targets_per_snap,
        seed,
    ) = args

    rng = random.Random(seed)
    route_mode = static_info["route_mode"]
    stop_id_coords = static_info["stop_id_coords"]
    stop_name_coords = static_info["stop_name_coords"]
    stop_degree = static_info["stop_degree"]
    center_lat = static_info["center_lat"]
    center_lon = static_info["center_lon"]
    p90_radius_km = static_info["p90_radius_km"]

    # 1. Szybki odczyt obserwacji dnia przez csv.reader (2.5x szybszy niz DictReader).
    trips_raw: dict[str, list[tuple]] = defaultdict(list)
    trip_meta: dict[str, tuple[str, str, int, float]] = {}
    iso_cache: dict[str, float] = {}
    norm_cache: dict[str, str] = {}

    def fast_epoch(s: str) -> float | None:
        if not s:
            return None
        # Przycinamy mikrosekundy do sekundy dla wysokiej trafialnosci cache na sched_arr.
        dot = s.find(".")
        if dot > 0:
            key = s[:dot] + s[s.find("+", dot) :] if "+" in s[dot:] else s[:dot]
            ep = iso_cache.get(key)
            if ep is None:
                ep = parse_iso_utc_epoch(key)
                if ep is None:
                    return None
                iso_cache[key] = ep
            return ep
        ep = iso_cache.get(s)
        if ep is None:
            ep = parse_iso_utc_epoch(s)
            if ep is None:
                return None
            iso_cache[s] = ep
        return ep

    def fast_norm(s: str) -> str:
        res = norm_cache.get(s)
        if res is None:
            res = normalize_polish(s)
            norm_cache[s] = res
        return res

    try:
        with gzip.open(tidy_path, "rt", errors="ignore") as f:
            reader = csv.reader(f)
            hdr = next(reader, None)
            if not hdr:
                return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)
            col = {name: i for i, name in enumerate(hdr)}
            i_plaus = col["service_date_plausible"]
            i_delay = col["delay_s"]
            i_rsn = col["route_short_name"]
            i_obs = col["obs_time"]
            i_sched = col["sched_arr"]
            i_sid = col["stop_id"]
            i_sname = col["stop_name"]
            i_seq = col["stop_sequence"]
            i_cov = col["trip_coverage"]
            i_tid = col["trip_id"]
            i_did = col["direction_id"]
            i_hs = col["trip_headsign"]
            min_len = max(i_plaus, i_delay, i_rsn, i_obs, i_sched, i_sid, i_sname, i_seq, i_cov, i_tid, i_did, i_hs) + 1

            for row in reader:
                if len(row) < min_len or row[i_plaus] != "True":
                    continue
                d_str = row[i_delay]
                if not d_str:
                    continue
                try:
                    delay_s = float(d_str)
                except ValueError:
                    continue
                if delay_s < -300.0 or delay_s > 3600.0:
                    continue
                rsn = row[i_rsn].strip().upper()
                mode = route_mode.get(rsn)
                if mode is None:
                    continue
                obs_ep = fast_epoch(row[i_obs])
                sched_ep = fast_epoch(row[i_sched])
                if obs_ep is None or sched_ep is None:
                    continue
                sid = row[i_sid].strip()
                coord = stop_id_coords.get(sid)
                if coord is not None:
                    lat, lon, sname_norm = coord
                    if not sname_norm:
                        sname_norm = fast_norm(row[i_sname])
                else:
                    sname_norm = fast_norm(row[i_sname])
                    c2 = stop_name_coords.get(sname_norm)
                    if c2 is None:
                        continue
                    lat, lon = c2
                try:
                    seq = int(float(row[i_seq]))
                    cov = float(row[i_cov])
                except ValueError:
                    continue
                tid = row[i_tid]
                if tid not in trip_meta:
                    did = row[i_did].strip()
                    if not did:
                        did = fast_norm(row[i_hs])[:24]
                    dir_key = f"{rsn}|{did}"
                    trip_meta[tid] = (rsn, dir_key, mode, cov)
                trips_raw[tid].append((seq, sched_ep, obs_ep, delay_s, lat, lon, sname_norm))
    except Exception:
        return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)

    if len(trips_raw) < 40:
        return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)

    # 2. Zbuduj struktury per trip + wylicz rozkladowy headway w obrebie dir_key.
    trips: dict[str, dict] = {}
    dir_trip_starts: dict[str, list[tuple[float, str]]] = defaultdict(list)
    all_obs_times: list[float] = []

    for tid, pts in trips_raw.items():
        if len(pts) < 3:
            continue
        pts.sort(key=lambda x: x[0])
        rsn, dir_key, mode, cov = trip_meta[tid]
        scheds = [p[1] for p in pts]
        obs_ts = [p[2] for p in pts]
        delays = [p[3] for p in pts]
        lats = [p[4] for p in pts]
        lons = [p[5] for p in pts]
        snorms = [p[6] for p in pts]
        degs = [stop_degree.get(sn, 1) for sn in snorms]

        # Policzenie dlugosci trasy i kierunkow na odcinkach.
        cum_m = [0.0]
        bearings = []
        for i in range(len(pts) - 1):
            dm = haversine_m(lats[i], lons[i], lats[i + 1], lons[i + 1])
            cum_m.append(cum_m[-1] + dm)
            bearings.append(bearing_rad(lats[i], lons[i], lats[i + 1], lons[i + 1]))
        bearings.append(bearings[-1] if bearings else 0.0)

        t_start = scheds[0]
        t_end = scheds[-1]
        dur_min = max(2.0, (t_end - t_start) / 60.0)
        len_km = max(0.3, cum_m[-1] / 1000.0)

        trips[tid] = {
            "tid": tid,
            "route": rsn,
            "dir_key": dir_key,
            "mode": mode,
            "cov": cov,
            "scheds": scheds,
            "obs_ts": obs_ts,
            "delays": delays,
            "lats": lats,
            "lons": lons,
            "snorms": snorms,
            "degs": degs,
            "bearings": bearings,
            "t_start": t_start,
            "t_end": t_end,
            "dur_min": dur_min,
            "len_km": len_km,
            "speed_kmh": min(80.0, len_km / (dur_min / 60.0)),
            "stop_density": len(pts) / len_km,
            "obs_min": obs_ts[0],
            "obs_max": obs_ts[-1],
            "headway_min": 15.0,
        }
        dir_trip_starts[dir_key].append((t_start, tid))
        all_obs_times.append(obs_ts[0])
        all_obs_times.append(obs_ts[-1])

    for dir_key, lst in dir_trip_starts.items():
        lst.sort(key=lambda x: x[0])
        for i, (st, tid) in enumerate(lst):
            if i > 0:
                gap = (st - lst[i - 1][0]) / 60.0
                trips[tid]["headway_min"] = min(60.0, max(1.0, gap))
            elif len(lst) > 1:
                gap = (lst[1][0] - st) / 60.0
                trips[tid]["headway_min"] = min(60.0, max(1.0, gap))

    if not all_obs_times:
        return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)

    day_min = float(np.percentile(all_obs_times, 2)) + 600.0
    day_max = float(np.percentile(all_obs_times, 98)) - 300.0
    if day_max - day_min < 3600.0:
        return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)

    # Siatka momentow snapshotowych (rownomiernie + losowy jitter +-8 min zeby nie uczyc sie samych pelnych minut).
    step = (day_max - day_min) / max(1, n_snapshots)
    snap_times = [day_min + (i + 0.5) * step + rng.uniform(-0.35 * step, 0.35 * step) for i in range(n_snapshots)]
    snap_times = sorted(t for t in snap_times if day_min <= t <= day_max)

    ann_epochs = [a[0] for a in announcements]
    X_rows: list[list[float]] = []
    meta_rows: list[dict] = []
    nbr_tensors: list[np.ndarray] = []

    trip_list = list(trips.values())

    for T in snap_times:
        # 3. Zbierz wszystkich aktywnych uczestnikow ruchu w chwili T (scisle przyczynowo: obs_ts <= T).
        live_vehicles: list[dict] = []
        eligible_enroute: list[tuple[dict, float, bool]] = []
        eligible_predep: list[tuple[dict, float, bool]] = []

        for tr in trip_list:
            # A. Kandydat przedodjazdowy (ZERO survivorship bias: bierzemy kazdy dobrze pokryty kurs ruszajacy za 0..20 min!).
            if tr["cov"] >= 0.50 and len(tr["obs_ts"]) >= 5 and (tr["t_start"] - 1200.0 <= T < tr["t_start"] + 60.0):
                init_y = median_fast(tr["delays"][: min(3, len(tr["delays"]))])
                eligible_predep.append((tr, init_y, True))

            if tr["obs_min"] > T or tr["obs_max"] < T - 240.0:
                continue
            obs_ts = tr["obs_ts"]
            idx = bisect.bisect_right(obs_ts, T) - 1
            if idx < 0:
                continue
            age = T - obs_ts[idx]
            if age > 240.0:
                continue

            # Stan pojazdu w chwili T jako obserwowanego pojazdu z GPS (scisle przyczynowy).
            v_delay = tr["delays"][idx]
            v_prev_stop = tr["snorms"][idx - 1] if idx > 0 else ""
            v_cur_stop = tr["snorms"][idx]
            v_edge = f"{v_prev_stop}>{v_cur_stop}" if v_prev_stop else ""
            v_elapsed_min = max(1.0, (T - tr["t_start"]) / 60.0)
            live_vehicles.append(
                {
                    "tid": tr["tid"],
                    "route": tr["route"],
                    "dir_key": tr["dir_key"],
                    "mode": tr["mode"],
                    "lat": tr["lats"][idx],
                    "lon": tr["lons"][idx],
                    "bearing": tr["bearings"][idx],
                    "delay": v_delay,
                    "t_start": tr["t_start"],
                    "elapsed_min": v_elapsed_min,
                    "cur_stop": v_cur_stop,
                    "edge": v_edge,
                    "age": age,
                }
            )

            # B. Kandydat w trasie: SCISLE wewnatrz planowego okna [t_start+60, t_end-180] (ZERO survivorship bias!).
            if tr["cov"] >= 0.50 and len(obs_ts) >= 5 and (tr["t_start"] + 60.0 <= T <= tr["t_end"] - 180.0):
                if idx + 1 < len(obs_ts) and obs_ts[idx + 1] - obs_ts[idx] <= 600.0:
                    span = obs_ts[idx + 1] - obs_ts[idx]
                    alpha = (T - obs_ts[idx]) / span if span > 0 else 0.0
                    true_y = tr["delays"][idx] + alpha * (tr["delays"][idx + 1] - tr["delays"][idx])
                    eligible_enroute.append((tr, true_y, False))
                elif age <= 75.0:
                    eligible_enroute.append((tr, v_delay, False))

        if len(live_vehicles) < 12 or len(eligible_enroute) < 4:
            continue

        # 82% en-route + 18% pre-departure, z balansem tramwaj/autobus.
        n_pre = min(len(eligible_predep), max(1, int(round(max_targets_per_snap * 0.18))))
        n_enr = max_targets_per_snap - n_pre
        trams_cand = [x for x in eligible_enroute if x[0]["mode"] == 1]
        buses_cand = [x for x in eligible_enroute if x[0]["mode"] == 0]
        if trams_cand and buses_cand:
            n_tr = min(len(trams_cand), max(1, n_enr // 2))
            n_bu = min(len(buses_cand), n_enr - n_tr)
            chosen_targets = rng.sample(trams_cand, n_tr) + rng.sample(buses_cand, n_bu)
        else:
            chosen_targets = rng.sample(eligible_enroute, min(len(eligible_enroute), n_enr))
        if n_pre > 0 and eligible_predep:
            chosen_targets.extend(rng.sample(eligible_predep, n_pre))

        # Czas lokalny + pogoda + komunikaty dla chwili T (wspolne dla calego snapshotu).
        local_dt = dt.datetime.fromtimestamp(T, tz=WARSAW_TZ)
        cal = calendar_features(local_dt)

        hour_ep = int(T // 3600) * 3600
        w = weather_map.get(hour_ep)

        # Aktywne komunikaty <= T (emergency: 3h, detour/works: 72h, citywide 24h).
        ann_right = bisect.bisect_right(ann_epochs, int(T))
        ann_left_72 = bisect.bisect_left(ann_epochs, int(T) - 72 * 3600, 0, ann_right)
        line_em_set: set[str] = set()
        line_det_set: set[str] = set()
        city_em_3h = 0
        city_ann_24h = 0
        for ai in range(ann_left_72, ann_right):
            ep_a, is_em, is_det, a_lines = announcements[ai]
            dt_a = T - ep_a
            if dt_a <= 3 * 3600 and is_em:
                city_em_3h += 1
                line_em_set.update(a_lines)
            if dt_a <= 24 * 3600:
                city_ann_24h += 1
            if is_det:
                line_det_set.update(a_lines)

        # Indeksy przyspieszajace dla wszystkich live_vehicles w snapshotcie.
        by_route: dict[str, list[dict]] = defaultdict(list)
        by_stop: dict[str, list[dict]] = defaultdict(list)
        by_edge: dict[str, list[dict]] = defaultdict(list)
        by_mode: dict[int, list[dict]] = {0: [], 1: []}

        for v in live_vehicles:
            by_route[v["route"]].append(v)
            by_stop[v["cur_stop"]].append(v)
            if v["edge"]:
                by_edge[v["edge"]].append(v)
            by_mode[v["mode"]].append(v)

        # Siatka przestrzenna (~1.8 km) dla blyskawicznego wyszukiwania sasiadow.
        grid: dict[tuple[int, int], list[dict]] = defaultdict(list)
        CELL_LAT = 0.016  # ~1.78 km
        CELL_LON = 0.026  # ~1.75 km w Polsce
        for v in live_vehicles:
            gx = int(math.floor(v["lat"] / CELL_LAT))
            gy = int(math.floor(v["lon"] / CELL_LON))
            grid[(gx, gy)].append(v)

        for tr, true_y, is_predep in chosen_targets:
            # Wybor trybu maskowania:
            # W train losujemy (55% Regime A, 30% Regime B bez wlasnej linii, 15% Regime C 50% floty).
            # W val/test zapisujemy ZAROWNO Regime A jak i Regime B (osobne rekordy z flaga `regime`)
            # zeby benchmark pokazywal oba scenariusze osobno i rzetelnie!
            if split_name == "train":
                r_draw = rng.random()
                regimes_to_emit = ["A"] if r_draw < 0.55 else (["B"] if r_draw < 0.85 else ["C"])
            else:
                regimes_to_emit = ["A", "B"]

            u_tid = tr["tid"]
            u_route = tr["route"]
            u_dir = tr["dir_key"]
            u_mode = tr["mode"]
            scheds = tr["scheds"]
            lats = tr["lats"]
            lons = tr["lons"]
            snorms = tr["snorms"]
            degs = tr["degs"]
            bearings = tr["bearings"]

            # Wirtualna pozycja wylacznie ze statycznego rozkladu i zegara T (ZERO target leakage!).
            elapsed_min = (T - tr["t_start"]) / 60.0
            rem_min = (tr["t_end"] - T) / 60.0
            sched_prog = max(-0.5, min(1.0, (T - tr["t_start"]) / max(60.0, tr["t_end"] - tr["t_start"])))

            def virtual_pos_at(ts: float) -> tuple[float, float, float, int, int]:
                si = bisect.bisect_right(scheds, ts) - 1
                if si < 0:
                    return lats[0], lons[0], bearings[0], degs[0], 0
                if si >= len(scheds) - 1:
                    return lats[-1], lons[-1], bearings[-1], degs[-1], len(scheds)
                sp = max(1.0, scheds[si + 1] - scheds[si])
                fr = max(0.0, min(1.0, (ts - scheds[si]) / sp))
                return (
                    lats[si] + fr * (lats[si + 1] - lats[si]),
                    lons[si] + fr * (lons[si + 1] - lons[si]),
                    bearings[si],
                    degs[si],
                    si + 1,
                )

            u_lat, u_lon, u_bearing, cur_deg, stops_passed = virtual_pos_at(T)
            t_eff_end = max(tr["t_start"], min(T, tr["t_end"]))
            # 4 punkty wzdluz juz przebytej trasy do calkowania pola ruchu (25%, 50%, 75%, 100%).
            waypoints = []
            for frac_w in (0.25, 0.50, 0.75, 1.0):
                tw = tr["t_start"] + frac_w * (t_eff_end - tr["t_start"])
                wl, wlo, wb, _, _ = virtual_pos_at(tw)
                waypoints.append((wl, wlo, wb))
            mid_lat, mid_lon = waypoints[1][0], waypoints[1][1]
            orig_lat, orig_lon = lats[0], lons[0]

            past_end = max(1, min(len(snorms), stops_passed))
            past_stops_list = snorms[:past_end]
            past_stops_dist_from_cur = {sn: (past_end - 1 - i) for i, sn in enumerate(past_stops_list)}
            past_edges_set = {f"{snorms[i]}>{snorms[i + 1]}" for i in range(max(0, past_end - 1))}
            ahead_stops_set = set(snorms[past_end : min(len(snorms), past_end + 4)])

            past_degs = degs[:past_end]
            past_max_deg = float(max(past_degs))
            past_mean_deg = float(sum(past_degs) / len(past_degs))

            rel_dist_center = (haversine_m(u_lat, u_lon, center_lat, center_lon) / 1000.0) / p90_radius_km
            b_to_center = bearing_rad(u_lat, u_lon, center_lat, center_lon)
            is_inbound = math.cos(u_bearing - b_to_center)

            # Przeszukaj sasiadow z siatki raz per punkt.
            ugx = int(math.floor(u_lat / CELL_LAT))
            ugy = int(math.floor(u_lon / CELL_LON))
            nearby_pool: list[dict] = []
            for dx in range(-2, 3):
                for dy in range(-2, 3):
                    cell_v = grid.get((ugx + dx, ugy + dy))
                    if cell_v:
                        nearby_pool.extend(cell_v)

            wp_pools: list[list[dict]] = []
            for wl, wlo, _ in waypoints:
                wgx = int(math.floor(wl / CELL_LAT))
                wgy = int(math.floor(wlo / CELL_LON))
                p_list: list[dict] = []
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        cv = grid.get((wgx + dx, wgy + dy))
                        if cv:
                            p_list.extend(cv)
                wp_pools.append(p_list)

            ogx = int(math.floor(orig_lat / CELL_LAT))
            ogy = int(math.floor(orig_lon / CELL_LON))
            orig_pool: list[dict] = []
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    cell_v = grid.get((ogx + dx, ogy + dy))
                    if cell_v:
                        orig_pool.extend(cell_v)

            for regime in regimes_to_emit:
                # Funkcja widocznosci pojazdu v dla danego rezymu maskowania (zawsze ukrywa u_tid!).
                sparse_keep: set[str] | None = None
                if regime == "C":
                    sparse_keep = {v["tid"] for v in live_vehicles if v["tid"] != u_tid and rng.random() < 0.5}

                def visible(v: dict) -> bool:
                    tid_v = v["tid"]
                    if tid_v == u_tid:
                        return False
                    if regime == "B" and v["route"] == u_route:
                        return False
                    if sparse_keep is not None and tid_v not in sparse_keep:
                        return False
                    return True

                # --- RODZINA 5: Stan miasta (znormalizowany) ---
                mode_delays: list[float] = []
                mode_rates: list[float] = []
                for v in by_mode[u_mode]:
                    if not visible(v):
                        continue
                    d = v["delay"]
                    mode_delays.append(d)
                    mode_rates.append(d / max(5.0, v["elapsed_min"]))
                all_delays = [v["delay"] for v in live_vehicles if visible(v)]

                if mode_delays:
                    cm_cnt = float(len(mode_delays))
                    cm_mean = sum(mode_delays) / cm_cnt
                    cm_med = median_fast(mode_delays)
                    cm_p75 = quantile_fast(mode_delays, 0.75)
                    cm_p90 = quantile_fast(mode_delays, 0.90)
                    cm_std = std_fast(mode_delays)
                    cm_l2 = sum(1 for d in mode_delays if d >= 120.0) / cm_cnt
                    cm_l5 = sum(1 for d in mode_delays if d >= 300.0) / cm_cnt
                    cm_rate_proj = median_fast(mode_rates) * max(1.0, elapsed_min)
                else:
                    cm_cnt = cm_mean = cm_med = cm_p75 = cm_p90 = cm_std = cm_l2 = cm_l5 = cm_rate_proj = 0.0
                ca_mean = (sum(all_delays) / len(all_delays)) if all_delays else 0.0

                # --- RODZINA 2: Pojazdy tej samej linii ---
                same_dir_v: list[dict] = []
                opp_dir_d: list[float] = []
                if regime != "B":
                    for v in by_route.get(u_route, ()):
                        if not visible(v):
                            continue
                        if v["dir_key"] == u_dir:
                            same_dir_v.append(v)
                        else:
                            opp_dir_d.append(v["delay"])

                if same_dir_v:
                    sd_cnt = float(len(same_dir_v))
                    sd_delays = [v["delay"] for v in same_dir_v]
                    w_sum = 0.0
                    wd_sum = 0.0
                    rates = []
                    ahead_best = None  # (gap_min, delay): poprzedzajacy kurs (t_start < u.t_start)
                    behind_best = None # (gap_min, delay): nastepny kurs (t_start > u.t_start)
                    for v in same_dir_v:
                        dt_start = (tr["t_start"] - v["t_start"]) / 60.0  # >0 oznacza v ruszyl wczesniej (przed u)
                        w_v = math.exp(-abs(dt_start) / 18.0)
                        w_sum += w_v
                        wd_sum += w_v * v["delay"]
                        rates.append(v["delay"] / max(5.0, v["elapsed_min"]))
                        if dt_start > 0.2:
                            if ahead_best is None or dt_start < ahead_best[0]:
                                ahead_best = (dt_start, v["delay"])
                        elif dt_start < -0.2:
                            gap_b = -dt_start
                            if behind_best is None or gap_b < behind_best[0]:
                                behind_best = (gap_b, v["delay"])
                    sd_w_delay = wd_sum / max(1e-6, w_sum)
                    sd_med = median_fast(sd_delays)
                    sd_p90 = quantile_fast(sd_delays, 0.90)
                    sd_std = std_fast(sd_delays)
                    sd_ahead_d = ahead_best[1] if ahead_best else sd_w_delay
                    sd_ahead_gap = min(90.0, ahead_best[0]) if ahead_best else 45.0
                    sd_behind_d = behind_best[1] if behind_best else sd_w_delay
                    sd_behind_gap = min(90.0, behind_best[0]) if behind_best else 45.0
                    sd_rate_proj = median_fast(rates) * max(1.0, elapsed_min)
                else:
                    sd_cnt = 0.0
                    sd_w_delay = sd_med = sd_p90 = sd_std = 0.0
                    sd_ahead_d = sd_behind_d = sd_rate_proj = 0.0
                    sd_ahead_gap = sd_behind_gap = 60.0

                opp_cnt = float(len(opp_dir_d))
                opp_med = median_fast(opp_dir_d) if opp_dir_d else 0.0

                # --- RODZINA 3: Wspolny korytarz / przystanki INNYCH linii ---
                pe_same_d: list[float] = []
                for e in past_edges_set:
                    for v in by_edge.get(e, ()):
                        if v["route"] != u_route and v["mode"] == u_mode and visible(v):
                            pe_same_d.append(v["delay"])
                pe_cnt = float(len(pe_same_d))
                pe_mean = (sum(pe_same_d) / pe_cnt) if pe_same_d else 0.0

                ps_same_d: list[float] = []
                ps_same_wsum = 0.0
                ps_same_wd = 0.0
                ps_all_d: list[float] = []
                corr_rates: list[float] = []
                for sn, step_back in past_stops_dist_from_cur.items():
                    decay = math.exp(-step_back / 5.0)
                    for v in by_stop.get(sn, ()):
                        if v["route"] == u_route or not visible(v):
                            continue
                        ps_all_d.append(v["delay"])
                        if v["mode"] == u_mode:
                            ps_same_d.append(v["delay"])
                            ps_same_wsum += decay
                            ps_same_wd += decay * v["delay"]
                            corr_rates.append(v["delay"] / max(5.0, v["elapsed_min"]))

                ps_cnt = float(len(ps_same_d))
                ps_rec_d = (ps_same_wd / ps_same_wsum) if ps_same_wsum > 0 else 0.0
                ps_p90 = quantile_fast(ps_same_d, 0.90) if ps_same_d else 0.0
                ps_max = max(ps_same_d) if ps_same_d else 0.0
                ps_all_mean = (sum(ps_all_d) / len(ps_all_d)) if ps_all_d else 0.0
                corr_rate_proj = (median_fast(corr_rates) * max(1.0, elapsed_min)) if corr_rates else 0.0

                ah_same_d: list[float] = []
                for sn in ahead_stops_set:
                    for v in by_stop.get(sn, ()):
                        if v["route"] != u_route and v["mode"] == u_mode and visible(v):
                            ah_same_d.append(v["delay"])
                ah_delay = (sum(ah_same_d) / len(ah_same_d)) if ah_same_d else 0.0

                # --- RODZINA 4: Wieloskalowe pole przestrzenno-kierunkowe + calka wzdluz trasy + tensor ---
                sp500_d: list[float] = []
                sp500_al_d: list[float] = []
                sp1500_w = 0.0; sp1500_wd = 0.0; sp1500_cnt = 0
                sp1500_al_w = 0.0; sp1500_al_wd = 0.0; sp1500_al_cnt = 0
                sp1500_xm_w = 0.0; sp1500_xm_wd = 0.0
                sp3500_w = 0.0; sp3500_wd = 0.0

                nbr_candidates: list[tuple[float, list[float]]] = []

                for v in nearby_pool:
                    if not visible(v):
                        continue
                    dist_m = haversine_m(u_lat, u_lon, v["lat"], v["lon"])
                    if dist_m > 3500.0:
                        continue
                    same_mode = (v["mode"] == u_mode)
                    cos_h = math.cos(v["bearing"] - u_bearing)
                    d_v = v["delay"]
                    inv_w = 1.0 / (dist_m + 150.0)
                    if same_mode:
                        sp3500_w += inv_w
                        sp3500_wd += inv_w * d_v
                        if dist_m <= 1500.0:
                            sp1500_cnt += 1
                            sp1500_w += inv_w
                            sp1500_wd += inv_w * d_v
                            if cos_h > 0.5:
                                sp1500_al_cnt += 1
                                sp1500_al_w += inv_w
                                sp1500_al_wd += inv_w * d_v
                        if dist_m <= 500.0:
                            sp500_d.append(d_v)
                            if cos_h > 0.5:
                                sp500_al_d.append(d_v)
                    else:
                        if dist_m <= 1500.0:
                            sp1500_xm_w += inv_w
                            sp1500_xm_wd += inv_w * d_v

                    # Kandydat do tensora sasiadow (priorytet: ta sama linia > wspolny korytarz > bliskosc).
                    is_same_route = 1.0 if (v["route"] == u_route and regime != "B") else 0.0
                    is_same_dir = 1.0 if (is_same_route > 0.5 and v["dir_key"] == u_dir) else 0.0
                    on_past_stop = 1.0 if v["cur_stop"] in past_stops_dist_from_cur else 0.0
                    on_past_edge = 1.0 if (v["edge"] and v["edge"] in past_edges_set) else 0.0
                    rank_score = dist_m / 1000.0 - 2.5 * is_same_dir - 1.2 * is_same_route - 1.0 * on_past_edge - 0.6 * on_past_stop - (0.3 if same_mode else 0.0)
                    dx_km = (v["lon"] - u_lon) * 111.32 * math.cos(math.radians(u_lat))
                    dy_km = (v["lat"] - u_lat) * 111.32
                    dt_start_min = max(-90.0, min(90.0, (tr["t_start"] - v["t_start"]) / 60.0))
                    nbr_vec = [
                        1.0,                                    # mask valid
                        max(-5.0, min(5.0, dx_km)),             # dx_km
                        max(-5.0, min(5.0, dy_km)),             # dy_km
                        min(5.0, dist_m / 1000.0),              # dist_km
                        cos_h,                                  # cos(heading diff)
                        1.0 if same_mode else 0.0,              # same_mode
                        is_same_route,                          # same_route
                        is_same_dir,                            # same_dir
                        on_past_stop,                           # shared past stop
                        on_past_edge,                           # shared past edge
                        dt_start_min / 60.0,                    # relative start time [h]
                        min(2.0, v["elapsed_min"] / 60.0),      # neighbor elapsed [h]
                        max(-300.0, min(2400.0, d_v)) / 300.0,  # neighbor delay [5-min units]
                        max(-1.0, min(5.0, (d_v / max(5.0, v["elapsed_min"])) * max(1.0, elapsed_min) / 300.0)), # rate proj
                    ]
                    nbr_candidates.append((rank_score, nbr_vec))

                # Dolacz ewentualnych dalszych peerow tej samej linii (>3.5 km od u!), bo na dlugiej trasie sa mega wazni!
                if same_dir_v:
                    seen_tids = set()
                    # Nie duplikuj: sprawdz po rank_score tylko dla tych > 3.5 km
                    for v in same_dir_v:
                        dist_m = haversine_m(u_lat, u_lon, v["lat"], v["lon"])
                        if dist_m <= 3500.0:
                            continue
                        dx_km = (v["lon"] - u_lon) * 111.32 * math.cos(math.radians(u_lat))
                        dy_km = (v["lat"] - u_lat) * 111.32
                        dt_start_min = max(-90.0, min(90.0, (tr["t_start"] - v["t_start"]) / 60.0))
                        d_v = v["delay"]
                        nbr_vec = [
                            1.0,
                            max(-10.0, min(10.0, dx_km)),
                            max(-10.0, min(10.0, dy_km)),
                            min(15.0, dist_m / 1000.0),
                            math.cos(v["bearing"] - u_bearing),
                            1.0,
                            1.0,
                            1.0,
                            1.0 if v["cur_stop"] in past_stops_dist_from_cur else 0.0,
                            1.0 if (v["edge"] and v["edge"] in past_edges_set) else 0.0,
                            dt_start_min / 60.0,
                            min(2.0, v["elapsed_min"] / 60.0),
                            max(-300.0, min(2400.0, d_v)) / 300.0,
                            max(-1.0, min(5.0, (d_v / max(5.0, v["elapsed_min"])) * max(1.0, elapsed_min) / 300.0)),
                        ]
                        nbr_candidates.append((-2.0 + abs(dt_start_min) / 30.0, nbr_vec))

                nbr_candidates.sort(key=lambda x: x[0])
                nbr_arr = np.zeros((MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)
                for ni, (_, nvec) in enumerate(nbr_candidates[:MAX_NEIGHBORS]):
                    nbr_arr[ni] = np.asarray(nvec, dtype=np.float16)

                sp500_cnt = float(len(sp500_d))
                sp500_delay = (sum(sp500_d) / sp500_cnt) if sp500_d else 0.0
                sp500_al_delay = (sum(sp500_al_d) / len(sp500_al_d)) if sp500_al_d else sp500_delay
                sp1500_idw = (sp1500_wd / sp1500_w) if sp1500_w > 0 else 0.0
                sp1500_al_d = (sp1500_al_wd / sp1500_al_w) if sp1500_al_w > 0 else 0.0
                sp1500_xm_d = (sp1500_xm_wd / sp1500_xm_w) if sp1500_xm_w > 0 else 0.0
                sp3500_idw = (sp3500_wd / sp3500_w) if sp3500_w > 0 else 0.0

                # Calkowanie pola opoznien wzdluz 4 punktow przebytej trasy (25%, 50%, 75%, 100%).
                wp_rates: list[float] = []
                wp_delays: list[float] = []
                sp_mid_d = sp1500_idw
                for wi, ((wl, wlo, wb), wpool) in enumerate(zip(waypoints, wp_pools)):
                    ww = 0.0; wwd = 0.0; wwr = 0.0
                    for v in wpool:
                        if v["mode"] != u_mode or not visible(v):
                            continue
                        dm = haversine_m(wl, wlo, v["lat"], v["lon"])
                        if dm <= 1200.0:
                            # Lekka preferencja tego samego kierunku jazdy na punkcie trasy.
                            align_boost = 1.4 if math.cos(v["bearing"] - wb) > 0.4 else 0.85
                            iv = align_boost / (dm + 150.0)
                            ww += iv
                            wwd += iv * v["delay"]
                            wwr += iv * (v["delay"] / max(5.0, v["elapsed_min"]))
                    if ww > 0:
                        loc_d = wwd / ww
                        loc_r = wwr / ww
                        wp_delays.append(loc_d)
                        wp_rates.append(loc_r)
                        if wi == 1:
                            sp_mid_d = loc_d

                path_int_proj = (sum(wp_rates) / len(wp_rates)) * max(1.0, elapsed_min) if wp_rates else cm_rate_proj
                path_max_d = max(wp_delays) if wp_delays else sp1500_idw

                orig_w = 0.0; orig_wd = 0.0
                for v in orig_pool:
                    if v["mode"] != u_mode or not visible(v):
                        continue
                    dm = haversine_m(orig_lat, orig_lon, v["lat"], v["lon"])
                    if dm <= 1000.0:
                        iv = 1.0 / (dm + 150.0)
                        orig_w += iv
                        orig_wd += iv * v["delay"]
                sp_orig_d = (orig_wd / orig_w) if orig_w > 0 else sp1500_idw

                # --- RODZINA 7: Pogoda (z losowym dropoutem 12% w train dla odpornosci offline!) ---
                drop_weather = (split_name == "train" and rng.random() < 0.12)
                if w is not None and not drop_weather:
                    w_avail = 1.0
                    temp_c, precip_mm, snowfall_cm, w_sev = w
                    is_frz = 1.0 if temp_c <= 0.5 else 0.0
                else:
                    w_avail = 0.0
                    temp_c = 10.0
                    precip_mm = 0.0
                    snowfall_cm = 0.0
                    w_sev = 0.0
                    is_frz = 0.0

                # --- RODZINA 8: Komunikaty pasazerskie ---
                ann_em = 1.0 if u_route in line_em_set else 0.0
                ann_det = 1.0 if u_route in line_det_set else 0.0

                feat_vec = [
                    float(u_mode),
                    1.0 if is_predep else 0.0,
                    sched_prog,
                    elapsed_min,
                    rem_min,
                    tr["dur_min"],
                    float(len(scheds)),
                    float(stops_passed),
                    tr["headway_min"],
                    tr["len_km"],
                    tr["speed_kmh"],
                    tr["stop_density"],
                    rel_dist_center,
                    float(cur_deg),
                    past_max_deg,
                    past_mean_deg,
                    is_inbound,
                    # 2
                    sd_cnt,
                    sd_w_delay,
                    sd_med,
                    sd_p90,
                    sd_std,
                    sd_ahead_d,
                    sd_ahead_gap,
                    sd_behind_d,
                    sd_behind_gap,
                    sd_rate_proj,
                    opp_cnt,
                    opp_med,
                    # 3
                    pe_cnt,
                    pe_mean,
                    ps_cnt,
                    ps_rec_d,
                    ps_p90,
                    ps_max,
                    ps_all_mean,
                    ah_delay,
                    corr_rate_proj,
                    # 4
                    sp500_cnt,
                    sp500_delay,
                    sp500_al_delay,
                    float(sp1500_cnt),
                    sp1500_idw,
                    float(sp1500_al_cnt),
                    sp1500_al_d,
                    sp1500_xm_d,
                    sp3500_idw,
                    sp_mid_d,
                    sp_orig_d,
                    path_int_proj,
                    path_max_d,
                    # 5
                    cm_cnt,
                    cm_mean,
                    cm_med,
                    cm_p75,
                    cm_p90,
                    cm_std,
                    cm_l2,
                    cm_l5,
                    ca_mean,
                    cm_rate_proj,
                    # 6
                    cal["hour_sin"],
                    cal["hour_cos"],
                    cal["hour2_sin"],
                    cal["hour2_cos"],
                    cal["dow_sin"],
                    cal["dow_cos"],
                    cal["is_saturday"],
                    cal["is_sunday_or_holiday"],
                    cal["is_friday"],
                    cal["is_polish_holiday"],
                    cal["is_bridge_day"],
                    cal["is_summer_break"],
                    cal["month_sin"],
                    cal["month_cos"],
                    # 7
                    w_avail,
                    temp_c,
                    is_frz,
                    precip_mm,
                    snowfall_cm,
                    w_sev,
                    # 8
                    ann_em,
                    ann_det,
                    float(min(30, city_em_3h)),
                    float(min(60, city_ann_24h)),
                ]
                assert len(feat_vec) == len(FEATURE_NAMES)
                X_rows.append(feat_vec)
                # --- BASELINE: dokladny port obecnej heurystyki Kilometr (reliability.ts) ---
                # Tylko autobusy (u_mode == 0), >= 2 peery na tym samym kierunku lub krawedzi w oknie +-45 min,
                # 0.8 * mediana(max(0, d)), wpis tylko gdy >= 120 s (inaczej 0).
                km_base = 0.0
                if u_mode == 0:
                    km_ev = [
                        max(0.0, v["delay"])
                        for v in same_dir_v
                        if abs(v["t_start"] - tr["t_start"]) <= 2700.0
                    ]
                    if len(km_ev) < 2 and past_edges_set:
                        for e in past_edges_set:
                            on_e = [
                                max(0.0, v["delay"])
                                for v in by_edge.get(e, ())
                                if v["mode"] == 0 and visible(v) and abs(v["t_start"] - tr["t_start"]) <= 2700.0
                            ]
                            if len(on_e) >= 2:
                                km_ev = on_e
                                break
                    if len(km_ev) >= 2:
                        est_km = round(median_fast(km_ev) * 0.8)
                        if est_km >= 120.0:
                            km_base = float(est_km)

                meta_rows.append(
                    {
                        "city": city,
                        "date": date_str,
                        "split": split_name,
                        "regime": regime,
                        "route": u_route,
                        "mode": u_mode,
                        "is_predep": int(is_predep),
                        "snap_epoch": int(T),
                        "y_delay_s": float(true_y),
                        "baseline_kilometr_s": km_base,
                    }
                )
                nbr_tensors.append(nbr_arr)

    if not X_rows:
        return city, date_str, [], [], np.zeros((0, MAX_NEIGHBORS, NEIGHBOR_DIM), dtype=np.float16)
    return city, date_str, X_rows, meta_rows, np.stack(nbr_tensors, axis=0)


def select_city_days(raw_base: str, max_train_days_per_city: int) -> list[tuple[str, str, str, str]]:
    """Wybiera czyste dni ze wszystkich 11 miast z twardym podzialem czasowym:
    - train: < 2026-11-22 (stratyfikowane, zawsze bierzemy wszystkie dni ze sniegiem/mrozem/swietem/ulewa!)
    - val:   2026-11-22 .. 2026-12-03
    - test:  >= 2026-12-04 (scisla przyszlosc + zima + okres przedswiateczny!)
    """
    stats_path = os.path.join(raw_base, "easy-gtfs-rt", "daily_stats.csv")
    by_city: dict[str, list[tuple[str, str]]] = defaultdict(list)
    with open(stats_path) as f:
        for row in csv.DictReader(f):
            if row.get("tidy_available") != "true":
                continue
            try:
                obs = int(row.get("observations_matched") or 0)
                mad = float(row.get("mean_abs_delay_sec") or 0.0)
            except ValueError:
                continue
            if obs < 15000 or mad < 10.0:
                continue
            city = row["city"]
            date_s = row["date"]
            tidy_p = os.path.join(raw_base, "easy-gtfs-rt", "tidy", city, f"{city}_tidy_{date_s}.csv.gz")
            if os.path.exists(tidy_p) and os.path.getsize(tidy_p) > 250_000:
                by_city[city].append((date_s, tidy_p))

    selected: list[tuple[str, str, str, str]] = []
    for city, days in sorted(by_city.items()):
        days.sort()
        train_pool = [(d, p) for d, p in days if d < "2026-11-22"]
        val_pool = [(d, p) for d, p in days if "2026-11-22" <= d <= "2026-12-03"]
        test_pool = [(d, p) for d, p in days if d >= "2026-12-04"]

        # Rownomierne probkowanie train_pool + gwarancja uwzglednienia swiat i trudnej pogody.
        if len(train_pool) > max_train_days_per_city:
            w_map = load_city_weather(raw_base, city)
            priority = set()
            for idx_d, (d_s, _) in enumerate(train_pool):
                d_obj = dt.date.fromisoformat(d_s)
                if d_obj in polish_holidays_for_year(d_obj.year):
                    priority.add(idx_d)
                    continue
                # Sprawdz czy w dzien (06..20 UTC) byl snieg, gołoledz albo mocniejszy deszcz.
                base_ep = int(dt.datetime(d_obj.year, d_obj.month, d_obj.day, 6, tzinfo=dt.timezone.utc).timestamp())
                for hh in range(0, 15):
                    ww = w_map.get(base_ep + hh * 3600)
                    if ww and (ww[3] >= 2.0 or ww[1] >= 1.5):
                        priority.add(idx_d)
                        break
            need = max(0, max_train_days_per_city - len(priority))
            rest = [i for i in range(len(train_pool)) if i not in priority]
            if need > 0 and rest:
                picks = set(rest[j] for j in np.linspace(0, len(rest) - 1, min(need, len(rest)), dtype=int).tolist())
            else:
                picks = set()
            chosen_idx = sorted(priority | picks)[: max_train_days_per_city + 10]
            train_chosen = [train_pool[i] for i in chosen_idx]
        else:
            train_chosen = train_pool

        for d, p in train_chosen:
            selected.append((city, d, p, "train"))
        for d, p in val_pool:
            selected.append((city, d, p, "val"))
        for d, p in test_pool:
            selected.append((city, d, p, "test"))
    return selected


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-base", default=os.path.expanduser("~/kilometr-datasets/raw"))
    ap.add_argument("--out-dir", default=os.path.expanduser("~/kilometr-ml/data"))
    ap.add_argument("--max-train-days", type=int, default=42)
    ap.add_argument("--snapshots-per-day", type=int, default=22)
    ap.add_argument("--targets-per-snap", type=int, default=36)
    ap.add_argument("--workers", type=int, default=12)
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)
    jobs_meta = select_city_days(args.raw_base, args.max_train_days)
    cities = sorted({c for c, _, _, _ in jobs_meta})
    print(f"Selected {len(jobs_meta)} city-days across {len(cities)} cities")

    static_by_city = {}
    weather_by_city = {}
    ann_by_city = {}
    for c in cities:
        ts = time.time()
        static_by_city[c] = load_city_static_gtfs(args.raw_base, c)
        weather_by_city[c] = load_city_weather(args.raw_base, c)
        ann_by_city[c] = load_city_announcements(args.raw_base, c)
        print(
            f"  loaded {c:10s}: routes={len(static_by_city[c]['route_mode']):4d} "
            f"stops={len(static_by_city[c]['stop_name_coords']):5d} "
            f"weather={len(weather_by_city[c]):5d} ann={len(ann_by_city[c]):4d} ({time.time()-ts:.1f}s)",
            flush=True,
        )

    tasks = []
    for idx, (city, date_s, tidy_p, split_name) in enumerate(jobs_meta):
        # W val/test emitujemy oba rezymy A i B, wiec polowa targetow na snapshot daje ten sam rozmiar.
        t_per_snap = args.targets_per_snap if split_name == "train" else max(16, args.targets_per_snap // 2)
        tasks.append(
            (
                city,
                date_s,
                tidy_p,
                static_by_city[city],
                weather_by_city[city],
                ann_by_city[city],
                split_name,
                args.snapshots_per_day,
                t_per_snap,
                1337 + idx,
            )
        )

    all_X: list[np.ndarray] = []
    all_meta: list[dict] = []
    all_nbr: list[np.ndarray] = []

    done = 0
    total_rows = 0
    with mp.Pool(processes=args.workers) as pool:
        for city, date_s, X_rows, meta_rows, nbr_arr in pool.imap_unordered(build_snapshot_examples_for_day, tasks, chunksize=2):
            done += 1
            if X_rows:
                all_X.append(np.asarray(X_rows, dtype=np.float32))
                all_meta.extend(meta_rows)
                all_nbr.append(nbr_arr)
                total_rows += len(X_rows)
            if done % 40 == 0 or done == len(tasks):
                print(
                    f"[{done:4d}/{len(tasks)}] total_rows={total_rows:,} elapsed={time.time()-t0:.1f}s",
                    flush=True,
                )

    X_full = np.concatenate(all_X, axis=0)
    nbr_full = np.concatenate(all_nbr, axis=0)
    print(f"Concatenated X={X_full.shape} nbr={nbr_full.shape} in {time.time()-t0:.1f}s", flush=True)

    # Zapisz Parquet z metadanymi i cechami + osobny plik .npy dla tensora sasiadow.
    cols: dict[str, pa.Array] = {
        "city": pa.array([m["city"] for m in all_meta], type=pa.string()),
        "date": pa.array([m["date"] for m in all_meta], type=pa.string()),
        "split": pa.array([m["split"] for m in all_meta], type=pa.string()),
        "regime": pa.array([m["regime"] for m in all_meta], type=pa.string()),
        "route": pa.array([m["route"] for m in all_meta], type=pa.string()),
        "mode": pa.array([m["mode"] for m in all_meta], type=pa.int8()),
        "is_predep": pa.array([m["is_predep"] for m in all_meta], type=pa.int8()),
        "snap_epoch": pa.array([m["snap_epoch"] for m in all_meta], type=pa.int64()),
        "y_delay_s": pa.array([m["y_delay_s"] for m in all_meta], type=pa.float32()),
        "baseline_kilometr_s": pa.array([m["baseline_kilometr_s"] for m in all_meta], type=pa.float32()),
    }
    for fi, fname in enumerate(FEATURE_NAMES):
        cols[fname] = pa.array(X_full[:, fi], type=pa.float32())

    table = pa.table(cols)
    pq_path = os.path.join(args.out_dir, "ut_nowcast_dataset.parquet")
    pq.write_table(table, pq_path, compression="zstd")
    nbr_path = os.path.join(args.out_dir, "ut_nowcast_neighbors.npy")
    np.save(nbr_path, nbr_full)

    # Podsumowanie.
    splits_cnt = defaultdict(int)
    cities_cnt = defaultdict(int)
    for m in all_meta:
        splits_cnt[m["split"]] += 1
        cities_cnt[m["city"]] += 1
    summary = {
        "total_rows": int(len(all_meta)),
        "num_features": len(FEATURE_NAMES),
        "feature_names": FEATURE_NAMES,
        "splits": dict(splits_cnt),
        "cities": dict(sorted(cities_cnt.items())),
        "parquet_bytes": os.path.getsize(pq_path),
        "neighbors_bytes": os.path.getsize(nbr_path),
        "elapsed_sec": round(time.time() - t0, 1),
    }
    with open(os.path.join(args.out_dir, "dataset_summary.json"), "w") as f:
        json.dump(summary, f, indent=2)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
