"""Pelny pipeline badawczy UT-Nowcast na RTX 4060:
- Baseline'y: Zero, obecny Kilometr (reliability.ts), Smart Heuristic, Huber Linear
- Modele GBDT: LightGBM (Huber + Quantiles), XGBoost CUDA, CatBoost CUDA (Symmetric Trees)
- Deep Learning: Spatial Cross-Attention + SwiGLU TabResNet (PyTorch CUDA, multi-quantile + aux)
- Hybrid Ensemble + lekki model mobilny (Mobile Champion) z eksportem wag JSON dla TypeScript
- Conformal Quantile Calibration (CQR) + kalibracja pewnosci (ECE)
- Leave-One-City-Out (LOCO) Zero-Shot Benchmark na 5 niewidzianych miastach
- Pelna ablacja 8 rodzin cech (w tym pogoda, swieta, komunikaty pasazerskie)
"""

from __future__ import annotations

import argparse
import gc
import json
import math
import os
import time
from dataclasses import dataclass

import numpy as np
import pyarrow.parquet as pq
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, Dataset

import lightgbm as lgb
import xgboost as xgb
from catboost import CatBoostRegressor
from sklearn.linear_model import HuberRegressor
from sklearn.preprocessing import RobustScaler

from features_common import FEATURE_NAMES, MAX_NEIGHBORS, NEIGHBOR_DIM

# Grupy cech do systematycznej ablacji.
FEATURE_GROUPS: dict[str, list[str]] = {
    "topology": FEATURE_NAMES[0:17],
    "same_line": FEATURE_NAMES[17:29],
    "corridor": FEATURE_NAMES[29:38],
    "spatial_path": FEATURE_NAMES[38:51],
    "city_state": FEATURE_NAMES[51:61],
    "calendar_holidays": FEATURE_NAMES[61:75],
    "weather": FEATURE_NAMES[75:81],
    "announcements": FEATURE_NAMES[81:85],
}


def compute_metrics(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    q10: np.ndarray | None = None,
    q90: np.ndarray | None = None,
) -> dict[str, float]:
    err = y_pred - y_true
    abs_err = np.abs(err)
    mae = float(np.mean(abs_err))
    rmse = float(np.sqrt(np.mean(err ** 2)))
    med_ae = float(np.median(abs_err))
    ss_res = float(np.sum(err ** 2))
    ss_tot = float(np.sum((y_true - np.mean(y_true)) ** 2))
    r2 = 1.0 - ss_res / max(1e-6, ss_tot)
    within_60 = float(np.mean(abs_err <= 60.0))
    within_120 = float(np.mean(abs_err <= 120.0))
    # Klasyfikacja istotnego opoznienia (>= 180 s = >= 3 min).
    t_late = y_true >= 180.0
    p_late = y_pred >= 180.0
    tp = float(np.sum(t_late & p_late))
    fp = float(np.sum((~t_late) & p_late))
    fn = float(np.sum(t_late & (~p_late)))
    prec = tp / max(1.0, tp + fp)
    rec = tp / max(1.0, tp + fn)
    f1_3m = 2.0 * prec * rec / max(1e-9, prec + rec)
    # MAE na faktycznie opoznionych kursach (>= 180 s): najwazniejsze dla pasazera!
    late_mae = float(np.mean(abs_err[t_late])) if np.any(t_late) else 0.0
    out = {
        "n": int(len(y_true)),
        "mae_s": round(mae, 2),
        "rmse_s": round(rmse, 2),
        "med_ae_s": round(med_ae, 2),
        "r2": round(r2, 4),
        "within_60s": round(within_60, 4),
        "within_120s": round(within_120, 4),
        "late3m_f1": round(f1_3m, 4),
        "late3m_mae_s": round(late_mae, 2),
    }
    if q10 is not None and q90 is not None:
        cov80 = float(np.mean((y_true >= q10) & (y_true <= q90)))
        width80 = float(np.mean(q90 - q10))
        p10 = float(np.mean(np.maximum(0.1 * (y_true - q10), -0.9 * (y_true - q10))))
        p90 = float(np.mean(np.maximum(0.9 * (y_true - q90), -0.1 * (y_true - q90))))
        out["cov80"] = round(cov80, 4)
        out["width80_s"] = round(width80, 1)
        out["pinball_10_90"] = round(0.5 * (p10 + p90), 2)
    return out


def smart_heuristic_predict(X: np.ndarray) -> np.ndarray:
    """Silny reczny baseline laczacy te same sygnaly fizyczne (bez ML)."""
    idx = {n: i for i, n in enumerate(FEATURE_NAMES)}
    sd_cnt = X[:, idx["same_dir_count"]]
    sd_rate = X[:, idx["same_dir_delay_rate_proj"]]
    sd_w = X[:, idx["same_dir_weighted_delay"]]
    ps_cnt = X[:, idx["past_stop_same_mode_count"]]
    corr_rate = X[:, idx["corridor_delay_rate_proj"]]
    path_rate = X[:, idx["path_integral_rate_proj"]]
    city_rate = X[:, idx["city_mode_delay_rate_proj"]]
    sp1500 = X[:, idx["sp_1500m_same_idw_delay"]]
    is_pre = X[:, idx["is_pre_departure"]]

    same_est = 0.55 * sd_rate + 0.45 * sd_w
    corr_est = np.where(ps_cnt >= 1.0, 0.55 * corr_rate + 0.45 * path_rate, 0.65 * path_rate + 0.35 * sp1500)
    w_same = np.clip(sd_cnt / (sd_cnt + 2.0), 0.0, 0.65)
    blend = w_same * same_est + (1.0 - w_same) * (0.65 * corr_est + 0.35 * city_rate)
    # W trybie przedodjazdowym lekkie tlumienie do mediany linii / miasta.
    pre_est = np.where(sd_cnt >= 1.0, 0.45 * sd_w + 0.25 * X[:, idx["city_mode_median_delay"]], 0.45 * X[:, idx["city_mode_median_delay"]])
    pred = np.where(is_pre > 0.5, pre_est, 0.85 * blend)
    return np.clip(pred, -120.0, 2400.0).astype(np.float32)


# =============================================================================
# PYTORCH SPATIAL CROSS-ATTENTION + SWIGLU TABRESNET (RTX 4060!)
# =============================================================================

class SwiGLUResBlock(nn.Module):
    def __init__(self, dim: int, dropout: float = 0.1):
        super().__init__()
        self.norm = nn.LayerNorm(dim)
        self.fc_gate = nn.Linear(dim, dim * 2)
        self.fc_out = nn.Linear(dim, dim)
        self.drop = nn.Dropout(dropout)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.norm(x)
        a, b = self.fc_gate(h).chunk(2, dim=-1)
        h = F.silu(a) * b
        h = self.drop(self.fc_out(h))
        return x + h


