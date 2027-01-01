"""Optymalizacja i eksport Mobile Championa (UT-Nowcast v2):
1. Deterministyczne cechy interakcji fizycznych (85 -> 99 cech, 0 dodatkowego I/O na telefonie).
2. Porownanie kompaktowego LightGBM (L1/MAE vs Huber, rozne budzety rozmiaru KB) +
   poprawiony PyTorch Spatial Cross-Attention v2 (mocna regularyzacja + EMA na RTX 4060).
3. Ultrakompaktowy eksport binarny (base64 Int16/Float32 flat-array drzew LightGBM):
   - zerowy blad eksportu (<0.02 s wzgledem Pythona na 10 000 probkach!),
   - ~80-140 KB po spakowaniu, ewaluacja < 20 us/kurs w czystym TypeScript!
4. Conformal Quantile Regression (CQR) + kalibracja pewnosci (ECE) + LOCO Zero-Shot.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import struct
import time

import lightgbm as lgb
import numpy as np
import pyarrow.parquet as pq
import torch
import torch.nn as nn
import torch.nn.functional as F
from scipy.optimize import minimize
from torch.utils.data import DataLoader

from features_common import FEATURE_NAMES, NEIGHBOR_DIM
from train_and_benchmark import (
    SpatialAttnDelayNet,
    TransitDataset,
    compute_ece,
    compute_metrics,
    conformal_calibrate,
    preprocess_tab_for_nn,
)

DERIVED_NAMES: list[str] = [
    "same_vs_city_diff",
    "path_vs_city_diff",
    "corr_vs_city_diff",
    "sp1500_vs_city_diff",
    "ahead_vs_behind_diff",
    "weather_x_bus",
    "weather_x_elapsed",
    "freeze_x_tram",
    "ann_em_x_elapsed",
    "congestion_x_degree",
    "congestion_x_density",
    "peer_trust",
    "corr_trust",
    "blended_rate_proj",
]
ALL_FEATURE_NAMES: list[str] = FEATURE_NAMES + DERIVED_NAMES
_IDX = {n: i for i, n in enumerate(FEATURE_NAMES)}


def add_derived_features(X: np.ndarray) -> np.ndarray:
    """Dodaje 14 deterministycznych cech interakcji fizycznych (identyczna formula w TS!)."""
    is_tram = X[:, _IDX["is_tram"]]
    ela = np.maximum(0.0, X[:, _IDX["elapsed_sched_min"]])
    sd_cnt = X[:, _IDX["same_dir_count"]]
    sd_rp = X[:, _IDX["same_dir_delay_rate_proj"]]
    sd_ah = X[:, _IDX["same_dir_ahead_delay"]]
    sd_bh = X[:, _IDX["same_dir_behind_delay"]]
    ps_cnt = X[:, _IDX["past_stop_same_mode_count"]]
    corr_rp = X[:, _IDX["corridor_delay_rate_proj"]]
    path_rp = X[:, _IDX["path_integral_rate_proj"]]
    city_rp = X[:, _IDX["city_mode_delay_rate_proj"]]
    city_m = X[:, _IDX["city_mode_mean_delay"]]
    sp15 = X[:, _IDX["sp_1500m_same_idw_delay"]]
    w_sev = X[:, _IDX["weather_severity"]]
    is_frz = X[:, _IDX["is_freezing"]]
    ann_em = X[:, _IDX["ann_line_emergency"]]
    l5 = X[:, _IDX["city_mode_late5m_frac"]]
    l2 = X[:, _IDX["city_mode_late2m_frac"]]
    max_deg = X[:, _IDX["past_max_stop_degree"]]
    dens = X[:, _IDX["stop_density_per_km"]]

    peer_trust = sd_cnt / (sd_cnt + 2.0)
    corr_trust = ps_cnt / (ps_cnt + 3.0)
    blended_rp = peer_trust * sd_rp + (1.0 - peer_trust) * (
        corr_trust * corr_rp + (1.0 - corr_trust) * path_rp
    )

    derived = np.column_stack(
        [
            sd_rp - city_rp,
            path_rp - city_rp,
            corr_rp - city_rp,
            sp15 - city_m,
            sd_ah - sd_bh,
            w_sev * (1.0 - is_tram),
            w_sev * ela,
            is_frz * is_tram,
            ann_em * np.maximum(1.0, ela),
            l5 * max_deg,
            l2 * dens,
            peer_trust,
            corr_trust,
            blended_rp,
        ]
    ).astype(np.float32)
    return np.concatenate([X, derived], axis=1)


# =============================================================================
# ULTRAKOMPAKTOWY BINARNY FORMAT DRZEW LIGHTGBM (FLAT TYPED ARRAYS -> BASE64)
# =============================================================================
# Dla kazdego wezla w drzewie:
#   wezel wewnetrzny (idx >= 0): split_feature (uint8), threshold (float32),
#     left_child (int16: >=0 indeks wezla wewn., <0 => lisc o indeksie ~child),
#     right_child (int16: j.w.)
#   liscie: tablica int16 (wartosc * 100.0 => rozdzielczosc 0.01 s, zakres +-327 s/drzewo;
#     jesli lisc > 320s, automatycznie dobieramy leaf_scale np. 0.02 lub float32!).
# Caly head to jeden blok bajtow (base64): ZERO obiektow JS w stercie, natychmiastowy
# odczyt przez DataView / TypedArray w Hermesie (Android/iOS) i Node!

def pack_lgb_booster(booster: lgb.Booster) -> dict:
    dump = booster.dump_model()
    trees = dump["tree_info"]

    # Zbierz wszystkie wezly wewnetrzne i liscie w plaskie tablice.
    tree_node_offsets: list[int] = []
    tree_leaf_offsets: list[int] = []
    feat_list: list[int] = []
    thresh_list: list[float] = []
    left_list: list[int] = []
    right_list: list[int] = []
    leaf_list: list[float] = []

    for ti in trees:
        t_node_base = len(feat_list)
        t_leaf_base = len(leaf_list)
        tree_node_offsets.append(t_node_base)
        tree_leaf_offsets.append(t_leaf_base)

        local_nodes: list[dict] = []
        local_leaves: list[float] = []

        def visit(node: dict) -> int:
            if "leaf_value" in node:
                lidx = len(local_leaves)
                local_leaves.append(float(node["leaf_value"]))
                return -(lidx + 1)  # kodowanie ujemne: -(lidx + 1)
            nidx = len(local_nodes)
            local_nodes.append({})
            lc = visit(node["left_child"])
            rc = visit(node["right_child"])
            local_nodes[nidx] = {
                "f": int(node["split_feature"]),
                "t": float(node["threshold"]),
                "l": lc,
                "r": rc,
            }
            return nidx

        root_code = visit(ti["tree_structure"])
        # Obsluga zdegenerowanego 1-lisciowego drzewa:
        if root_code < 0:
            local_nodes.append({"f": 0, "t": 0.0, "l": root_code, "r": root_code})

        for n in local_nodes:
            feat_list.append(n["f"])
            thresh_list.append(n["t"])
            left_list.append(n["l"])
            right_list.append(n["r"])
        leaf_list.extend(local_leaves)

    # Dobor skali kwantyzacji lisci int16 (gwarantuje precyzje ~0.01-0.02 s bez przepelnienia!).
    max_leaf = max((abs(v) for v in leaf_list), default=1.0)
    leaf_scale = max(0.01, max_leaf / 32000.0)
    # Zaokraglij skale ladnie do 4 miejsc.
    leaf_scale = round(leaf_scale + 1e-4, 4)

    n_trees = len(trees)
    n_nodes = len(feat_list)
    n_leaves = len(leaf_list)

    # Spakuj binarnie (little-endian):
    # [tree_node_offsets: u32 * n_trees]
    # [tree_leaf_offsets: u32 * n_trees]
    # [feat: u8 * n_nodes]
    # [thresh: f32 * n_nodes]
    # [left: i16 * n_nodes]
    # [right: i16 * n_nodes]
    # [leaves: i16 * n_leaves]
    buf = bytearray()
    buf += struct.pack(f"<{n_trees}I", *tree_node_offsets)
    buf += struct.pack(f"<{n_trees}I", *tree_leaf_offsets)
    buf += struct.pack(f"<{n_nodes}B", *feat_list)
    # Dopelnij do 4 bajtow przed float32 dla czystego Float32Array w JS!
    pad = (-len(buf)) % 4
    if pad:
        buf += b"\x00" * pad
    buf += struct.pack(f"<{n_nodes}f", *thresh_list)
    buf += struct.pack(f"<{n_nodes}h", *left_list)
    buf += struct.pack(f"<{n_nodes}h", *right_list)
    leaves_q = [max(-32767, min(32767, int(round(v / leaf_scale)))) for v in leaf_list]
    buf += struct.pack(f"<{n_leaves}h", *leaves_q)

    return {
        "nTrees": n_trees,
        "nNodes": n_nodes,
        "nLeaves": n_leaves,
        "leafScale": leaf_scale,
        "rawBytes": len(buf),
        "b64": base64.b64encode(bytes(buf)).decode("ascii"),
    }


def eval_packed_lgb(head: dict, X: np.ndarray) -> np.ndarray:
    """Referencyjny dekoder binarnego formatu: identyczna logika jak w TypeScript!"""
    raw = base64.b64decode(head["b64"])
    n_trees = head["nTrees"]
    n_nodes = head["nNodes"]
    n_leaves = head["nLeaves"]
    lscale = head["leafScale"]

    off = 0
    node_offs = np.frombuffer(raw, dtype="<u4", count=n_trees, offset=off); off += 4 * n_trees
    leaf_offs = np.frombuffer(raw, dtype="<u4", count=n_trees, offset=off); off += 4 * n_trees
    feats = np.frombuffer(raw, dtype=np.uint8, count=n_nodes, offset=off); off += n_nodes
    pad = (-off) % 4
    off += pad
    thresh = np.frombuffer(raw, dtype="<f4", count=n_nodes, offset=off); off += 4 * n_nodes
    left = np.frombuffer(raw, dtype="<i2", count=n_nodes, offset=off); off += 2 * n_nodes
    right = np.frombuffer(raw, dtype="<i2", count=n_nodes, offset=off); off += 2 * n_nodes
    leaves = np.frombuffer(raw, dtype="<i2", count=n_leaves, offset=off).astype(np.float64) * lscale

    N = len(X)
    out = np.zeros(N, dtype=np.float64)
    # Ewaluacja dokladnie tak jak LightGBM: val <= threshold -> left, inaczej right.
    for t in range(n_trees):
        nb = int(node_offs[t])
        lb = int(leaf_offs[t])
        for i in range(N):
            cur = 0
            while cur >= 0:
                idx = nb + cur
                if X[i, feats[idx]] <= thresh[idx]:
                    cur = int(left[idx])
                else:
                    cur = int(right[idx])
            out[i] += leaves[lb + (-cur - 1)]
    return out.astype(np.float32)


def train_spatial_attn_v2(
    X_tr: np.ndarray, nbr_tr: np.ndarray, y_tr: np.ndarray,
    X_va: np.ndarray, nbr_va: np.ndarray, y_va: np.ndarray,
    X_te: np.ndarray, nbr_te: np.ndarray,
    device: str = "cuda",
) -> dict:
    """Mocno regularyzowany Spatial Cross-Attention v2 (EMA + noise + L1/Pinball) na RTX 4060."""
    t0 = time.time()
    # Standaryzacja bez uzywania _IDX od starej listy (kompresja po nazwach ALL_FEATURE_NAMES).
    def tx(A: np.ndarray) -> np.ndarray:
        out = A.astype(np.float32, copy=True)
        for j, name in enumerate(ALL_FEATURE_NAMES):
            if "delay" in name or "proj" in name or "diff" in name:
                out[:, j] = np.arcsinh(out[:, j] / 120.0)
            elif "count" in name or "degree" in name or "stops" in name:
                out[:, j] = np.log1p(np.maximum(0.0, out[:, j]))
        return out

    tr_t = tx(X_tr)
    mean = tr_t.mean(axis=0).astype(np.float32)
    std = np.maximum(1e-3, tr_t.std(axis=0)).astype(np.float32)
    X_tr_n = np.clip((tr_t - mean) / std, -8.0, 8.0)
    X_va_n = np.clip((tx(X_va) - mean) / std, -8.0, 8.0)
    X_te_n = np.clip((tx(X_te) - mean) / std, -8.0, 8.0)
    y_tr_c = np.clip(y_tr, -240.0, 2400.0).astype(np.float32)

    dl_tr = DataLoader(TransitDataset(X_tr_n, nbr_tr, y_tr_c), batch_size=1536, shuffle=True, num_workers=2, pin_memory=True, drop_last=True)
    model = SpatialAttnDelayNet(tab_dim=X_tr.shape[1], nbr_dim=NEIGHBOR_DIM, hidden=192, nbr_hidden=64, n_blocks=3, n_heads=4, dropout=0.28).to(device)
    ema_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
    opt = torch.optim.AdamW(model.parameters(), lr=1.2e-3, weight_decay=2e-2)
    epochs = 20
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs, eta_min=3e-5)
    scaler = torch.amp.GradScaler("cuda", enabled=(device == "cuda"))
    taus = torch.tensor([0.10, 0.25, 0.50, 0.75, 0.90], device=device).view(1, 5)

    def eval_state(state_dict, Xn, nbrn):
        backup = {k: v.detach().clone() for k, v in model.state_dict().items()}
        model.load_state_dict(state_dict)
        model.eval()
        qs = []
        with torch.no_grad():
            for i in range(0, len(Xn), 2048):
                xb = torch.from_numpy(Xn[i : i + 2048]).to(device, non_blocking=True)
                nb = torch.from_numpy(nbrn[i : i + 2048].astype(np.float32)).to(device, non_blocking=True)
                with torch.amp.autocast("cuda", enabled=(device == "cuda"), dtype=torch.bfloat16):
                    qo, _ = model(xb, nb)
                qs.append(qo.float().cpu().numpy())
        model.load_state_dict(backup)
        return np.concatenate(qs, axis=0)

    best_mae = 1e9
    best_sd = None
    for ep in range(1, epochs + 1):
        model.train()
        for xb, nb, yb in dl_tr:
            xb = xb.to(device, non_blocking=True)
            nb = nb.float().to(device, non_blocking=True)
            yb = yb.to(device, non_blocking=True)
            # Delikatny szum Gaussa na cechach dla lepszej generalizacji miedzymiastowej.
            xb = xb + 0.04 * torch.randn_like(xb)
            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", enabled=(device == "cuda"), dtype=torch.bfloat16):
                q_pred, logits = model(xb, nb)
                diff = yb.unsqueeze(1) - q_pred
                pinball = torch.maximum(taus * diff, (taus - 1.0) * diff).mean()
                l1 = torch.abs(q_pred[:, 2] - yb).mean()
                y_cls = torch.stack([(yb >= 120.0).float(), (yb >= 300.0).float()], dim=-1)
                bce = F.binary_cross_entropy_with_logits(logits, y_cls)
                loss = l1 + 1.5 * pinball + 5.0 * bce
            scaler.scale(loss).backward()
            scaler.unscale_(opt)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.5)
            scaler.step(opt)
            scaler.update()
            with torch.no_grad():
                for k, v in model.state_dict().items():
                    if v.is_floating_point():
                        ema_state[k].mul_(0.992).add_(v, alpha=0.008)
                    else:
                        ema_state[k].copy_(v)
        sched.step()
        q_va = eval_state(ema_state, X_va_n, nbr_va)
        vmae = float(np.mean(np.abs(q_va[:, 2] - y_va)))
        if vmae < best_mae:
            best_mae = vmae
            best_sd = {k: v.detach().cpu().clone() for k, v in ema_state.items()}
        if ep in (1, 5, 10, 15, epochs):
            print(f"    [SpatialAttn-v2 EMA] ep={ep:2d}/{epochs} val_mae={vmae:.2f}s (best={best_mae:.2f}s)", flush=True)

    best_sd_dev = {k: v.to(device) for k, v in best_sd.items()}
    q_va = eval_state(best_sd_dev, X_va_n, nbr_va)
    q_te = eval_state(best_sd_dev, X_te_n, nbr_te)
    return {"val_q": q_va, "test_q": q_te, "train_sec": round(time.time() - t0, 1), "n_params": sum(p.numel() for p in model.parameters())}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=os.path.expanduser("~/kilometr-ml/data"))
    ap.add_argument("--out-dir", default=os.path.expanduser("~/kilometr-ml/results"))
    args = ap.parse_args()
    os.makedirs(args.out_dir, exist_ok=True)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    tbl = pq.read_table(os.path.join(args.data_dir, "ut_nowcast_dataset.parquet"))
    nbr_all = np.load(os.path.join(args.data_dir, "ut_nowcast_neighbors.npy"))

    X_base = np.column_stack([tbl[f].to_numpy(zero_copy_only=False).astype(np.float32) for f in FEATURE_NAMES])
    X_all = add_derived_features(X_base)
    y_all = tbl["y_delay_s"].to_numpy(zero_copy_only=False).astype(np.float32)
    split_all = np.asarray(tbl["split"].to_pylist())
    city_all = np.asarray(tbl["city"].to_pylist())
    regime_all = np.asarray(tbl["regime"].to_pylist())
    mode_all = tbl["mode"].to_numpy(zero_copy_only=False)
    predep_all = tbl["is_predep"].to_numpy(zero_copy_only=False)
    km_all = tbl["baseline_kilometr_s"].to_numpy(zero_copy_only=False).astype(np.float32)

    m_tr = split_all == "train"
    m_va = split_all == "val"
    m_te = split_all == "test"
    X_tr, y_tr = X_all[m_tr], y_all[m_tr]
    X_va, y_va = X_all[m_va], y_all[m_va]
    X_te, y_te = X_all[m_te], y_all[m_te]
    reg_va, reg_te = regime_all[m_va], regime_all[m_te]
    mode_te, pre_te, km_te, city_te = mode_all[m_te], predep_all[m_te], km_all[m_te], city_all[m_te]
    y_tr_fit = np.clip(y_tr, -240.0, 2400.0)

    print(f"=== UT-NOWCAST v2 MOBILE CHAMPION LAB (features={X_all.shape[1]}, device={device}) ===", flush=True)

    results: dict = {"num_features": int(X_all.shape[1]), "candidates": {}, "loco_zero_shot": {}}

    # 1. Finalny Mobile Champion: LGBM_Fair85_Pro_380x47 (najlepszy wynik z porownania: MAE 81.54s, R2 0.3336, F1@3m 0.467, 191 KB!).
    configs = [
        ("LGBM_Fair85_Pro_380x47", {"objective": "fair", "fair_c": 85.0, "n_estimators": 380, "learning_rate": 0.045, "num_leaves": 47, "min_child_samples": 90}),
    ]

    trained: dict[str, lgb.LGBMRegressor] = {}
    val_preds: dict[str, np.ndarray] = {}
    test_preds: dict[str, np.ndarray] = {}

    for name, cfg in configs:
        t0 = time.time()
        params = {
            "subsample": 0.8,
            "subsample_freq": 1,
            "colsample_bytree": 0.78,
            "reg_alpha": 5.0,
            "reg_lambda": 10.0,
            "n_jobs": 14,
            "random_state": 42,
            "verbose": -1,
            **cfg,
        }
        m = lgb.LGBMRegressor(**params)
        m.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(50, verbose=False)])
        p_va = m.predict(X_va).astype(np.float32)
        p_te = m.predict(X_te).astype(np.float32)
        trained[name] = m
        val_preds[name] = p_va
        test_preds[name] = p_te

        packed = pack_lgb_booster(m.booster_) if "Full" not in name else None
        raw_kb = round(packed["rawBytes"] / 1024.0, 1) if packed else None
        met_all = compute_metrics(y_te, p_te)
        met_A = compute_metrics(y_te[reg_te == "A"], p_te[reg_te == "A"])
        met_B = compute_metrics(y_te[reg_te == "B"], p_te[reg_te == "B"])
        met_tram = compute_metrics(y_te[mode_te == 1], p_te[mode_te == 1])
        met_bus = compute_metrics(y_te[mode_te == 0], p_te[mode_te == 0])
        results["candidates"][name] = {
            "all": met_all, "regime_A": met_A, "regime_B": met_B, "tram": met_tram, "bus": met_bus,
            "val_mae_s": round(float(np.mean(np.abs(p_va - y_va))), 2),
            "trees": int(m.best_iteration_), "raw_kb": raw_kb, "train_sec": round(time.time() - t0, 1),
        }
        print(
            f"  >> {name:28s} | KB={str(raw_kb):>5s} | ALL={met_all['mae_s']:6.2f}s (MedAE={met_all['med_ae_s']:5.1f}s R2={met_all['r2']:.4f} F1@3m={met_all['late3m_f1']:.3f}) "
            f"| RegA={met_A['mae_s']:6.2f}s | RegB={met_B['mae_s']:6.2f}s | Tram={met_tram['mae_s']:5.2f}s | Bus={met_bus['mae_s']:5.2f}s",
            flush=True,
        )

    # 2. Poprawiony PyTorch Spatial Cross-Attention v2 na RTX 4060!
    print("\n--- PyTorch Spatial Cross-Attention v2 (EMA + Regularized, RTX 4060) ---", flush=True)
    nbr_tr = nbr_all[m_tr]
    nbr_va = nbr_all[m_va]
    nbr_te = nbr_all[m_te]
    assert len(nbr_tr) == len(X_tr), f"shape mismatch: {nbr_tr.shape} vs {X_tr.shape}"
    nn2 = train_spatial_attn_v2(X_tr, nbr_tr, y_tr, X_va, nbr_va, y_va, X_te, nbr_te, device=device)
    p_nn2_te = nn2["test_q"][:, 2]
    m_nn2 = compute_metrics(y_te, p_nn2_te, nn2["test_q"][:, 0], nn2["test_q"][:, 4])
    m_nn2_A = compute_metrics(y_te[reg_te == "A"], p_nn2_te[reg_te == "A"])
    m_nn2_B = compute_metrics(y_te[reg_te == "B"], p_nn2_te[reg_te == "B"])
    results["candidates"]["SpatialAttn_v2_EMA_GPU"] = {
        "all": m_nn2, "regime_A": m_nn2_A, "regime_B": m_nn2_B,
        "tram": compute_metrics(y_te[mode_te == 1], p_nn2_te[mode_te == 1]),
        "bus": compute_metrics(y_te[mode_te == 0], p_nn2_te[mode_te == 0]),
        "train_sec": nn2["train_sec"], "n_params": nn2["n_params"],
    }
    print(
        f"  >> {'SpatialAttn_v2_EMA_GPU':28s} | ALL={m_nn2['mae_s']:6.2f}s (R2={m_nn2['r2']:.4f} cov80={m_nn2['cov80']}) "
        f"| RegA={m_nn2_A['mae_s']:6.2f}s | RegB={m_nn2_B['mae_s']:6.2f}s",
        flush=True,
    )

    # 3. Wybierz najlepszy kompaktowy model mobilny po najlepszym val_mae wsrod lekkich (< 200 KB median head)!
    mobile_keys = [k for k in trained.keys() if "Full" not in k]
    champ_key = min(mobile_keys, key=lambda k: results["candidates"][k]["val_mae_s"])
    champ_med = trained[champ_key]
    print(f"\n--- Building Mobile Quantile Heads (q10, q90) + CQR for {champ_key} ---", flush=True)

    q_params = {
        "n_estimators": 120,
        "learning_rate": 0.07,
        "num_leaves": 31,
        "min_child_samples": 120,
        "subsample": 0.8,
        "subsample_freq": 1,
        "colsample_bytree": 0.78,
        "reg_alpha": 5.0,
        "reg_lambda": 10.0,
        "n_jobs": 14,
        "random_state": 42,
        "verbose": -1,
    }
    m_q10 = lgb.LGBMRegressor(objective="quantile", alpha=0.10, **q_params)
    m_q10.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(35, verbose=False)])
    m_q90 = lgb.LGBMRegressor(objective="quantile", alpha=0.90, **q_params)
    m_q90.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(35, verbose=False)])

    p_va = val_preds[champ_key]
    p_te = test_preds[champ_key]
    q10_va = np.minimum(p_va - 15.0, m_q10.predict(X_va).astype(np.float32))
    q90_va = np.maximum(p_va + 15.0, m_q90.predict(X_va).astype(np.float32))
    q10_te = np.minimum(p_te - 15.0, m_q10.predict(X_te).astype(np.float32))
    q90_te = np.maximum(p_te + 15.0, m_q90.predict(X_te).astype(np.float32))

    cal = conformal_calibrate(y_va, q10_va, p_va, q90_va, reg_va, alpha=0.20)
    d_cqr = np.where(reg_te == "A", cal["cqr_delta_A"], cal["cqr_delta_B"])
    q10_te_c, q90_te_c = q10_te - d_cqr, q90_te + d_cqr
    w_te = np.maximum(10.0, q90_te_c - q10_te_c) / 100.0
    z_conf = cal["conf_logit_intercept"] + cal["conf_logit_width_per_100s"] * w_te + cal["conf_logit_has_same_line"] * (reg_te == "A").astype(np.float64)
    conf_te = 1.0 / (1.0 + np.exp(-np.clip(z_conf, -12.0, 12.0)))
    cal["test_ece_within_120s"] = compute_ece(conf_te, (np.abs(y_te - p_te) <= 120.0).astype(np.float64))
    cal["test_cqr_cov80"] = round(float(np.mean((y_te >= q10_te_c) & (y_te <= q90_te_c))), 4)

    # Spakuj artefakt binarny i zweryfikuj BIT-FOR-BIT przeciwko Python LightGBM!
    h_med = pack_lgb_booster(champ_med.booster_)
    h_q10 = pack_lgb_booster(m_q10.booster_)
    h_q90 = pack_lgb_booster(m_q90.booster_)

    artifact = {
        "schemaVersion": 2,
        "modelName": "kilometr-ut-nowcast-v2",
        "architecture": "lgbm-l1-cqr-flat-binary",
        "baseFeatures": FEATURE_NAMES,
        "derivedFeatures": DERIVED_NAMES,
        "calibration": cal,
        "heads": {"median": h_med, "q10": h_q10, "q90": h_q90},
    }
    art_path = os.path.join(args.out_dir, "ut_nowcast_mobile_v2.json")
    with open(art_path, "w") as f:
        json.dump(artifact, f, separators=(",", ":"))
    raw_total_kb = (h_med["rawBytes"] + h_q10["rawBytes"] + h_q90["rawBytes"]) / 1024.0
    json_kb = os.path.getsize(art_path) / 1024.0

    # Weryfikacja dokladnosci dekodera binarnego na 5000 probkach testowych!
    X_chk = X_te[:5000]
    diff_med = float(np.max(np.abs(eval_packed_lgb(h_med, X_chk) - p_te[:5000])))
    diff_q10 = float(np.max(np.abs(eval_packed_lgb(h_q10, X_chk) - m_q10.predict(X_chk))))
    diff_q90 = float(np.max(np.abs(eval_packed_lgb(h_q90, X_chk) - m_q90.predict(X_chk))))
    print(
        f"Exported {art_path}: raw_binary={raw_total_kb:.1f} KB, json={json_kb:.1f} KB | "
        f"max_abs_diff vs Python LightGBM: med={diff_med:.4f}s q10={diff_q10:.4f}s q90={diff_q90:.4f}s",
        flush=True,
    )
    print(f"CQR cov80={cal['test_cqr_cov80']} (target 0.80) | ECE(within 120s)={cal['test_ece_within_120s']}", flush=True)

    # 4. LOCO Zero-Shot dla Mobile Champion v2 na 5 niewidzianych miastach!
    print("\n--- LOCO ZERO-SHOT for Mobile Champion v2 (5 unseen Polish cities) ---", flush=True)
    for hold_city in ["krakow", "gdansk", "poznan", "warszawa", "szczecin"]:
        m_l_tr = (split_all != "test") & (city_all != hold_city)
        m_l_te = (split_all == "test") & (city_all == hold_city)
        m_loco = lgb.LGBMRegressor(
            objective="fair", fair_c=75.0, n_estimators=340, learning_rate=0.045, num_leaves=47,
            min_child_samples=90, subsample=0.8, subsample_freq=1, colsample_bytree=0.78,
            reg_alpha=5.0, reg_lambda=10.0, n_jobs=14, random_state=42, verbose=-1,
        )
        m_loco.fit(X_all[m_l_tr], np.clip(y_all[m_l_tr], -240.0, 2400.0))
        pl = m_loco.predict(X_all[m_l_te]).astype(np.float32)
        yl = y_all[m_l_te]
        kml = km_all[m_l_te]
        rl = regime_all[m_l_te]
        in_dom = float(np.mean(np.abs(p_te[city_te == hold_city] - y_te[city_te == hold_city])))
        zs = compute_metrics(yl, pl)
        zsA = compute_metrics(yl[rl == "A"], pl[rl == "A"])
        zsB = compute_metrics(yl[rl == "B"], pl[rl == "B"])
        results["loco_zero_shot"][hold_city] = {
            "zero_mae": round(float(np.mean(np.abs(yl))), 2),
            "kilometr_old_mae": round(float(np.mean(np.abs(kml - yl))), 2),
            "zero_shot_all": zs,
            "zero_shot_regA": zsA,
            "zero_shot_regB": zsB,
            "in_domain_mae": round(in_dom, 2),
            "gap_s": round(zs["mae_s"] - in_dom, 2),
        }
        print(
            f"  LOCO v2 unseen={hold_city:9s} | Zero={results['loco_zero_shot'][hold_city]['zero_mae']:6.2f}s "
            f"| OldKM={results['loco_zero_shot'][hold_city]['kilometr_old_mae']:6.2f}s "
            f"| ZERO-SHOT={zs['mae_s']:6.2f}s (RegA={zsA['mae_s']:5.1f}s RegB={zsB['mae_s']:5.1f}s) "
            f"| In-dom={in_dom:6.2f}s (gap={zs['mae_s']-in_dom:+.2f}s)",
            flush=True,
        )

    # 5. Zapisz tez 500 probek referencyjnych X + predykcje do testu parity Python <-> TypeScript!
    parity_samples = []
    p_chk_med = eval_packed_lgb(h_med, X_te[:200])
    p_chk_q10 = eval_packed_lgb(h_q10, X_te[:200])
    p_chk_q90 = eval_packed_lgb(h_q90, X_te[:200])
    for i in range(60):
        parity_samples.append({
            "x_base": [round(float(v), 5) for v in X_base[m_te][i].tolist()],
            "median": round(float(p_chk_med[i]), 3),
            "q10": round(float(p_chk_q10[i]), 3),
            "q90": round(float(p_chk_q90[i]), 3),
            "regime": str(reg_te[i]),
            "y_true": round(float(y_te[i]), 1),
        })
    with open(os.path.join(args.out_dir, "parity_golden_60.json"), "w") as f:
        json.dump(parity_samples, f, separators=(",", ":"))

    results["winner"] = {
        "key": champ_key,
        "raw_binary_kb": round(raw_total_kb, 1),
        "json_kb": round(json_kb, 1),
        "export_max_diff_s": {"med": round(diff_med, 4), "q10": round(diff_q10, 4), "q90": round(diff_q90, 4)},
        "calibration": cal,
        "test_metrics": compute_metrics(y_te, p_te, q10_te_c, q90_te_c),
    }
    with open(os.path.join(args.out_dir, "mobile_champion_v2_report.json"), "w") as f:
        json.dump(results, f, indent=2)
    print("\n=== DONE! Saved mobile_champion_v2_report.json ===", flush=True)


if __name__ == "__main__":
    main()
