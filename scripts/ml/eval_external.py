"""Niezalezny zewnetrzny benchmark CROSS-SOURCE na surowych feedach operatorow:
1. ZTM Gdansk (extra/gdansk_transit_delays/gps_*.parquet): prawdziwe chwilowe snapshoty
   GPS (fetched_at, lat, lon, direction_deg, delay_seconds) identyczne z telefonem!
2. ZTP Krakow (extra/krakow_2026/dataset.parquet): 3,44 mln wierszy z niezaleznego
   pipeline'u ZTP Krakow (bus + tram).

Ewaluujemy wyeksportowany JSON modelu mobilnego (`ut_nowcast_mobile_v1.json`)
w 100% BEZ ZMIAN przeciwko Zero i obecnej heurystyce Kilometr (reliability.ts).
"""

from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import glob
import json
import math
import os
import random
import zipfile
from collections import defaultdict
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow.parquet as pq

from build_dataset import (
    load_city_announcements,
    load_city_static_gtfs,
    load_city_weather,
    median_fast,
    quantile_fast,
    std_fast,
)
from features_common import (
    FEATURE_NAMES,
    bearing_rad,
    calendar_features,
    haversine_m,
    normalize_polish,
)

WARSAW_TZ = ZoneInfo("Europe/Warsaw")


from train_mobile_champion import add_derived_features, eval_packed_lgb