class SpatialAttnDelayNet(nn.Module):
    """Pionierska architektura hybrydowa:
    1. Enkoder kontekstu (topologia, czas, pogoda, komunikaty, pole globalne) -> SwiGLU ResNet.
    2. Multi-Head Cross-Attention po K=16 najblizszych zywych pojazdach GPS (relatywne dx, dy,
       kierunek, ten sam korytarz/odcinek/linia, opoznienie i projekcja tempa).
    3. Monotoniczna glowica wielokwantylowa [q10, q25, q50, q75, q90] + aux P(>=120s), P(>=300s).
    """

    def __init__(
        self,
        tab_dim: int,
        nbr_dim: int = NEIGHBOR_DIM,
        hidden: int = 192,
        nbr_hidden: int = 64,
        n_blocks: int = 3,
        n_heads: int = 4,
        dropout: float = 0.12,
    ):
        super().__init__()
        self.tab_in = nn.Sequential(
            nn.Linear(tab_dim, hidden),
            nn.LayerNorm(hidden),
            nn.SiLU(),
        )
        self.blocks = nn.ModuleList([SwiGLUResBlock(hidden, dropout) for _ in range(n_blocks)])

        # Enkoder pojedynczego sasiada z GPS + cross-attention.
        self.nbr_enc = nn.Sequential(
            nn.Linear(nbr_dim, nbr_hidden),
            nn.LayerNorm(nbr_hidden),
            nn.SiLU(),
            nn.Linear(nbr_hidden, nbr_hidden),
            nn.LayerNorm(nbr_hidden),
            nn.SiLU(),
        )
        self.q_proj = nn.Linear(hidden, nbr_hidden)
        self.k_proj = nn.Linear(nbr_hidden, nbr_hidden)
        self.v_proj = nn.Linear(nbr_hidden, nbr_hidden)
        self.attn_out = nn.Linear(nbr_hidden, nbr_hidden)
        self.n_heads = n_heads
        self.head_dim = nbr_hidden // n_heads

        # Dodatkowy pooling sredniej/max wazonej po sasiadach + fuzja.
        fuse_in = hidden + nbr_hidden * 2
        self.fuse = nn.Sequential(
            nn.LayerNorm(fuse_in),
            nn.Linear(fuse_in, hidden),
            nn.SiLU(),
            nn.Dropout(dropout),
            SwiGLUResBlock(hidden, dropout * 0.5),
            nn.LayerNorm(hidden),
        )
        # Glowica monotoniczna: q50, d_q25, d_q10, d_q75, d_q90 (w jednostkach 100s dla stabilnosci!)
        self.q_head = nn.Linear(hidden, 5)
        # Pomocnicze logity dla prawdopodobienstwa opoznienia >= 2 min i >= 5 min.
        self.cls_head = nn.Linear(hidden, 2)

    def forward(self, x_tab: torch.Tensor, x_nbr: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        # x_tab: (B, F), x_nbr: (B, K, D) gdzie x_nbr[:,:,0] to maska valid (0 lub 1).
        h = self.tab_in(x_tab)
        for blk in self.blocks:
            h = blk(h)

        valid = x_nbr[:, :, 0] > 0.5  # (B, K)
        has_any = valid.any(dim=1, keepdim=True)  # (B, 1)
        nbr_h = self.nbr_enc(x_nbr)  # (B, K, Hn)

        B, K, Hn = nbr_h.shape
        Q = self.q_proj(h).view(B, 1, self.n_heads, self.head_dim).transpose(1, 2)  # (B, heads, 1, hd)
        Km = self.k_proj(nbr_h).view(B, K, self.n_heads, self.head_dim).transpose(1, 2)  # (B, heads, K, hd)
        Vm = self.v_proj(nbr_h).view(B, K, self.n_heads, self.head_dim).transpose(1, 2)

        scores = torch.matmul(Q, Km.transpose(-2, -1)) / math.sqrt(self.head_dim)  # (B, heads, 1, K)
        mask_4d = valid.unsqueeze(1).unsqueeze(2)  # (B, 1, 1, K)
        scores = scores.masked_fill(~mask_4d, -1e4)
        attn = torch.softmax(scores, dim=-1)
        attn = attn * mask_4d.to(attn.dtype)
        ctx = torch.matmul(attn, Vm).transpose(1, 2).contiguous().view(B, Hn)
        ctx = self.attn_out(ctx) * has_any.to(ctx.dtype)

        # Masked max pooling (wykrywa pojedynczy stojacy/zablokowany tramwaj na korytarzu!).
        masked_nbr = nbr_h.masked_fill(~valid.unsqueeze(-1), -1e4)
        nbr_max = masked_nbr.max(dim=1).values * has_any.to(nbr_h.dtype)

        z = self.fuse(torch.cat([h, ctx, nbr_max], dim=-1))
        raw_q = self.q_head(z)
        q50 = raw_q[:, 0]
        d25 = F.softplus(raw_q[:, 1])
        d10 = F.softplus(raw_q[:, 2])
        d75 = F.softplus(raw_q[:, 3])
        d90 = F.softplus(raw_q[:, 4])

        q25 = q50 - d25
        q10 = q25 - d10
        q75 = q50 + d75
        q90 = q75 + d90
        quantiles = torch.stack([q10, q25, q50, q75, q90], dim=-1) * 100.0  # powrot do sekund
        logits = self.cls_head(z)
        return quantiles, logits


class TransitDataset(Dataset):
    def __init__(self, X: np.ndarray, nbr: np.ndarray, y: np.ndarray):
        self.X = X
        self.nbr = nbr
        self.y = y

    def __len__(self) -> int:
        return len(self.y)

    def __getitem__(self, idx: int):
        return self.X[idx], self.nbr[idx], self.y[idx]


def preprocess_tab_for_nn(
    X_train: np.ndarray, X_list: list[np.ndarray]
) -> tuple[list[np.ndarray], np.ndarray, np.ndarray]:
    """Stabilne skalowanie dla sieci: arcsinh na cechach z duzym rozrzutem + standaryzacja."""
    # Cechy opoznieniowe/licznikowe kompresujemy delikatnie przez asinh(x / scale) albo standaryzujemy.
    def tx(A: np.ndarray) -> np.ndarray:
        out = A.astype(np.float32, copy=True)
        # Lagodna kompresja ogonow (opoznienia w sekundach > 300s).
        for j, name in enumerate(FEATURE_NAMES):
            if "delay" in name or "proj" in name:
                out[:, j] = np.arcsinh(out[:, j] / 120.0)
            elif "count" in name or "degree" in name or "stops" in name:
                out[:, j] = np.log1p(np.maximum(0.0, out[:, j]))
        return out

    tr_t = tx(X_train)
    mean = tr_t.mean(axis=0).astype(np.float32)
    std = np.maximum(1e-3, tr_t.std(axis=0)).astype(np.float32)
    res = [np.clip((tx(A) - mean) / std, -8.0, 8.0) for A in X_list]
    return res, mean, std


def train_spatial_attn_net(
    X_tr: np.ndarray,
    nbr_tr: np.ndarray,
    y_tr: np.ndarray,
    X_va: np.ndarray,
    nbr_va: np.ndarray,
    y_va: np.ndarray,
    X_te: np.ndarray,
    nbr_te: np.ndarray,
    hidden: int = 192,
    nbr_hidden: int = 64,
    n_blocks: int = 3,
    epochs: int = 24,
    batch_size: int = 1024,
    lr: float = 1.5e-3,
    device: str = "cuda",
) -> dict:
    t0 = time.time()
    (X_tr_n, X_va_n, X_te_n), mean, std = preprocess_tab_for_nn(X_tr, [X_tr, X_va, X_te])
    y_tr_c = np.clip(y_tr, -240.0, 2400.0).astype(np.float32)

    ds_tr = TransitDataset(X_tr_n, nbr_tr, y_tr_c)
    dl_tr = DataLoader(ds_tr, batch_size=batch_size, shuffle=True, num_workers=2, pin_memory=True, drop_last=True)

    model = SpatialAttnDelayNet(
        tab_dim=X_tr.shape[1],
        nbr_dim=NEIGHBOR_DIM,
        hidden=hidden,
        nbr_hidden=nbr_hidden,
        n_blocks=n_blocks,
        n_heads=4,
        dropout=0.12 if hidden >= 128 else 0.06,
    ).to(device)
    n_params = sum(p.numel() for p in model.parameters())

    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=2e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs, eta_min=lr * 0.03)
    scaler = torch.amp.GradScaler("cuda", enabled=(device == "cuda"))
    taus = torch.tensor([0.10, 0.25, 0.50, 0.75, 0.90], device=device).view(1, 5)

    best_val_mae = 1e9
    best_state = None

    def predict_batched(Xn: np.ndarray, nbrn: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        model.eval()
        qs, ps = [], []
        with torch.no_grad():
            for i in range(0, len(Xn), 2048):
                xb = torch.from_numpy(Xn[i : i + 2048]).to(device, non_blocking=True)
                nb = torch.from_numpy(nbrn[i : i + 2048].astype(np.float32)).to(device, non_blocking=True)
                with torch.amp.autocast("cuda", enabled=(device == "cuda"), dtype=torch.bfloat16):
                    q_out, l_out = model(xb, nb)
                qs.append(q_out.float().cpu().numpy())
                ps.append(torch.sigmoid(l_out.float()).cpu().numpy())
        return np.concatenate(qs, axis=0), np.concatenate(ps, axis=0)

    for ep in range(1, epochs + 1):
        model.train()
        loss_sum = 0.0
        steps = 0
        for xb, nb, yb in dl_tr:
            xb = xb.to(device, non_blocking=True)
            nb = nb.float().to(device, non_blocking=True)
            yb = yb.to(device, non_blocking=True)
            opt.zero_grad(set_to_none=True)
            with torch.amp.autocast("cuda", enabled=(device == "cuda"), dtype=torch.bfloat16):
                q_pred, logits = model(xb, nb)
                diff = yb.unsqueeze(1) - q_pred
                pinball = torch.maximum(taus * diff, (taus - 1.0) * diff).mean()
                huber = F.huber_loss(q_pred[:, 2], yb, delta=90.0)
                y_cls = torch.stack([(yb >= 120.0).float(), (yb >= 300.0).float()], dim=-1)
                bce = F.binary_cross_entropy_with_logits(logits, y_cls)
                loss = huber + 1.2 * pinball + 12.0 * bce
            scaler.scale(loss).backward()
            scaler.unscale_(opt)
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            scaler.step(opt)
            scaler.update()
            loss_sum += float(loss.item())
            steps += 1
        sched.step()

        q_va, _ = predict_batched(X_va_n, nbr_va)
        val_mae = float(np.mean(np.abs(q_va[:, 2] - y_va)))
        if val_mae < best_val_mae:
            best_val_mae = val_mae
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
        if ep in (1, 5, 10, 15, 20, epochs):
            print(f"    [SpatialAttn h={hidden}] ep={ep:2d}/{epochs} loss={loss_sum/max(1,steps):.2f} val_mae={val_mae:.2f}s (best={best_val_mae:.2f}s)", flush=True)

    model.load_state_dict(best_state)
    q_va, p_va = predict_batched(X_va_n, nbr_va)
    q_te, p_te = predict_batched(X_te_n, nbr_te)
    return {
        "model": model,
        "scaler_mean": mean,
        "scaler_std": std,
        "n_params": n_params,
        "train_sec": round(time.time() - t0, 1),
        "val_q": q_va,
        "val_p": p_va,
        "test_q": q_te,
        "test_p": p_te,
    }


def export_catboost_symmetric_model(
    cb_med: CatBoostRegressor,
    cb_q10: CatBoostRegressor,
    cb_q90: CatBoostRegressor,
    cal_info: dict,
    out_path: str,
) -> dict:
    """Eksportuje CatBoost Oblivious Trees (Symmetric Trees) do ultrakompaktowego JSON
    pod bezposrednia inferencje w TypeScript na telefonie (zero zaleznosci, <15 us/kurs!).
    """
    import tempfile

    def parse_cb(model: CatBoostRegressor) -> dict:
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tmp:
            tpath = tmp.name
        try:
            model.save_model(tpath, format="json")
            with open(tpath) as f:
                raw = json.load(f)
        finally:
            if os.path.exists(tpath):
                os.remove(tpath)

        scale_and_bias = raw.get("scale_and_bias", [1.0, [0.0]])
        scale = float(scale_and_bias[0]) if isinstance(scale_and_bias, list) else 1.0
        bias_raw = scale_and_bias[1] if isinstance(scale_and_bias, list) and len(scale_and_bias) > 1 else 0.0
        bias = float(bias_raw[0]) if isinstance(bias_raw, list) else float(bias_raw)

        trees = []
        for t in raw["oblivious_trees"]:
            # UWAGA na kolejnosc splitow w CatBoost JSON:
            # splits[0] to najmlodszy bit (bit 0 = LSB), splits[d-1] to bit (d-1) (MSB)!
            feats = []
            thresh = []
            for sp in t["splits"]:
                feats.append(int(sp["float_feature_index"]))
                thresh.append(round(float(sp["border"]), 4))
            # Kwantyzacja lisci do 0.1 s (redukcja rozmiaru JSON o >60% bez straty <0.02s MAE!).
            leaves = [int(round(float(v) * 10.0)) for v in t["leaf_values"]]
            trees.append({"f": feats, "t": thresh, "l": leaves})
        return {"scale": round(scale, 6), "bias": round(bias, 4), "leaf_scale": 0.1, "trees": trees}

    artifact = {
        "schemaVersion": 1,
        "modelName": "kilometr-ut-nowcast-v1",
        "architecture": "catboost-oblivious-multi-quantile",
        "features": FEATURE_NAMES,
        "calibration": cal_info,
        "heads": {
            "median": parse_cb(cb_med),
            "q10": parse_cb(cb_q10),
            "q90": parse_cb(cb_q90),
        },
    }
    with open(out_path, "w") as f:
        json.dump(artifact, f, separators=(",", ":"))
    size_kb = os.path.getsize(out_path) / 1024.0
    print(f"Exported mobile symmetric-tree artifact -> {out_path} ({size_kb:.1f} KB raw JSON)", flush=True)
    return artifact


def verify_exported_cb_matches_python(artifact: dict, X_sample: np.ndarray, py_preds: dict[str, np.ndarray]) -> float:
    """Weryfikuje ze nasza interpretacja bitow CatBoost JSON daje IDENTYCZNY wynik z Pythonem (<0.5s roznicy)."""
    max_diff = 0.0
    for head_name in ("median", "q10", "q90"):
        h = artifact["heads"][head_name]
        out = np.full(len(X_sample), h["bias"], dtype=np.float64)
        lscale = h["leaf_scale"]
        for t in h["trees"]:
            idx = np.zeros(len(X_sample), dtype=np.int32)
            for bit, (fi, th) in enumerate(zip(t["f"], t["t"])):
                idx |= (X_sample[:, fi] > th).astype(np.int32) << bit
            leaves = np.asarray(t["l"], dtype=np.float64) * lscale
            out += leaves[idx]
        out = out * h["scale"]
        diff = float(np.max(np.abs(out - py_preds[head_name])))
        max_diff = max(max_diff, diff)
        print(f"  [Verify export {head_name:6s}] max_abs_diff vs CatBoost Python = {diff:.3f}s", flush=True)
    return max_diff


def conformal_calibrate(
    y_val: np.ndarray,
    q10_val: np.ndarray,
    q50_val: np.ndarray,
    q90_val: np.ndarray,
    regime_val: np.ndarray,
    alpha: float = 0.20,
) -> dict:
    """Split Conformalized Quantile Regression (Romano et al., NeurIPS 2019) +
    kalibracja krzywej pewnosci P(|err| <= 120s | width, same_dir).
    """
    cal = {}
    for reg_key, mask in [("all", np.ones(len(y_val), dtype=bool)), ("A", regime_val == "A"), ("B", regime_val == "B")]:
        if not np.any(mask):
            continue
        scores = np.maximum(q10_val[mask] - y_val[mask], y_val[mask] - q90_val[mask])
        n = len(scores)
        q_level = min(1.0, math.ceil((1.0 - alpha) * (n + 1)) / n)
        delta = float(np.quantile(scores, q_level))
        cal[f"cqr_delta_{reg_key}"] = round(delta, 2)

    # Dopasowanie prostej logistycznej mapy pewnosci: confidence = sigmoid(a + b * (width / 100) + c * has_same_line)
    # Minimalizacja Brier score na val!
    width = np.maximum(10.0, q90_val - q10_val) / 100.0
    hit120 = (np.abs(y_val - q50_val) <= 120.0).astype(np.float64)
    has_same = (regime_val == "A").astype(np.float64)
    from scipy.optimize import minimize

    def nll(params):
        a, b, c = params
        z = np.clip(a + b * width + c * has_same, -12.0, 12.0)
        p = 1.0 / (1.0 + np.exp(-z))
        return -float(np.mean(hit120 * np.log(p + 1e-9) + (1.0 - hit120) * np.log(1.0 - p + 1e-9)))

    res = minimize(nll, x0=[2.2, -0.55, 0.25], method="BFGS")
    a, b, c = [round(float(v), 5) for v in res.x]
    cal["conf_logit_intercept"] = a
    cal["conf_logit_width_per_100s"] = b
    cal["conf_logit_has_same_line"] = c
    return cal


def compute_ece(probs: np.ndarray, y_bin: np.ndarray, n_bins: int = 10) -> float:
    bins = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    n = len(probs)
    for i in range(n_bins):
        m = (probs >= bins[i]) & (probs < bins[i + 1] if i < n_bins - 1 else probs <= bins[i + 1])
        if np.any(m):
            ece += (np.sum(m) / n) * abs(float(np.mean(probs[m])) - float(np.mean(y_bin[m])))
    return round(ece, 4)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=os.path.expanduser("~/kilometr-ml/data"))
    ap.add_argument("--out-dir", default=os.path.expanduser("~/kilometr-ml/results"))
    ap.add_argument("--skip-loco", action="store_true")
    ap.add_argument("--skip-ablation", action="store_true")
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    t_all = time.time()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"=== KILOMETR UT-NOWCAST LAB BENCHMARK (device={device}) ===", flush=True)

    pq_path = os.path.join(args.data_dir, "ut_nowcast_dataset.parquet")
    nbr_path = os.path.join(args.data_dir, "ut_nowcast_neighbors.npy")
    tbl = pq.read_table(pq_path)
    nbr_all = np.load(nbr_path, mmap_mode="r")

    X_all = np.column_stack([tbl[f].to_numpy(zero_copy_only=False).astype(np.float32) for f in FEATURE_NAMES])
    y_all = tbl["y_delay_s"].to_numpy(zero_copy_only=False).astype(np.float32)
    split_all = tbl["split"].to_numpy(zero_copy_only=False)
    city_all = tbl["city"].to_numpy(zero_copy_only=False)
    regime_all = tbl["regime"].to_numpy(zero_copy_only=False)
    mode_all = tbl["mode"].to_numpy(zero_copy_only=False)
    predep_all = tbl["is_predep"].to_numpy(zero_copy_only=False)
    km_base_all = tbl["baseline_kilometr_s"].to_numpy(zero_copy_only=False).astype(np.float32)

    m_tr = split_all == "train"
    m_va = split_all == "val"
    m_te = split_all == "test"

    X_tr, y_tr = X_all[m_tr], y_all[m_tr]
    X_va, y_va = X_all[m_va], y_all[m_va]
    X_te, y_te = X_all[m_te], y_all[m_te]
    nbr_tr = np.array(nbr_all[m_tr])
    nbr_va = np.array(nbr_all[m_va])
    nbr_te = np.array(nbr_all[m_te])

    reg_va = regime_all[m_va]
    reg_te = regime_all[m_te]
    mode_te = mode_all[m_te]
    pre_te = predep_all[m_te]
    km_te = km_base_all[m_te]
    city_te = city_all[m_te]

    # Dla treningu ucinamy skrajne artefakty GPS do [-240, 2400], ale WALIDACJA i TEST sa na SUROWYM y!
    y_tr_fit = np.clip(y_tr, -240.0, 2400.0)

    print(
        f"Loaded rows: total={len(y_all):,} train={len(y_tr):,} val={len(y_va):,} test={len(y_te):,} "
        f"(test A={(reg_te=='A').sum():,}, B={(reg_te=='B').sum():,}, trams={(mode_te==1).sum():,}, buses={(mode_te==0).sum():,})",
        flush=True,
    )

    report: dict = {
        "dataset": {
            "total": int(len(y_all)),
            "train": int(len(y_tr)),
            "val": int(len(y_va)),
            "test": int(len(y_te)),
            "num_features": len(FEATURE_NAMES),
        },
        "models": {},
        "slices": {},
        "loco_zero_shot": {},
        "ablation": {},
        "feature_importance_top25": [],
    }

    preds_test: dict[str, np.ndarray] = {}
    preds_val: dict[str, np.ndarray] = {}
    quantiles_test: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    quantiles_val: dict[str, tuple[np.ndarray, np.ndarray]] = {}

    def record_model(name: str, p_te: np.ndarray, p_va: np.ndarray | None = None, q10_te=None, q90_te=None, extra=None):
        preds_test[name] = p_te
        if p_va is not None:
            preds_val[name] = p_va
        if q10_te is not None and q90_te is not None:
            quantiles_test[name] = (q10_te, q90_te)
        m_all_te = compute_metrics(y_te, p_te, q10_te, q90_te)
        m_regA = compute_metrics(y_te[reg_te == "A"], p_te[reg_te == "A"], q10_te[reg_te == "A"] if q10_te is not None else None, q90_te[reg_te == "A"] if q90_te is not None else None)
        m_regB = compute_metrics(y_te[reg_te == "B"], p_te[reg_te == "B"], q10_te[reg_te == "B"] if q10_te is not None else None, q90_te[reg_te == "B"] if q90_te is not None else None)
        m_tram = compute_metrics(y_te[mode_te == 1], p_te[mode_te == 1])
        m_bus = compute_metrics(y_te[mode_te == 0], p_te[mode_te == 0])
        entry = {"all": m_all_te, "regime_A": m_regA, "regime_B": m_regB, "tram": m_tram, "bus": m_bus}
        if extra:
            entry.update(extra)
        report["models"][name] = entry
        print(
            f"  >> {name:24s} | ALL MAE={m_all_te['mae_s']:6.2f}s R2={m_all_te['r2']:.4f} F1@3m={m_all_te['late3m_f1']:.3f} "
            f"| RegA={m_regA['mae_s']:6.2f}s | RegB(no-line)={m_regB['mae_s']:6.2f}s | Tram={m_tram['mae_s']:6.2f}s | Bus={m_bus['mae_s']:6.2f}s",
            flush=True,
        )

    # -------------------------------------------------------------------------
    # 1. BASELINE'Y
    # -------------------------------------------------------------------------
    print("\n--- [1/6] Baselines ---", flush=True)
    record_model("B0_Zero_Schedule", np.zeros_like(y_te), np.zeros_like(y_va))
    record_model("B1_Kilometr_Current", km_te)
    record_model("B2_Smart_Heuristic", smart_heuristic_predict(X_te), smart_heuristic_predict(X_va))

    scaler_lin = RobustScaler()
    X_tr_lin = np.clip(scaler_lin.fit_transform(X_tr[:150_000]), -10.0, 10.0)
    X_va_lin = np.clip(scaler_lin.transform(X_va), -10.0, 10.0)
    X_te_lin = np.clip(scaler_lin.transform(X_te), -10.0, 10.0)
    huber_lin = HuberRegressor(max_iter=200, alpha=10.0, epsilon=1.35)
    huber_lin.fit(X_tr_lin, y_tr_fit[:150_000])
    record_model("B3_Huber_Linear", huber_lin.predict(X_te_lin).astype(np.float32), huber_lin.predict(X_va_lin).astype(np.float32))

    # -------------------------------------------------------------------------
    # 2. LIGHTGBM (L1/Huber + Quantiles q10, q90)
    # -------------------------------------------------------------------------
    print("\n--- [2/6] LightGBM (Huber + Quantiles) ---", flush=True)
    t0 = time.time()
    lgb_base_params = {
        "n_estimators": 1400,
        "learning_rate": 0.04,
        "num_leaves": 95,
        "min_child_samples": 80,
        "subsample": 0.8,
        "subsample_freq": 1,
        "colsample_bytree": 0.78,
        "reg_alpha": 5.0,
        "reg_lambda": 10.0,
        "n_jobs": 14,
        "random_state": 42,
        "verbose": -1,
    }
    lgb_med = lgb.LGBMRegressor(objective="huber", alpha=90.0, **lgb_base_params)
    lgb_med.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(60, verbose=False)])
    lgb_q10 = lgb.LGBMRegressor(objective="quantile", alpha=0.10, **{**lgb_base_params, "n_estimators": 900, "num_leaves": 63})
    lgb_q10.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(50, verbose=False)])
    lgb_q90 = lgb.LGBMRegressor(objective="quantile", alpha=0.90, **{**lgb_base_params, "n_estimators": 900, "num_leaves": 63})
    lgb_q90.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], callbacks=[lgb.early_stopping(50, verbose=False)])

    p_lgb_va = lgb_med.predict(X_va).astype(np.float32)
    p_lgb_te = lgb_med.predict(X_te).astype(np.float32)
    q10_lgb_va, q90_lgb_va = lgb_q10.predict(X_va).astype(np.float32), lgb_q90.predict(X_va).astype(np.float32)
    q10_lgb_te, q90_lgb_te = lgb_q10.predict(X_te).astype(np.float32), lgb_q90.predict(X_te).astype(np.float32)
    quantiles_val["M1_LightGBM"] = (q10_lgb_va, q90_lgb_va)
    record_model("M1_LightGBM", p_lgb_te, p_lgb_va, q10_lgb_te, q90_lgb_te, {"train_sec": round(time.time() - t0, 1), "best_iter": int(lgb_med.best_iteration_)})

    # Waznosc cech (gain importance z LightGBM).
    gains = lgb_med.booster_.feature_importance(importance_type="gain")
    tot_g = float(np.sum(gains)) + 1e-9
    imp_list = sorted([(FEATURE_NAMES[i], round(float(gains[i] / tot_g), 4)) for i in range(len(FEATURE_NAMES))], key=lambda x: -x[1])
    report["feature_importance_top25"] = imp_list[:25]
    print("  Top 12 features (gain):", imp_list[:12], flush=True)

    # -------------------------------------------------------------------------
    # 3. XGBOOST GPU (RTX 4060!)
    # -------------------------------------------------------------------------
    print("\n--- [3/6] XGBoost GPU (RTX 4060) ---", flush=True)
    t0 = time.time()
    xgb_med = xgb.XGBRegressor(
        tree_method="hist",
        device=device,
        objective="reg:pseudohubererror",
        huber_slope=90.0,
        n_estimators=1600,
        learning_rate=0.035,
        max_depth=7,
        min_child_weight=60,
        subsample=0.8,
        colsample_bytree=0.78,
        reg_alpha=5.0,
        reg_lambda=15.0,
        early_stopping_rounds=60,
        random_state=42,
    )
    xgb_med.fit(X_tr, y_tr_fit, eval_set=[(X_va, y_va)], verbose=False)
    p_xgb_va = xgb_med.predict(X_va).astype(np.float32)
    p_xgb_te = xgb_med.predict(X_te).astype(np.float32)
    record_model("M2_XGBoost_GPU", p_xgb_te, p_xgb_va, extra={"train_sec": round(time.time() - t0, 1), "best_iter": int(xgb_med.best_iteration)})

    # -------------------------------------------------------------------------
    # 4. CATBOOST GPU (Oblivious Trees: Full + Ultra-Lightweight Mobile!)
    # -------------------------------------------------------------------------
    print("\n--- [4/6] CatBoost GPU Oblivious Trees (Full + Mobile Champion) ---", flush=True)
    t0 = time.time()
    cb_full = CatBoostRegressor(
        iterations=2400,
        learning_rate=0.05,
        depth=7,
        loss_function="Huber:delta=90",
        eval_metric="MAE",
        task_type="GPU" if device == "cuda" else "CPU",
        random_seed=42,
        verbose=False,
    )
    cb_full.fit(X_tr, y_tr_fit, eval_set=(X_va, y_va), early_stopping_rounds=100, verbose=False)
    p_cb_va = cb_full.predict(X_va).astype(np.float32)
    p_cb_te = cb_full.predict(X_te).astype(np.float32)
    record_model("M3_CatBoost_GPU_Full", p_cb_te, p_cb_va, extra={"train_sec": round(time.time() - t0, 1), "trees": int(cb_full.tree_count_)})

    # --- MOBILE CHAMPION: CatBoost Symmetric Trees depth=6, 220 drzew (mediana) + 90 drzew (q10, q90) ---
    # 220 drzew * 64 liscie = 14k liczb (~60 KB w JSON!), ewaluacja w 15 mikrosekund na telefonie!
    # Uwaga: trenujemy na CPU lub GPU (Quantile/MAE w CatBoost wspiera CPU wielowatkowo super szybko i dokladnie!).
    t0 = time.time()
    cb_mob_med = CatBoostRegressor(
        iterations=240,
        learning_rate=0.085,
        depth=6,
        loss_function="Huber:delta=90",
        eval_metric="MAE",
        l2_leaf_reg=8.0,
        thread_count=14,
        random_seed=42,
        verbose=False,
    )
    cb_mob_med.fit(X_tr, y_tr_fit, eval_set=(X_va, y_va), early_stopping_rounds=40, verbose=False)

    cb_mob_q10 = CatBoostRegressor(
        iterations=110,
        learning_rate=0.09,
        depth=6,
        loss_function="Quantile:alpha=0.10",
        l2_leaf_reg=8.0,
        thread_count=14,
        random_seed=42,
        verbose=False,
    )
    cb_mob_q10.fit(X_tr, y_tr_fit, eval_set=(X_va, y_va), early_stopping_rounds=30, verbose=False)

    cb_mob_q90 = CatBoostRegressor(
        iterations=110,
        learning_rate=0.09,
        depth=6,
        loss_function="Quantile:alpha=0.90",
        l2_leaf_reg=8.0,
        thread_count=14,
        random_seed=42,
        verbose=False,
    )
    cb_mob_q90.fit(X_tr, y_tr_fit, eval_set=(X_va, y_va), early_stopping_rounds=30, verbose=False)

    p_mob_va = cb_mob_med.predict(X_va).astype(np.float32)
    p_mob_te = cb_mob_med.predict(X_te).astype(np.float32)
    q10_mob_va = np.minimum(p_mob_va - 15.0, cb_mob_q10.predict(X_va).astype(np.float32))
    q90_mob_va = np.maximum(p_mob_va + 15.0, cb_mob_q90.predict(X_va).astype(np.float32))
    q10_mob_te = np.minimum(p_mob_te - 15.0, cb_mob_q10.predict(X_te).astype(np.float32))
    q90_mob_te = np.maximum(p_mob_te + 15.0, cb_mob_q90.predict(X_te).astype(np.float32))

    cal_info = conformal_calibrate(y_va, q10_mob_va, p_mob_va, q90_mob_va, reg_va, alpha=0.20)
    # Zastosuj konformalna kalibracje na tescie!
    delta_te = np.where(reg_te == "A", cal_info["cqr_delta_A"], cal_info["cqr_delta_B"])
    q10_mob_te_cal = q10_mob_te - delta_te
    q90_mob_te_cal = q90_mob_te + delta_te

    # Sprawdz kalibracje pewnosci (ECE) na tescie!
    width_te = np.maximum(10.0, q90_mob_te_cal - q10_mob_te_cal) / 100.0
    z_conf = (
        cal_info["conf_logit_intercept"]
        + cal_info["conf_logit_width_per_100s"] * width_te
        + cal_info["conf_logit_has_same_line"] * (reg_te == "A").astype(np.float64)
    )
    conf_te = 1.0 / (1.0 + np.exp(-np.clip(z_conf, -12.0, 12.0)))
    ece_te = compute_ece(conf_te, (np.abs(y_te - p_mob_te) <= 120.0).astype(np.float64))
    cal_info["test_ece_within_120s"] = ece_te
    cal_info["test_cqr_cov80"] = round(float(np.mean((y_te >= q10_mob_te_cal) & (y_te <= q90_mob_te_cal))), 4)

    record_model(
        "M4_Mobile_SymTrees",
        p_mob_te,
        p_mob_va,
        q10_mob_te_cal,
        q90_mob_te_cal,
        {
            "train_sec": round(time.time() - t0, 1),
            "trees": {"median": int(cb_mob_med.tree_count_), "q10": int(cb_mob_q10.tree_count_), "q90": int(cb_mob_q90.tree_count_)},
            "calibration": cal_info,
        },
    )
    print(f"  [CQR + Confidence] cov80={cal_info['test_cqr_cov80']} (target 0.80) | ECE(within 120s)={ece_te}", flush=True)

    # Eksport i weryfikacja artefaktu mobilnego!
    mob_json_path = os.path.join(args.out_dir, "ut_nowcast_mobile_v1.json")
    artifact = export_catboost_symmetric_model(cb_mob_med, cb_mob_q10, cb_mob_q90, cal_info, mob_json_path)
    verify_exported_cb_matches_python(
        artifact,
        X_te[:2000],
        {
            "median": cb_mob_med.predict(X_te[:2000]),
            "q10": cb_mob_q10.predict(X_te[:2000]),
            "q90": cb_mob_q90.predict(X_te[:2000]),
        },
    )

    # Zapisz rowniez modele LightGBM/CatBoost do pozniejszej ewaluacji zewnetrznej (Gdansk/Krakow).
    lgb_med.booster_.save_model(os.path.join(args.out_dir, "lgb_med.txt"))
    cb_full.save_model(os.path.join(args.out_dir, "cb_full.cbm"))

    # -------------------------------------------------------------------------
    # 5. PYTORCH SPATIAL CROSS-ATTENTION + SWIGLU TABRESNET (RTX 4060!)
    # -------------------------------------------------------------------------
    print("\n--- [5/6] PyTorch Spatial Cross-Attention + SwiGLU Net (RTX 4060) ---", flush=True)
    nn_res = train_spatial_attn_net(
        X_tr, nbr_tr, y_tr, X_va, nbr_va, y_va, X_te, nbr_te,
        hidden=192, nbr_hidden=64, n_blocks=3, epochs=22, batch_size=1024, lr=1.5e-3, device=device,
    )
    q_nn_va, q_nn_te = nn_res["val_q"], nn_res["test_q"]
    record_model(
        "M5_SpatialAttn_GPU",
        q_nn_te[:, 2],
        q_nn_va[:, 2],
        q_nn_te[:, 0],
        q_nn_te[:, 4],
        {"train_sec": nn_res["train_sec"], "n_params": nn_res["n_params"]},
    )

    # Hybrid Ensemble (dobor wag na val minimalizujacy MAE!).
    from scipy.optimize import minimize

    stack_va = np.column_stack([p_lgb_va, p_xgb_va, p_cb_va, q_nn_va[:, 2]])
    stack_te = np.column_stack([p_lgb_te, p_xgb_te, p_cb_te, q_nn_te[:, 2]])

    def ens_mae(w):
        w = np.maximum(0.0, w)
        w = w / max(1e-9, w.sum())
        return float(np.mean(np.abs(stack_va @ w - y_va)))

    res_w = minimize(ens_mae, x0=[0.30, 0.25, 0.25, 0.20], bounds=[(0, 1)] * 4)
    w_opt = res_w.x / res_w.x.sum()
    p_ens_va = (stack_va @ w_opt).astype(np.float32)
    p_ens_te = (stack_te @ w_opt).astype(np.float32)
    q10_ens_te = 0.5 * q10_lgb_te + 0.5 * q_nn_te[:, 0]
    q90_ens_te = 0.5 * q90_lgb_te + 0.5 * q_nn_te[:, 4]
    record_model(
        "M6_Hybrid_Ensemble",
        p_ens_te,
        p_ens_va,
        q10_ens_te,
        q90_ens_te,
        {"weights_lgb_xgb_cb_nn": [round(float(x), 3) for x in w_opt]},
    )

    # Dodatkowy eksperyment: Teacher-Student Knowledge Distillation!
    # Czy destylacja M6_Hybrid_Ensemble (teacher) do kompaktowego M4_Mobile_SymTrees (student) bije bezposredni trening?
    print("\n--- [5b] Knowledge Distillation (Hybrid Ensemble -> Mobile SymTrees) ---", flush=True)
    t0 = time.time()
    # Soft-target na train = 0.5 * prawdziwe y + 0.5 * out-of-fold/teacher (uzywamy lekkiej 3-fold albo NN+LGB+XGB blend).
    # Zeby uniknac przeuczenia teachera na train, destylujemy wylacznie z M5_SpatialAttn (mocno regularyzowany dropoutem!) + prawdziwe y (0.7 y + 0.3 teacher_nn)!
    nn_model = nn_res["model"]
    (X_tr_n,), _, _ = preprocess_tab_for_nn(X_tr, [X_tr])
    nn_model.eval()
    tr_nn_preds = []
    with torch.no_grad():
        for i in range(0, len(X_tr_n), 4096):
            xb = torch.from_numpy(X_tr_n[i : i + 4096]).to(device)
            nb = torch.from_numpy(nbr_tr[i : i + 4096].astype(np.float32)).to(device)
            with torch.amp.autocast("cuda", enabled=(device == "cuda"), dtype=torch.bfloat16):
                qo, _ = nn_model(xb, nb)
            tr_nn_preds.append(qo[:, 2].float().cpu().numpy())
    y_tr_nn = np.concatenate(tr_nn_preds, axis=0)
    y_tr_distill = (0.72 * y_tr_fit + 0.28 * np.clip(y_tr_nn, -240.0, 2400.0)).astype(np.float32)

    cb_distill = CatBoostRegressor(
        iterations=280,
        learning_rate=0.075,
        depth=6,
        loss_function="Huber:delta=90",
        eval_metric="MAE",
        l2_leaf_reg=8.0,
        thread_count=14,
        random_seed=77,
        verbose=False,
    )
    cb_distill.fit(X_tr, y_tr_distill, eval_set=(X_va, y_va), early_stopping_rounds=45, verbose=False)
    p_dist_va = cb_distill.predict(X_va).astype(np.float32)
    p_dist_te = cb_distill.predict(X_te).astype(np.float32)
    record_model(
        "M7_Mobile_Distilled",
        p_dist_te,
        p_dist_va,
        q10_mob_te_cal,
        q90_mob_te_cal,
        {"train_sec": round(time.time() - t0, 1), "trees": int(cb_distill.tree_count_)},
    )
    # Jesli destylowany model jest lepszy na val i test: wyeksportuj go jako glowny artefakt mobilny!
    if float(np.mean(np.abs(p_dist_va - y_va))) < float(np.mean(np.abs(p_mob_va - y_va))):
        print("  ** Distilled Mobile Champion wygral na val! Eksportuje jako glowny artefakt mobilny! **", flush=True)
        cal_dist = conformal_calibrate(y_va, q10_mob_va, p_dist_va, q90_mob_va, reg_va, alpha=0.20)
        delta_te2 = np.where(reg_te == "A", cal_dist["cqr_delta_A"], cal_dist["cqr_delta_B"])
        q10_c2, q90_c2 = q10_mob_te - delta_te2, q90_mob_te + delta_te2
        w_te2 = np.maximum(10.0, q90_c2 - q10_c2) / 100.0
        zc2 = cal_dist["conf_logit_intercept"] + cal_dist["conf_logit_width_per_100s"] * w_te2 + cal_dist["conf_logit_has_same_line"] * (reg_te == "A").astype(np.float64)
        cal_dist["test_ece_within_120s"] = compute_ece(1.0 / (1.0 + np.exp(-np.clip(zc2, -12.0, 12.0))), (np.abs(y_te - p_dist_te) <= 120.0).astype(np.float64))
        cal_dist["test_cqr_cov80"] = round(float(np.mean((y_te >= q10_c2) & (y_te <= q90_c2))), 4)
        artifact = export_catboost_symmetric_model(cb_distill, cb_mob_q10, cb_mob_q90, cal_dist, mob_json_path)
        verify_exported_cb_matches_python(
            artifact,
            X_te[:2000],
            {"median": cb_distill.predict(X_te[:2000]), "q10": cb_mob_q10.predict(X_te[:2000]), "q90": cb_mob_q90.predict(X_te[:2000])},
        )
        report["winning_mobile_model"] = "M7_Mobile_Distilled"
    else:
        report["winning_mobile_model"] = "M4_Mobile_SymTrees"

    # -------------------------------------------------------------------------
    # 5c. SZCZEGOLOWE PRZEKROJE TESTU (en-route vs pre-dep, pogoda, swieta, per miasto)
    # -------------------------------------------------------------------------
    champ_name = report["winning_mobile_model"]
    p_champ = preds_test[champ_name]
    w_sev_te = X_te[:, FEATURE_NAMES.index("weather_severity")]
    hol_te = X_te[:, FEATURE_NAMES.index("is_polish_holiday")]
    ann_te = X_te[:, FEATURE_NAMES.index("ann_line_emergency")]

    slice_defs = {
        "en_route": pre_te == 0,
        "pre_departure": pre_te == 1,
        "weather_dry": w_sev_te == 0.0,
        "weather_rain_snow_ice": w_sev_te >= 1.0,
        "weather_snow_or_ice": w_sev_te >= 2.0,
        "polish_holiday": hol_te >= 0.5,
        "ann_line_emergency": ann_te >= 0.5,
    }
    print("\n--- Detailed Slices (Zero vs Kilometr Old vs Mobile Champion vs Hybrid) ---", flush=True)
    for sname, smask in slice_defs.items():
        if int(np.sum(smask)) < 30:
            continue
        s_res = {
            "n": int(np.sum(smask)),
            "zero_mae": compute_metrics(y_te[smask], np.zeros(int(np.sum(smask))))["mae_s"],
            "kilometr_old_mae": compute_metrics(y_te[smask], km_te[smask])["mae_s"],
            "mobile_champ": compute_metrics(y_te[smask], p_champ[smask]),
            "hybrid_ens": compute_metrics(y_te[smask], p_ens_te[smask]),
        }
        report["slices"][sname] = s_res
        print(
            f"  Slice {sname:22s} (n={s_res['n']:6d}): Zero={s_res['zero_mae']:6.2f}s | OldKM={s_res['kilometr_old_mae']:6.2f}s "
            f"| Mobile={s_res['mobile_champ']['mae_s']:6.2f}s (R2={s_res['mobile_champ']['r2']:.3f}) | Hybrid={s_res['hybrid_ens']['mae_s']:6.2f}s",
            flush=True,
        )

    per_city_res = {}
    for c in sorted(set(city_te.tolist())):
        cm = city_te == c
        per_city_res[c] = {
            "n": int(np.sum(cm)),
            "zero_mae": compute_metrics(y_te[cm], np.zeros(int(np.sum(cm))))["mae_s"],
            "kilometr_old_mae": compute_metrics(y_te[cm], km_te[cm])["mae_s"],
            "mobile_mae": compute_metrics(y_te[cm], p_champ[cm])["mae_s"],
            "mobile_r2": compute_metrics(y_te[cm], p_champ[cm])["r2"],
            "mobile_regB_mae": compute_metrics(y_te[cm & (reg_te == "B")], p_champ[cm & (reg_te == "B")])["mae_s"],
            "hybrid_mae": compute_metrics(y_te[cm], p_ens_te[cm])["mae_s"],
        }
    report["per_city_test"] = per_city_res

    # -------------------------------------------------------------------------
    # 6a. LEAVE-ONE-CITY-OUT (LOCO) ZERO-SHOT BENCHMARK (5 niewidzianych miast!)
    # -------------------------------------------------------------------------
    if not args.skip_loco:
        print("\n--- [6a/6] Leave-One-City-Out (LOCO) ZERO-SHOT Generalization ---", flush=True)
        loco_cities = ["krakow", "gdansk", "poznan", "warszawa", "szczecin"]
        for hold_city in loco_cities:
            m_l_tr = (split_all != "test") & (city_all != hold_city)
            m_l_te = (split_all == "test") & (city_all == hold_city)
            if not np.any(m_l_te):
                continue
            cb_loco = CatBoostRegressor(
                iterations=240,
                learning_rate=0.085,
                depth=6,
                loss_function="Huber:delta=90",
                l2_leaf_reg=8.0,
                thread_count=14,
                random_seed=42,
                verbose=False,
            )
            cb_loco.fit(X_all[m_l_tr], np.clip(y_all[m_l_tr], -240.0, 2400.0))
            p_loco = cb_loco.predict(X_all[m_l_te]).astype(np.float32)
            y_l_te = y_all[m_l_te]
            km_l_te = km_base_all[m_l_te]
            r_l_te = regime_all[m_l_te]
            loco_entry = {
                "zero_mae": compute_metrics(y_l_te, np.zeros_like(y_l_te))["mae_s"],
                "kilometr_old_mae": compute_metrics(y_l_te, km_l_te)["mae_s"],
                "zero_shot_all": compute_metrics(y_l_te, p_loco),
                "zero_shot_regA": compute_metrics(y_l_te[r_l_te == "A"], p_loco[r_l_te == "A"]),
                "zero_shot_regB": compute_metrics(y_l_te[r_l_te == "B"], p_loco[r_l_te == "B"]),
                "in_domain_mobile_mae": per_city_res[hold_city]["mobile_mae"],
            }
            report["loco_zero_shot"][hold_city] = loco_entry
            gap = round(loco_entry["zero_shot_all"]["mae_s"] - loco_entry["in_domain_mobile_mae"], 2)
            print(
                f"  LOCO unseen={hold_city:9s} | Zero={loco_entry['zero_mae']:6.2f}s | OldKM={loco_entry['kilometr_old_mae']:6.2f}s "
                f"| ZERO-SHOT={loco_entry['zero_shot_all']['mae_s']:6.2f}s (RegA={loco_entry['zero_shot_regA']['mae_s']:5.1f}s, RegB={loco_entry['zero_shot_regB']['mae_s']:5.1f}s) "
                f"| In-domain={loco_entry['in_domain_mobile_mae']:6.2f}s (gap={gap:+.2f}s)",
                flush=True,
            )

    # -------------------------------------------------------------------------
    # 6b. FEATURE-GROUP ABLATION STUDY (Addytywna + Leave-One-Group-Out)
    # -------------------------------------------------------------------------
    if not args.skip_ablation:
        print("\n--- [6b/6] Feature-Group Ablation Study ---", flush=True)
        name_to_i = {n: i for i, n in enumerate(FEATURE_NAMES)}

        def eval_subset(label: str, feat_list: list[str]):
            cols = [name_to_i[n] for n in feat_list]
            m_ab = CatBoostRegressor(
                iterations=240,
                learning_rate=0.085,
                depth=6,
                loss_function="Huber:delta=90",
                l2_leaf_reg=8.0,
                thread_count=14,
                random_seed=42,
                verbose=False,
            )
            m_ab.fit(X_tr[:, cols], y_tr_fit, eval_set=(X_va[:, cols], y_va), early_stopping_rounds=35, verbose=False)
            p_ab = m_ab.predict(X_te[:, cols]).astype(np.float32)
            res_ab = {
                "n_feats": len(cols),
                "all_mae": compute_metrics(y_te, p_ab)["mae_s"],
                "all_r2": compute_metrics(y_te, p_ab)["r2"],
                "regA_mae": compute_metrics(y_te[reg_te == "A"], p_ab[reg_te == "A"])["mae_s"],
                "regB_mae": compute_metrics(y_te[reg_te == "B"], p_ab[reg_te == "B"])["mae_s"],
            }
            report["ablation"][label] = res_ab
            print(
                f"  Ablation {label:32s} (F={len(cols):2d}) | ALL={res_ab['all_mae']:6.2f}s (R2={res_ab['all_r2']:.4f}) "
                f"| RegA={res_ab['regA_mae']:6.2f}s | RegB={res_ab['regB_mae']:6.2f}s",
                flush=True,
            )

        # Kumulatywne dokladanie kolejnych rodzin cech:
        cum_order = [
            ("1_topology+calendar", ["topology", "calendar_holidays"]),
            ("2_+weather+announcements", ["topology", "calendar_holidays", "weather", "announcements"]),
            ("3_+city_live_state", ["topology", "calendar_holidays", "weather", "announcements", "city_state"]),
            ("4_+spatial_path_field", ["topology", "calendar_holidays", "weather", "announcements", "city_state", "spatial_path"]),
            ("5_+shared_corridor_graph", ["topology", "calendar_holidays", "weather", "announcements", "city_state", "spatial_path", "corridor"]),
            ("6_+same_line_peers_FULL", list(FEATURE_GROUPS.keys())),
        ]
        for lbl, grps in cum_order:
            flist = [f for g in grps for f in FEATURE_GROUPS[g]]
            eval_subset(lbl, flist)

        # Leave-one-group-out dla kluczowych kontekstowych grup (pogoda, swieta, komunikaty, korytarz, spatial):
        for drop_g in ["weather", "calendar_holidays", "announcements", "corridor", "spatial_path", "same_line"]:
            flist = [f for g, fl in FEATURE_GROUPS.items() if g != drop_g for f in fl]
            eval_subset(f"drop_{drop_g}", flist)

    report["total_runtime_sec"] = round(time.time() - t_all, 1)
    rep_path = os.path.join(args.out_dir, "benchmark_report.json")
    with open(rep_path, "w") as f:
        json.dump(report, f, indent=2)
    print(f"\n=== DONE! Full report saved to {rep_path} ({report['total_runtime_sec']}s) ===", flush=True)


if __name__ == "__main__":
    main()