def predict_mobile_json(artifact: dict, X: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    if artifact.get("schemaVersion") == 2:
        X_full = add_derived_features(X)
        med = eval_packed_lgb(artifact["heads"]["median"], X_full)
        q10 = np.minimum(med - 15.0, eval_packed_lgb(artifact["heads"]["q10"], X_full))
        q90 = np.maximum(med + 15.0, eval_packed_lgb(artifact["heads"]["q90"], X_full))
        return med, q10, q90
    res = {}
    for head_name in ("median", "q10", "q90"):
        h = artifact["heads"][head_name]
        out = np.full(len(X), h["bias"], dtype=np.float64)
        lscale = h["leaf_scale"]
        for t in h["trees"]:
            idx = np.zeros(len(X), dtype=np.int32)
            for bit, (fi, th) in enumerate(zip(t["f"], t["t"])):
                idx |= (X[:, fi] > th).astype(np.int32) << bit
            leaves = np.asarray(t["l"], dtype=np.float64) * lscale
            out += leaves[idx]
        res[head_name] = (out * h["scale"]).astype(np.float32)
    return res["median"], res["q10"], res["q90"]


def load_gdansk_trip_schedules(raw_base: str) -> dict[tuple[str, str], list[tuple[float, float, float, str]]]:
    """Laduje reprezentatywne sekwencje przystankow per (route_short_name, headsign_norm) ze static GTFS Gdanska."""
    zp = os.path.join(raw_base, "gtfs-static", "trojmiasto", "gdansk_gtfs.zip")
    routes = {}
    stops = {}
    trips_info = {}
    with zipfile.ZipFile(zp) as zf:
        with zf.open("routes.txt") as f:
            for r in csv.DictReader(l.decode("utf-8-sig", "ignore") for l in f):
                routes[r["route_id"]] = (r.get("route_short_name", "").strip().upper(), r.get("route_type", ""))
        with zf.open("stops.txt") as f:
            for r in csv.DictReader(l.decode("utf-8-sig", "ignore") for l in f):
                try:
                    stops[r["stop_id"]] = (float(r["stop_lat"]), float(r["stop_lon"]), normalize_polish(r["stop_name"]))
                except ValueError:
                    pass
        # Wybierz po 1 reprezentatywnym trip_id na (route_short_name, headsign_norm).
        chosen_tids = {}
        with zf.open("trips.txt") as f:
            for r in csv.DictReader(l.decode("utf-8-sig", "ignore") for l in f):
                ri = routes.get(r["route_id"])
                if not ri:
                    continue
                key = (ri[0], normalize_polish(r.get("trip_headsign", "")))
                if key not in chosen_tids:
                    chosen_tids[key] = r["trip_id"]
                    trips_info[r["trip_id"]] = key
        by_tid = defaultdict(list)
        with zf.open("stop_times.txt") as f:
            rdr = csv.reader(l.decode("utf-8-sig", "ignore") for l in f)
            hdr = next(rdr)
            ti, si, ai, sqi = hdr.index("trip_id"), hdr.index("stop_id"), hdr.index("arrival_time"), hdr.index("stop_sequence")
            for row in rdr:
                tid = row[ti]
                if tid not in trips_info:
                    continue
                st = stops.get(row[si])
                if not st:
                    continue
                hms = row[ai].split(":")
                if len(hms) != 3:
                    continue
                sec = int(hms[0]) * 3600 + int(hms[1]) * 60 + int(hms[2])
                by_tid[tid].append((int(row[sqi]), sec, st[0], st[1], st[2]))

    patterns = {}
    for tid, pts in by_tid.items():
        if len(pts) < 3:
            continue
        pts.sort()
        t0 = pts[0][1]
        patterns[trips_info[tid]] = [(p[1] - t0, p[2], p[3], p[4]) for p in pts]
    return patterns


def eval_gdansk_raw_gps(raw_base: str, artifact: dict, max_days: int = 16) -> dict:
    """Replays REAL instantaneous GPS snapshots from ZTM Gdansk `gps_*.parquet` (Dec 2026)!"""
    rng = random.Random(2026)
    st = load_city_static_gtfs(raw_base, "gdansk")
    weather_map = load_city_weather(raw_base, "gdansk")
    announcements = load_city_announcements(raw_base, "gdansk")
    patterns = load_gdansk_trip_schedules(raw_base)
    ann_epochs = [a[0] for a in announcements]

    files = sorted(glob.glob(os.path.join(raw_base, "extra", "gdansk_transit_delays", "gps_2026-12-*.parquet")))
    if not files:
        files = sorted(glob.glob(os.path.join(raw_base, "extra", "gdansk_transit_delays", "gps_*.parquet")))[-max_days:]
    files = files[:max_days]

    route_mode = st["route_mode"]
    stop_degree = st["stop_degree"]
    center_lat, center_lon, p90_radius_km = st["center_lat"], st["center_lon"], st["p90_radius_km"]

    X_rows, y_rows, km_rows, reg_rows, mode_rows = [], [], [], [], []
    CELL_LAT, CELL_LON = 0.016, 0.026

    for fp in files:
        tbl = pq.read_table(
            fp,
            columns=[
                "fetched_at", "vehicle_id", "route_short_name", "headsign",
                "scheduled_trip_start_time", "delay_seconds", "lat", "lon", "direction_deg",
            ],
        )
        # Grupuj po fetched_at (prawdziwe chwilowe migawki live!).
        fa = tbl["fetched_at"].to_pylist()
        vid = tbl["vehicle_id"].to_pylist()
        rsn = tbl["route_short_name"].to_pylist()
        hs = tbl["headsign"].to_pylist()
        st_time = tbl["scheduled_trip_start_time"].to_pylist()
        dly = tbl["delay_seconds"].to_pylist()
        lats = tbl["lat"].to_pylist()
        lons = tbl["lon"].to_pylist()
        degs = tbl["direction_deg"].to_pylist()

        snaps = defaultdict(list)
        for i in range(len(fa)):
            if fa[i] is None or st_time[i] is None or dly[i] is None or lats[i] is None or lons[i] is None:
                continue
            d_s = float(dly[i])
            if d_s < -300.0 or d_s > 3600.0:
                continue
            r_up = str(rsn[i] or "").strip().upper()
            m = route_mode.get(r_up)
            if m is None:
                continue
            snaps[fa[i]].append((vid[i], r_up, normalize_polish(str(hs[i] or "")), st_time[i].timestamp(), d_s, float(lats[i]), float(lons[i]), math.radians(float(degs[i] or 0.0)), m))

        snap_keys = sorted(snaps.keys())
        # Probkuj co ~25 min w dzien (06..22 czasu lokalnego).
        day_snaps = [k for k in snap_keys if 6 <= k.astimezone(WARSAW_TZ).hour <= 21]
        if len(day_snaps) > 22:
            idxs = np.linspace(0, len(day_snaps) - 1, 22, dtype=int)
            day_snaps = [day_snaps[i] for i in idxs]

        for sk in day_snaps:
            T = sk.timestamp()
            raw_v = snaps[sk]
            if len(raw_v) < 25:
                continue

            # Zbuduj obiekty live_vehicles dokladnie jak w liveTracker.snapshot()!
            live_v = []
            for v_id, r_up, hs_n, t0, d_s, la, lo, br, m in raw_v:
                pat = patterns.get((r_up, hs_n))
                cur_stop = ""
                edge = ""
                if pat:
                    # Najblizszy przystanek na wzorcu
                    best_i = min(range(len(pat)), key=lambda j: (pat[j][1] - la) ** 2 + (pat[j][2] - lo) ** 2)
                    cur_stop = pat[best_i][3]
                    if best_i > 0:
                        edge = f"{pat[best_i-1][3]}>{cur_stop}"
                live_v.append(
                    {
                        "tid": f"{v_id}_{int(t0)}",
                        "route": r_up,
                        "dir_key": f"{r_up}|{hs_n}",
                        "hs_n": hs_n,
                        "mode": m,
                        "lat": la,
                        "lon": lo,
                        "bearing": br,
                        "delay": d_s,
                        "t_start": t0,
                        "elapsed_min": max(1.0, (T - t0) / 60.0),
                        "cur_stop": cur_stop,
                        "edge": edge,
                    }
                )

            # Indeksy
            by_route = defaultdict(list)
            by_stop = defaultdict(list)
            by_edge = defaultdict(list)
            by_mode = {0: [], 1: []}
            grid = defaultdict(list)
            for v in live_v:
                by_route[v["route"]].append(v)
                if v["cur_stop"]:
                    by_stop[v["cur_stop"]].append(v)
                if v["edge"]:
                    by_edge[v["edge"]].append(v)
                by_mode[v["mode"]].append(v)
                grid[(int(math.floor(v["lat"] / CELL_LAT)), int(math.floor(v["lon"] / CELL_LON)))].append(v)

            local_dt = sk.astimezone(WARSAW_TZ)
            cal = calendar_features(local_dt)
            w = weather_map.get(int(T // 3600) * 3600)
            ann_r = bisect.bisect_right(ann_epochs, int(T))
            ann_l = bisect.bisect_left(ann_epochs, int(T) - 72 * 3600, 0, ann_r)
            line_em, line_det, city_em_3h, city_ann_24h = set(), set(), 0, 0
            for ai in range(ann_l, ann_r):
                ep_a, is_em, is_det, a_lines = announcements[ai]
                if T - ep_a <= 3 * 3600 and is_em:
                    city_em_3h += 1; line_em.update(a_lines)
                if T - ep_a <= 24 * 3600:
                    city_ann_24h += 1
                if is_det:
                    line_det.update(a_lines)

            # Wybierz cele scisle wewnatrz rozkladowego okna trasy (ZERO survivorship bias!).
            cands = []
            for v in live_v:
                pat = patterns.get((v["route"], v["hs_n"]))
                if not pat:
                    continue
                t_end = v["t_start"] + pat[-1][0]
                if v["t_start"] + 60.0 <= T <= t_end - 180.0:
                    cands.append((v, pat, t_end))
            if len(cands) < 4:
                continue
            chosen = rng.sample(cands, min(len(cands), 20))

            for u, pat, t_end in chosen:
                u_tid, u_route, u_dir, u_mode = u["tid"], u["route"], u["dir_key"], u["mode"]
                t_start = u["t_start"]
                scheds = [t_start + p[0] for p in pat]
                p_lats = [p[1] for p in pat]
                p_lons = [p[2] for p in pat]
                p_sn = [p[3] for p in pat]
                p_degs = [stop_degree.get(sn, 1) for sn in p_sn]
                p_br = [bearing_rad(p_lats[i], p_lons[i], p_lats[i + 1], p_lons[i + 1]) for i in range(len(pat) - 1)]
                p_br.append(p_br[-1] if p_br else 0.0)
                len_km = max(0.3, sum(haversine_m(p_lats[i], p_lons[i], p_lats[i + 1], p_lons[i + 1]) for i in range(len(pat) - 1)) / 1000.0)
                dur_min = max(2.0, (t_end - t_start) / 60.0)

                def vpos(ts):
                    si = bisect.bisect_right(scheds, ts) - 1
                    if si < 0: return p_lats[0], p_lons[0], p_br[0], p_degs[0], 0
                    if si >= len(scheds) - 1: return p_lats[-1], p_lons[-1], p_br[-1], p_degs[-1], len(scheds)
                    fr = max(0.0, min(1.0, (ts - scheds[si]) / max(1.0, scheds[si + 1] - scheds[si])))
                    return p_lats[si] + fr * (p_lats[si + 1] - p_lats[si]), p_lons[si] + fr * (p_lons[si + 1] - p_lons[si]), p_br[si], p_degs[si], si + 1

                u_lat, u_lon, u_bearing, cur_deg, stops_passed = vpos(T)
                elapsed_min = (T - t_start) / 60.0
                rem_min = (t_end - T) / 60.0
                sched_prog = max(-0.5, min(1.0, (T - t_start) / max(60.0, t_end - t_start)))
                t_eff_end = max(t_start, min(T, t_end))
                waypoints = [vpos(t_start + fw * (t_eff_end - t_start))[:3] for fw in (0.25, 0.50, 0.75, 1.0)]
                orig_lat, orig_lon = p_lats[0], p_lons[0]

                past_end = max(1, min(len(p_sn), stops_passed))
                past_stops_dist = {sn: (past_end - 1 - i) for i, sn in enumerate(p_sn[:past_end])}
                past_edges = {f"{p_sn[i]}>{p_sn[i+1]}" for i in range(max(0, past_end - 1))}
                ahead_stops = set(p_sn[past_end : min(len(p_sn), past_end + 4)])
                past_max_deg = float(max(p_degs[:past_end]))
                past_mean_deg = float(sum(p_degs[:past_end]) / past_end)
                rel_dist = (haversine_m(u_lat, u_lon, center_lat, center_lon) / 1000.0) / p90_radius_km
                is_inb = math.cos(u_bearing - bearing_rad(u_lat, u_lon, center_lat, center_lon))

                ugx, ugy = int(math.floor(u_lat / CELL_LAT)), int(math.floor(u_lon / CELL_LON))
                nearby = [v for dx in range(-2, 3) for dy in range(-2, 3) for v in grid.get((ugx + dx, ugy + dy), ())]
                wp_pools = [
                    [v for dx in (-1, 0, 1) for dy in (-1, 0, 1) for v in grid.get((int(math.floor(wl / CELL_LAT)) + dx, int(math.floor(wlo / CELL_LON)) + dy), ())]
                    for wl, wlo, _ in waypoints
                ]
                ogx, ogy = int(math.floor(orig_lat / CELL_LAT)), int(math.floor(orig_lon / CELL_LON))
                orig_pool = [v for dx in (-1, 0, 1) for dy in (-1, 0, 1) for v in grid.get((ogx + dx, ogy + dy), ())]

                # Headway z innych aktywnych kursow tej samej linii lub 15 min domyslnie
                same_starts = sorted(v["t_start"] for v in by_route[u_route] if v["dir_key"] == u_dir and v["tid"] != u_tid)
                gaps = [abs(t_start - s) / 60.0 for s in same_starts if abs(t_start - s) > 60]
                hw_min = min(60.0, max(2.0, min(gaps))) if gaps else 15.0

                for regime in ("A", "B"):
                    def vis(v):
                        if v["tid"] == u_tid: return False
                        if regime == "B" and v["route"] == u_route: return False
                        return True

                    mode_d = [v["delay"] for v in by_mode[u_mode] if vis(v)]
                    mode_r = [v["delay"] / max(5.0, v["elapsed_min"]) for v in by_mode[u_mode] if vis(v)]
                    all_d = [v["delay"] for v in live_v if vis(v)]
                    cm_cnt = float(len(mode_d))
                    cm_mean = sum(mode_d) / cm_cnt if mode_d else 0.0
                    cm_med = median_fast(mode_d)
                    cm_p75 = quantile_fast(mode_d, 0.75)
                    cm_p90 = quantile_fast(mode_d, 0.90)
                    cm_std = std_fast(mode_d)
                    cm_l2 = sum(1 for d in mode_d if d >= 120.0) / max(1.0, cm_cnt)
                    cm_l5 = sum(1 for d in mode_d if d >= 300.0) / max(1.0, cm_cnt)
                    cm_rp = median_fast(mode_r) * max(1.0, elapsed_min) if mode_r else 0.0
                    ca_mean = sum(all_d) / len(all_d) if all_d else 0.0

                    sd_v = [v for v in by_route[u_route] if v["dir_key"] == u_dir and vis(v)] if regime != "B" else []
                    opp_d = [v["delay"] for v in by_route[u_route] if v["dir_key"] != u_dir and vis(v)] if regime != "B" else []
                    if sd_v:
                        sd_cnt = float(len(sd_v))
                        sdd = [v["delay"] for v in sd_v]
                        ws, wds, rates = 0.0, 0.0, []
                        ah_b, bh_b = None, None
                        for v in sd_v:
                            dts = (t_start - v["t_start"]) / 60.0
                            wv = math.exp(-abs(dts) / 18.0)
                            ws += wv; wds += wv * v["delay"]
                            rates.append(v["delay"] / max(5.0, v["elapsed_min"]))
                            if dts > 0.2 and (ah_b is None or dts < ah_b[0]): ah_b = (dts, v["delay"])
                            elif dts < -0.2 and (bh_b is None or -dts < bh_b[0]): bh_b = (-dts, v["delay"])
                        sd_wd = wds / max(1e-6, ws)
                        sd_med, sd_p90, sd_std = median_fast(sdd), quantile_fast(sdd, 0.90), std_fast(sdd)
                        sd_ah_d, sd_ah_g = (ah_b[1], min(90.0, ah_b[0])) if ah_b else (sd_wd, 45.0)
                        sd_bh_d, sd_bh_g = (bh_b[1], min(90.0, bh_b[0])) if bh_b else (sd_wd, 45.0)
                        sd_rp = median_fast(rates) * max(1.0, elapsed_min)
                    else:
                        sd_cnt = sd_wd = sd_med = sd_p90 = sd_std = sd_ah_d = sd_bh_d = sd_rp = 0.0
                        sd_ah_g = sd_bh_g = 60.0
                    opp_cnt, opp_med = float(len(opp_d)), median_fast(opp_d)

                    pe_d = [v["delay"] for e in past_edges for v in by_edge.get(e, ()) if v["route"] != u_route and v["mode"] == u_mode and vis(v)]
                    pe_cnt = float(len(pe_d)); pe_mean = sum(pe_d) / pe_cnt if pe_d else 0.0
                    ps_d, ps_all, cr_r = [], [], []
                    ps_ws, ps_wd = 0.0, 0.0
                    for sn, sb in past_stops_dist.items():
                        dec = math.exp(-sb / 5.0)
                        for v in by_stop.get(sn, ()):
                            if v["route"] == u_route or not vis(v): continue
                            ps_all.append(v["delay"])
                            if v["mode"] == u_mode:
                                ps_d.append(v["delay"]); ps_ws += dec; ps_wd += dec * v["delay"]
                                cr_r.append(v["delay"] / max(5.0, v["elapsed_min"]))
                    ps_cnt = float(len(ps_d))
                    ps_rec = ps_wd / ps_ws if ps_ws > 0 else 0.0
                    ps_p90 = quantile_fast(ps_d, 0.90)
                    ps_max = max(ps_d) if ps_d else 0.0
                    ps_all_m = sum(ps_all) / len(ps_all) if ps_all else 0.0
                    corr_rp = median_fast(cr_r) * max(1.0, elapsed_min) if cr_r else 0.0
                    ah_d_l = [v["delay"] for sn in ahead_stops for v in by_stop.get(sn, ()) if v["route"] != u_route and v["mode"] == u_mode and vis(v)]
                    ah_d = sum(ah_d_l) / len(ah_d_l) if ah_d_l else 0.0

                    sp500, sp500_al = [], []
                    s15w = s15wd = s15aw = s15awd = s15xw = s15xwd = s35w = s35wd = 0.0
                    s15c = s15ac = 0
                    for v in nearby:
                        if not vis(v): continue
                        dm = haversine_m(u_lat, u_lon, v["lat"], v["lon"])
                        if dm > 3500.0: continue
                        ch = math.cos(v["bearing"] - u_bearing)
                        iv = 1.0 / (dm + 150.0)
                        if v["mode"] == u_mode:
                            s35w += iv; s35wd += iv * v["delay"]
                            if dm <= 1500.0:
                                s15c += 1; s15w += iv; s15wd += iv * v["delay"]
                                if ch > 0.5: s15ac += 1; s15aw += iv; s15awd += iv * v["delay"]
                            if dm <= 500.0:
                                sp500.append(v["delay"])
                                if ch > 0.5: sp500_al.append(v["delay"])
                        elif dm <= 1500.0:
                            s15xw += iv; s15xwd += iv * v["delay"]
                    sp500_c = float(len(sp500)); sp500_m = sum(sp500) / sp500_c if sp500 else 0.0
                    sp500_am = sum(sp500_al) / len(sp500_al) if sp500_al else sp500_m
                    sp15 = s15wd / s15w if s15w > 0 else 0.0
                    sp15a = s15awd / s15aw if s15aw > 0 else 0.0
                    sp15x = s15xwd / s15xw if s15xw > 0 else 0.0
                    sp35 = s35wd / s35w if s35w > 0 else 0.0

                    wp_rates, wp_ds = [], []
                    sp_mid = sp15
                    for wi, ((wl, wlo, wb), wpl) in enumerate(zip(waypoints, wp_pools)):
                        ww = wwd = wwr = 0.0
                        for v in wpl:
                            if v["mode"] != u_mode or not vis(v): continue
                            dm = haversine_m(wl, wlo, v["lat"], v["lon"])
                            if dm <= 1200.0:
                                ab = 1.4 if math.cos(v["bearing"] - wb) > 0.4 else 0.85
                                iv = ab / (dm + 150.0)
                                ww += iv; wwd += iv * v["delay"]; wwr += iv * (v["delay"] / max(5.0, v["elapsed_min"]))
                        if ww > 0:
                            wp_ds.append(wwd / ww); wp_rates.append(wwr / ww)
                            if wi == 1: sp_mid = wwd / ww
                    path_int = (sum(wp_rates) / len(wp_rates)) * max(1.0, elapsed_min) if wp_rates else cm_rp
                    path_max = max(wp_ds) if wp_ds else sp15

                    ow = owd = 0.0
                    for v in orig_pool:
                        if v["mode"] != u_mode or not vis(v): continue
                        dm = haversine_m(orig_lat, orig_lon, v["lat"], v["lon"])
                        if dm <= 1000.0:
                            iv = 1.0 / (dm + 150.0); ow += iv; owd += iv * v["delay"]
                    sp_orig = owd / ow if ow > 0 else sp15

                    if w is not None:
                        w_av, tc, pr, sn, wsev = 1.0, w[0], w[1], w[2], w[3]
                        is_frz = 1.0 if tc <= 0.5 else 0.0
                    else:
                        w_av, tc, pr, sn, wsev, is_frz = 0.0, 10.0, 0.0, 0.0, 0.0, 0.0

                    fv = [
                        float(u_mode), 0.0, sched_prog, elapsed_min, rem_min, dur_min,
                        float(len(pat)), float(stops_passed), hw_min, len_km, min(80.0, len_km / (dur_min / 60.0)),
                        len(pat) / len_km, rel_dist, float(cur_deg), past_max_deg, past_mean_deg, is_inb,
                        sd_cnt, sd_wd, sd_med, sd_p90, sd_std, sd_ah_d, sd_ah_g, sd_bh_d, sd_bh_g, sd_rp, opp_cnt, opp_med,
                        pe_cnt, pe_mean, ps_cnt, ps_rec, ps_p90, ps_max, ps_all_m, ah_d, corr_rp,
                        sp500_c, sp500_m, sp500_am, float(s15c), sp15, float(s15ac), sp15a, sp15x, sp35, sp_mid, sp_orig, path_int, path_max,
                        cm_cnt, cm_mean, cm_med, cm_p75, cm_p90, cm_std, cm_l2, cm_l5, ca_mean, cm_rp,
                        cal["hour_sin"], cal["hour_cos"], cal["hour2_sin"], cal["hour2_cos"],
                        cal["dow_sin"], cal["dow_cos"], cal["is_saturday"], cal["is_sunday_or_holiday"],
                        cal["is_friday"], cal["is_polish_holiday"], cal["is_bridge_day"], cal["is_summer_break"],
                        cal["month_sin"], cal["month_cos"],
                        w_av, tc, is_frz, pr, sn, wsev,
                        1.0 if u_route in line_em else 0.0, 1.0 if u_route in line_det else 0.0,
                        float(min(30, city_em_3h)), float(min(60, city_ann_24h)),
                    ]
                    assert len(fv) == len(FEATURE_NAMES)
                    X_rows.append(fv)
                    y_rows.append(u["delay"])
                    reg_rows.append(regime)
                    mode_rows.append(u_mode)

                    # Obecny baseline Kilometr
                    km_b = 0.0
                    if u_mode == 0:
                        ev = [max(0.0, v["delay"]) for v in sd_v if abs(v["t_start"] - t_start) <= 2700.0]
                        if len(ev) < 2:
                            for e in past_edges:
                                oe = [max(0.0, v["delay"]) for v in by_edge.get(e, ()) if v["mode"] == 0 and vis(v) and abs(v["t_start"] - t_start) <= 2700.0]
                                if len(oe) >= 2: ev = oe; break
                        if len(ev) >= 2:
                            est = round(median_fast(ev) * 0.8)
                            if est >= 120.0: km_b = float(est)
                    km_rows.append(km_b)

    X = np.asarray(X_rows, dtype=np.float32)
    y = np.asarray(y_rows, dtype=np.float32)
    km = np.asarray(km_rows, dtype=np.float32)
    reg = np.asarray(reg_rows)
    mod = np.asarray(mode_rows)

    pred, q10, q90 = predict_mobile_json(artifact, X)
    cal = artifact["calibration"]
    d_cqr = np.where(reg == "A", cal["cqr_delta_A"], cal["cqr_delta_B"])
    q10_c, q90_c = q10 - d_cqr, q90 + d_cqr

    def summarize(mask):
        yt, yp, yk = y[mask], pred[mask], km[mask]
        ss_res = float(np.sum((yp - yt) ** 2))
        ss_tot = float(np.sum((yt - np.mean(yt)) ** 2))
        return {
            "n": int(np.sum(mask)),
            "zero_mae": round(float(np.mean(np.abs(yt))), 2),
            "kilometr_old_mae": round(float(np.mean(np.abs(yk - yt))), 2),
            "mobile_mae": round(float(np.mean(np.abs(yp - yt))), 2),
            "mobile_r2": round(1.0 - ss_res / max(1e-6, ss_tot), 4),
            "within_120s": round(float(np.mean(np.abs(yp - yt) <= 120.0)), 4),
            "cov80": round(float(np.mean((yt >= q10_c[mask]) & (yt <= q90_c[mask]))), 4),
        }

    return {
        "source": "ZTM Gdansk raw instantaneous live GPS snapshots (gps_2026-12-*.parquet)",
        "all": summarize(np.ones(len(y), dtype=bool)),
        "regime_A": summarize(reg == "A"),
        "regime_B": summarize(reg == "B"),
        "tram": summarize(mod == 1),
        "bus": summarize(mod == 0),
    }


def eval_krakow_ztp_2026(raw_base: str, artifact: dict) -> dict:
    """Niezalezny benchmark na bezposrednim feedzie ZTP Krakow (3,44 mln wierszy, grudzien 2026)."""
    rng = random.Random(2027)
    st = load_city_static_gtfs(raw_base, "krakow")
    weather_map = load_city_weather(raw_base, "krakow")
    announcements = load_city_announcements(raw_base, "krakow")
    ann_epochs = [a[0] for a in announcements]
    stop_id_coords = st["stop_id_coords"]
    stop_degree = st["stop_degree"]
    center_lat, center_lon, p90_radius_km = st["center_lat"], st["center_lon"], st["p90_radius_km"]

    # Dodatkowe mapowanie stop_id -> (lat, lon, norm_name) tez bez prefiksu "stop_XXX_".
    short_stop = {}
    for sid, val in stop_id_coords.items():
        short_stop[sid] = val
        if "_" in sid:
            short_stop[sid.split("_")[-1]] = val

    p = os.path.join(raw_base, "extra", "krakow_2026", "dataset.parquet")
    tbl = pq.read_table(
        p,
        columns=["vehicle_type", "linia", "kierunek", "trip_id", "service_date", "stop_sequence", "stop_id", "est_ts", "planned_ts", "delay_s"],
    )
    vt = tbl["vehicle_type"].to_pylist()
    lin = tbl["linia"].to_pylist()
    kier = tbl["kierunek"].to_pylist()
    tid = tbl["trip_id"].to_pylist()
    sdate = tbl["service_date"].to_pylist()
    seq = tbl["stop_sequence"].to_pylist()
    sid_l = tbl["stop_id"].to_pylist()
    est_l = tbl["est_ts"].to_pylist()
    pln_l = tbl["planned_ts"].to_pylist()
    dly_l = tbl["delay_s"].to_pylist()

    by_day = defaultdict(lambda: defaultdict(list))
    tmeta = {}
    for i in range(len(vt)):
        d_s = dly_l[i]
        if d_s is None or d_s < -300 or d_s > 3600 or est_l[i] is None or pln_l[i] is None:
            continue
        sc = short_stop.get(str(sid_l[i]))
        if sc is None:
            continue
        mode = 1 if vt[i] == "tram" else 0
        key = f"{sdate[i]}|{tid[i]}"
        if key not in tmeta:
            r_up = str(lin[i] or "").strip().upper()
            tmeta[key] = (r_up, f"{r_up}|{normalize_polish(str(kier[i] or ''))[:24]}", mode)
        by_day[str(sdate[i])][key].append((int(seq[i]), pln_l[i].timestamp(), est_l[i].timestamp(), float(d_s), sc[0], sc[1], sc[2]))

    X_rows, y_rows, km_rows, reg_rows, mode_rows = [], [], [], [], []
    CELL_LAT, CELL_LON = 0.016, 0.026

    for day_s in sorted(by_day.keys()):
        day_trips = {}
        dir_starts = defaultdict(list)
        all_obs = []
        for tkey, pts in by_day[day_s].items():
            if len(pts) < 4:
                continue
            pts.sort(key=lambda x: x[0])
            r_up, dkey, mode = tmeta[tkey]
            scheds = [x[1] for x in pts]
            obs_ts = [x[2] for x in pts]
            dlys = [x[3] for x in pts]
            lats = [x[4] for x in pts]
            lons = [x[5] for x in pts]
            snorms = [x[6] for x in pts]
            degs = [stop_degree.get(sn, 1) for sn in snorms]
            brs = [bearing_rad(lats[j], lons[j], lats[j + 1], lons[j + 1]) for j in range(len(pts) - 1)]
            brs.append(brs[-1] if brs else 0.0)
            len_km = max(0.3, sum(haversine_m(lats[j], lons[j], lats[j + 1], lons[j + 1]) for j in range(len(pts) - 1)) / 1000.0)
            dur_min = max(2.0, (scheds[-1] - scheds[0]) / 60.0)
            day_trips[tkey] = {
                "tid": tkey, "route": r_up, "dir_key": dkey, "mode": mode,
                "scheds": scheds, "obs_ts": obs_ts, "delays": dlys, "lats": lats, "lons": lons,
                "snorms": snorms, "degs": degs, "bearings": brs,
                "t_start": scheds[0], "t_end": scheds[-1], "dur_min": dur_min, "len_km": len_km,
                "speed_kmh": min(80.0, len_km / (dur_min / 60.0)), "stop_density": len(pts) / len_km,
                "obs_min": obs_ts[0], "obs_max": obs_ts[-1], "headway_min": 15.0,
            }
            dir_starts[dkey].append((scheds[0], tkey))
            all_obs.extend((obs_ts[0], obs_ts[-1]))
        if len(day_trips) < 50:
            continue
        for dk, lst in dir_starts.items():
            lst.sort()
            for j, (st0, tk) in enumerate(lst):
                if j > 0:
                    day_trips[tk]["headway_min"] = min(60.0, max(1.0, (st0 - lst[j - 1][0]) / 60.0))

        dmin, dmax = float(np.percentile(all_obs, 3)) + 600.0, float(np.percentile(all_obs, 97)) - 300.0
        if dmax - dmin < 3600.0:
            continue
        snaps = np.linspace(dmin, dmax, 18)
        tlist = list(day_trips.values())
        for T in snaps:
            live_v, cands = [], []
            for tr in tlist:
                if tr["obs_min"] > T or tr["obs_max"] < T - 240.0:
                    continue
                idx = bisect.bisect_right(tr["obs_ts"], T) - 1
                if idx < 0 or T - tr["obs_ts"][idx] > 240.0:
                    continue
                v_d = tr["delays"][idx]
                p_st = tr["snorms"][idx - 1] if idx > 0 else ""
                c_st = tr["snorms"][idx]
                live_v.append({
                    "tid": tr["tid"], "route": tr["route"], "dir_key": tr["dir_key"], "mode": tr["mode"],
                    "lat": tr["lats"][idx], "lon": tr["lons"][idx], "bearing": tr["bearings"][idx],
                    "delay": v_d, "t_start": tr["t_start"], "elapsed_min": max(1.0, (T - tr["t_start"]) / 60.0),
                    "cur_stop": c_st, "edge": f"{p_st}>{c_st}" if p_st else "",
                })
                if len(tr["obs_ts"]) >= 5 and tr["t_start"] + 60.0 <= T <= tr["t_end"] - 180.0:
                    if idx + 1 < len(tr["obs_ts"]) and tr["obs_ts"][idx + 1] - tr["obs_ts"][idx] <= 600.0:
                        al = (T - tr["obs_ts"][idx]) / max(1.0, tr["obs_ts"][idx + 1] - tr["obs_ts"][idx])
                        cands.append((tr, tr["delays"][idx] + al * (tr["delays"][idx + 1] - tr["delays"][idx])))
            if len(live_v) < 20 or len(cands) < 4:
                continue
            by_route, by_stop, by_edge, by_mode, grid = defaultdict(list), defaultdict(list), defaultdict(list), {0: [], 1: []}, defaultdict(list)
            for v in live_v:
                by_route[v["route"]].append(v); by_stop[v["cur_stop"]].append(v)
                if v["edge"]: by_edge[v["edge"]].append(v)
                by_mode[v["mode"]].append(v)
                grid[(int(math.floor(v["lat"] / CELL_LAT)), int(math.floor(v["lon"] / CELL_LON)))].append(v)
            cal = calendar_features(dt.datetime.fromtimestamp(T, tz=WARSAW_TZ))
            w = weather_map.get(int(T // 3600) * 3600)
            ann_r = bisect.bisect_right(ann_epochs, int(T))
            ann_l = bisect.bisect_left(ann_epochs, int(T) - 72 * 3600, 0, ann_r)
            line_em, line_det, city_em_3h, city_ann_24h = set(), set(), 0, 0
            for ai in range(ann_l, ann_r):
                ep_a, is_em, is_det, a_lines = announcements[ai]
                if T - ep_a <= 3 * 3600 and is_em: city_em_3h += 1; line_em.update(a_lines)
                if T - ep_a <= 24 * 3600: city_ann_24h += 1
                if is_det: line_det.update(a_lines)

            for tr, true_y in rng.sample(cands, min(len(cands), 20)):
                u_tid, u_route, u_dir, u_mode = tr["tid"], tr["route"], tr["dir_key"], tr["mode"]
                scheds, lats, lons, snorms, degs, brs = tr["scheds"], tr["lats"], tr["lons"], tr["snorms"], tr["degs"], tr["bearings"]
                def vpos(ts):
                    si = bisect.bisect_right(scheds, ts) - 1
                    if si < 0: return lats[0], lons[0], brs[0], degs[0], 0
                    if si >= len(scheds) - 1: return lats[-1], lons[-1], brs[-1], degs[-1], len(scheds)
                    fr = max(0.0, min(1.0, (ts - scheds[si]) / max(1.0, scheds[si + 1] - scheds[si])))
                    return lats[si] + fr * (lats[si + 1] - lats[si]), lons[si] + fr * (lons[si + 1] - lons[si]), brs[si], degs[si], si + 1
                u_lat, u_lon, u_br, cur_deg, spass = vpos(T)
                ela = (T - tr["t_start"]) / 60.0; rem = (tr["t_end"] - T) / 60.0
                prog = max(-0.5, min(1.0, (T - tr["t_start"]) / max(60.0, tr["t_end"] - tr["t_start"])))
                teff = max(tr["t_start"], min(T, tr["t_end"]))
                wps = [vpos(tr["t_start"] + fw * (teff - tr["t_start"]))[:3] for fw in (0.25, 0.50, 0.75, 1.0)]
                pend = max(1, min(len(snorms), spass))
                pstd = {sn: (pend - 1 - j) for j, sn in enumerate(snorms[:pend])}
                pedges = {f"{snorms[j]}>{snorms[j+1]}" for j in range(max(0, pend - 1))}
                astops = set(snorms[pend : min(len(snorms), pend + 4)])
                ugx, ugy = int(math.floor(u_lat / CELL_LAT)), int(math.floor(u_lon / CELL_LON))
                nearby = [v for dx in range(-2, 3) for dy in range(-2, 3) for v in grid.get((ugx + dx, ugy + dy), ())]
                wp_pools = [[v for dx in (-1, 0, 1) for dy in (-1, 0, 1) for v in grid.get((int(math.floor(wl / CELL_LAT)) + dx, int(math.floor(wlo / CELL_LON)) + dy), ())] for wl, wlo, _ in wps]
                ogx, ogy = int(math.floor(lats[0] / CELL_LAT)), int(math.floor(lons[0] / CELL_LON))
                opool = [v for dx in (-1, 0, 1) for dy in (-1, 0, 1) for v in grid.get((ogx + dx, ogy + dy), ())]
                for regime in ("A", "B"):
                    def vis(v):
                        if v["tid"] == u_tid: return False
                        if regime == "B" and v["route"] == u_route: return False
                        return True
                    md = [v["delay"] for v in by_mode[u_mode] if vis(v)]
                    mr = [v["delay"] / max(5.0, v["elapsed_min"]) for v in by_mode[u_mode] if vis(v)]
                    ad = [v["delay"] for v in live_v if vis(v)]
                    cmc = float(len(md)); cmm = sum(md) / cmc if md else 0.0
                    cmrp = median_fast(mr) * max(1.0, ela) if mr else 0.0
                    sdv = [v for v in by_route[u_route] if v["dir_key"] == u_dir and vis(v)] if regime != "B" else []
                    opd = [v["delay"] for v in by_route[u_route] if v["dir_key"] != u_dir and vis(v)] if regime != "B" else []
                    if sdv:
                        sdc = float(len(sdv)); sdd = [v["delay"] for v in sdv]; ws = wds = 0.0; rts = []; ahb = bhb = None
                        for v in sdv:
                            dts = (tr["t_start"] - v["t_start"]) / 60.0; wv = math.exp(-abs(dts) / 18.0)
                            ws += wv; wds += wv * v["delay"]; rts.append(v["delay"] / max(5.0, v["elapsed_min"]))
                            if dts > 0.2 and (ahb is None or dts < ahb[0]): ahb = (dts, v["delay"])
                            elif dts < -0.2 and (bhb is None or -dts < bhb[0]): bhb = (-dts, v["delay"])
                        sdwd = wds / max(1e-6, ws); sdmed, sdp90, sdstd = median_fast(sdd), quantile_fast(sdd, 0.9), std_fast(sdd)
                        sdah, sdahg = (ahb[1], min(90.0, ahb[0])) if ahb else (sdwd, 45.0)
                        sdbh, sdbhg = (bhb[1], min(90.0, bhb[0])) if bhb else (sdwd, 45.0)
                        sdrp = median_fast(rts) * max(1.0, ela)
                    else:
                        sdc = sdwd = sdmed = sdp90 = sdstd = sdah = sdbh = sdrp = 0.0; sdahg = sdbhg = 60.0
                    ped = [v["delay"] for e in pedges for v in by_edge.get(e, ()) if v["route"] != u_route and v["mode"] == u_mode and vis(v)]
                    psd, psa, crr = [], [], []; pws = pwd = 0.0
                    for sn, sb in pstd.items():
                        dec = math.exp(-sb / 5.0)
                        for v in by_stop.get(sn, ()):
                            if v["route"] == u_route or not vis(v): continue
                            psa.append(v["delay"])
                            if v["mode"] == u_mode: psd.append(v["delay"]); pws += dec; pwd += dec * v["delay"]; crr.append(v["delay"] / max(5.0, v["elapsed_min"]))
                    ahdl = [v["delay"] for sn in astops for v in by_stop.get(sn, ()) if v["route"] != u_route and v["mode"] == u_mode and vis(v)]
                    sp5, sp5a = [], []; s15w = s15wd = s15aw = s15awd = s15xw = s15xwd = s35w = s35wd = 0.0; s15c = s15ac = 0
                    for v in nearby:
                        if not vis(v): continue
                        dm = haversine_m(u_lat, u_lon, v["lat"], v["lon"])
                        if dm > 3500.0: continue
                        ch = math.cos(v["bearing"] - u_br); iv = 1.0 / (dm + 150.0)
                        if v["mode"] == u_mode:
                            s35w += iv; s35wd += iv * v["delay"]
                            if dm <= 1500.0:
                                s15c += 1; s15w += iv; s15wd += iv * v["delay"]
                                if ch > 0.5: s15ac += 1; s15aw += iv; s15awd += iv * v["delay"]
                            if dm <= 500.0:
                                sp5.append(v["delay"])
                                if ch > 0.5: sp5a.append(v["delay"])
                        elif dm <= 1500.0:
                            s15xw += iv; s15xwd += iv * v["delay"]
                    sp5m = sum(sp5) / len(sp5) if sp5 else 0.0
                    sp15 = s15wd / s15w if s15w > 0 else 0.0
                    wpr, wpd = [], []; spm = sp15
                    for wi, ((wl, wlo, wb), wpl) in enumerate(zip(wps, wp_pools)):
                        ww = wwd = wwr = 0.0
                        for v in wpl:
                            if v["mode"] != u_mode or not vis(v): continue
                            dm = haversine_m(wl, wlo, v["lat"], v["lon"])
                            if dm <= 1200.0:
                                iv = (1.4 if math.cos(v["bearing"] - wb) > 0.4 else 0.85) / (dm + 150.0)
                                ww += iv; wwd += iv * v["delay"]; wwr += iv * (v["delay"] / max(5.0, v["elapsed_min"]))
                        if ww > 0:
                            wpd.append(wwd / ww); wpr.append(wwr / ww)
                            if wi == 1: spm = wwd / ww
                    ow = owd = 0.0
                    for v in opool:
                        if v["mode"] != u_mode or not vis(v): continue
                        dm = haversine_m(lats[0], lons[0], v["lat"], v["lon"])
                        if dm <= 1000.0: iv = 1.0 / (dm + 150.0); ow += iv; owd += iv * v["delay"]
                    w_av, tc, pr, sn, wsev, is_frz = (1.0, w[0], w[1], w[2], w[3], 1.0 if w[0] <= 0.5 else 0.0) if w else (0.0, 10.0, 0.0, 0.0, 0.0, 0.0)
                    fv = [
                        float(u_mode), 0.0, prog, ela, rem, tr["dur_min"], float(len(scheds)), float(spass), tr["headway_min"],
                        tr["len_km"], tr["speed_kmh"], tr["stop_density"],
                        (haversine_m(u_lat, u_lon, center_lat, center_lon) / 1000.0) / p90_radius_km,
                        float(cur_deg), float(max(degs[:pend])), float(sum(degs[:pend]) / pend),
                        math.cos(u_br - bearing_rad(u_lat, u_lon, center_lat, center_lon)),
                        sdc, sdwd, sdmed, sdp90, sdstd, sdah, sdahg, sdbh, sdbhg, sdrp, float(len(opd)), median_fast(opd),
                        float(len(ped)), sum(ped) / len(ped) if ped else 0.0, float(len(psd)), pwd / pws if pws > 0 else 0.0,
                        quantile_fast(psd, 0.9), max(psd) if psd else 0.0, sum(psa) / len(psa) if psa else 0.0,
                        sum(ahdl) / len(ahdl) if ahdl else 0.0, median_fast(crr) * max(1.0, ela) if crr else 0.0,
                        float(len(sp5)), sp5m, sum(sp5a) / len(sp5a) if sp5a else sp5m, float(s15c), sp15, float(s15ac),
                        s15awd / s15aw if s15aw > 0 else 0.0, s15xwd / s15xw if s15xw > 0 else 0.0,
                        s35wd / s35w if s35w > 0 else 0.0, spm, owd / ow if ow > 0 else sp15,
                        (sum(wpr) / len(wpr)) * max(1.0, ela) if wpr else cmrp, max(wpd) if wpd else sp15,
                        cmc, cmm, median_fast(md), quantile_fast(md, 0.75), quantile_fast(md, 0.9), std_fast(md),
                        sum(1 for d in md if d >= 120.0) / max(1.0, cmc), sum(1 for d in md if d >= 300.0) / max(1.0, cmc),
                        sum(ad) / len(ad) if ad else 0.0, cmrp,
                        cal["hour_sin"], cal["hour_cos"], cal["hour2_sin"], cal["hour2_cos"], cal["dow_sin"], cal["dow_cos"],
                        cal["is_saturday"], cal["is_sunday_or_holiday"], cal["is_friday"], cal["is_polish_holiday"],
                        cal["is_bridge_day"], cal["is_summer_break"], cal["month_sin"], cal["month_cos"],
                        w_av, tc, is_frz, pr, sn, wsev,
                        1.0 if u_route in line_em else 0.0, 1.0 if u_route in line_det else 0.0,
                        float(min(30, city_em_3h)), float(min(60, city_ann_24h)),
                    ]
                    X_rows.append(fv); y_rows.append(true_y); reg_rows.append(regime); mode_rows.append(u_mode)
                    km_b = 0.0
                    if u_mode == 0:
                        ev = [max(0.0, v["delay"]) for v in sdv if abs(v["t_start"] - tr["t_start"]) <= 2700.0]
                        if len(ev) < 2:
                            for e in pedges:
                                oe = [max(0.0, v["delay"]) for v in by_edge.get(e, ()) if v["mode"] == 0 and vis(v) and abs(v["t_start"] - tr["t_start"]) <= 2700.0]
                                if len(oe) >= 2: ev = oe; break
                        if len(ev) >= 2:
                            est = round(median_fast(ev) * 0.8)
                            if est >= 120.0: km_b = float(est)
                    km_rows.append(km_b)

    X, y, km = np.asarray(X_rows, dtype=np.float32), np.asarray(y_rows, dtype=np.float32), np.asarray(km_rows, dtype=np.float32)
    reg, mod = np.asarray(reg_rows), np.asarray(mode_rows)
    pred, q10, q90 = predict_mobile_json(artifact, X)
    cal = artifact["calibration"]
    dc = np.where(reg == "A", cal["cqr_delta_A"], cal["cqr_delta_B"])
    q10c, q90c = q10 - dc, q90 + dc

    def sm(mask):
        yt, yp, yk = y[mask], pred[mask], km[mask]
        ss_r = float(np.sum((yp - yt) ** 2)); ss_t = float(np.sum((yt - np.mean(yt)) ** 2))
        return {
            "n": int(np.sum(mask)),
            "zero_mae": round(float(np.mean(np.abs(yt))), 2),
            "kilometr_old_mae": round(float(np.mean(np.abs(yk - yt))), 2),
            "mobile_mae": round(float(np.mean(np.abs(yp - yt))), 2),
            "mobile_r2": round(1.0 - ss_r / max(1e-6, ss_t), 4),
            "within_120s": round(float(np.mean(np.abs(yp - yt) <= 120.0)), 4),
            "cov80": round(float(np.mean((yt >= q10c[mask]) & (yt <= q90c[mask]))), 4),
        }

    return {
        "source": "ZTP Krakow direct bus+tram feed (extra/krakow_2026/dataset.parquet, 3.44M rows)",
        "all": sm(np.ones(len(y), dtype=bool)),
        "regime_A": sm(reg == "A"),
        "regime_B": sm(reg == "B"),
        "tram": sm(mod == 1),
        "bus": sm(mod == 0),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-base", default=os.path.expanduser("~/kilometr-datasets/raw"))
    ap.add_argument("--artifact", default=os.path.expanduser("~/kilometr-ml/results/ut_nowcast_mobile_v2.json"))
    ap.add_argument("--out", default=os.path.expanduser("~/kilometr-ml/results/external_benchmark.json"))
    args = ap.parse_args()

    with open(args.artifact) as f:
        artifact = json.load(f)

    gdansk_res = eval_gdansk_raw_gps(args.raw_base, artifact, max_days=16)
    krakow_res = eval_krakow_ztp_2026(args.raw_base, artifact)
    out = {"gdansk_raw_gps": gdansk_res, "krakow_ztp_2026": krakow_res}
    print("=== EXTERNAL REAL-TIME CROSS-SOURCE BENCHMARK (GDANSK + KRAKOW) ===")
    print(json.dumps(out, indent=2))
    with open(args.out, "w") as f:
        json.dump(out, f, indent=2)


if __name__ == "__main__":
    main()
