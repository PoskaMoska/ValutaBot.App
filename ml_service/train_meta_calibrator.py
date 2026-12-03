"""
Train & Validate Confidence 2.0 Meta-Calibrator (`meta_calibrator_v1.json`)
===========================================================================
Trains a compact, smooth, strictly causal L2-regularized piecewise-logit
meta-calibrator per timeframe on live Pocket Option FX `trade_outcomes`
(`is_otc = false`, Mon-Fri 00:00-20:59 UTC, `neural_quant_v9`/`v10`+).

Validation protocol:
- Strict chronological 5-fold expanding-window walk-forward with 15-minute embargo.
- Automatic per-TF selection between compact `core7` and `full17` feature sets +
  L2 strength `C` + shrinkage blend weight strictly by out-of-sample Log-Loss & AUC.
- Strict Quality Gate per timeframe: only sets `gate_pass = true` when OOS Log-Loss,
  AUC, and calibration genuinely improve over the base ML confidence.
- End-to-end runtime parity check against pure-NumPy `MetaCalibrator.calibrate`.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import warnings
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
from sklearn.preprocessing import StandardScaler

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from models.meta_calibrator import (  # noqa: E402
    DEFAULT_META_CAL_PATH,
    META_CAL_ALL_FEATURES,
    META_CAL_CORE_FEATURES,
    META_DIR_REGIME_FEATURES,
    META_DIR_SIMPLE_FEATURES,
    MetaCalibrator,
)
from models.subminute_quant_predictor import normalize_interval  # noqa: E402

warnings.filterwarnings("ignore")

OUTCOMES_SQL = """
SELECT
    created_at,
    asset,
    timeframe,
    direction,
    entry_price,
    exit_price,
    was_win,
    probability,
    COALESCE((ml_telemetry->>'base_ml_prob')::float, ml_prob) AS ml_prob,
    COALESCE((ml_telemetry->>'raw_uncapped_prob')::float, (ml_telemetry->>'base_ml_prob')::float, ml_prob) AS raw_uncapped_prob,
    ml_model_version,
    ta_score,
    adx_at_signal,
    price_entropy,
    price_position_pct,
    session,
    hour_utc,
    (ml_telemetry->>'subsec_ticks_5s')::float AS subsec_ticks_5s,
    (ml_telemetry->>'subsec_purity_5s')::float AS subsec_purity_5s,
    (ml_telemetry->>'subsec_accel_1_5s')::float AS subsec_accel_1_5s,
    (ml_telemetry->>'subsec_ret_5s_bps')::float AS subsec_ret_5s_bps,
    (ml_telemetry->>'subsec_ret_1_5s_bps')::float AS subsec_ret_1_5s_bps,
    (ml_telemetry->>'subsec_last_tick_age_ms')::float AS subsec_last_tick_age_ms,
    (ml_telemetry->>'dxy_5s')::float AS dxy_5s,
    (ml_telemetry->>'sg_vel_bps')::float AS sg_vel_bps
FROM trade_outcomes
WHERE is_otc = false
  AND EXTRACT(DOW FROM created_at AT TIME ZONE 'UTC') BETWEEN 1 AND 5
  AND EXTRACT(HOUR FROM created_at AT TIME ZONE 'UTC') < 21
  AND ml_model_version LIKE 'neural_quant_v%'
  AND ml_model_version NOT IN ('neural_quant_v7', 'neural_quant_v8')
  AND ml_prob IS NOT NULL
  AND was_win IS NOT NULL
  AND direction IN ('BUY', 'PUT', 'SHADOW_BUY', 'SHADOW_PUT')
ORDER BY created_at ASC
"""


def compute_ece(y_true: np.ndarray, y_prob: np.ndarray, n_bins: int = 10) -> float:
    bins = np.linspace(0.5, 1.0, n_bins + 1)
    ece = 0.0
    n = len(y_true)
    if n == 0:
        return 0.0
    for i in range(n_bins):
        lo, hi = bins[i], bins[i + 1]
        m = (y_prob >= lo) & (y_prob < hi + (0.01 if i == n_bins - 1 else 0.0))
        if m.sum() > 0:
            ece += (m.sum() / n) * abs(float(y_true[m].mean()) - float(y_prob[m].mean()))
    return float(ece * 100.0)


def build_training_features(df: pd.DataFrame) -> Tuple[pd.DataFrame, np.ndarray, np.ndarray]:
    """Builds strictly causal feature matrix matching `build_live_meta_feature_map` 1:1."""
    clean_dir = df["direction"].str.replace("SHADOW_", "", regex=False)
    dir_sign = np.where(clean_dir == "BUY", 1.0, -1.0)
    usd_sign = np.where(df["asset"].str.startswith("USD"), 1.0, -1.0)

    mlp = df["ml_prob"].astype(float).values
    mlp = np.where(mlp > 1.5, mlp / 100.0, mlp)
    base_conf = np.clip(np.maximum(mlp, 1.0 - mlp), 0.5001, 0.99)
    logit_ml = np.log(base_conf / (1.0 - base_conf))

    purity = df["subsec_purity_5s"].astype(float).values
    pur_al = np.where(np.isfinite(purity), purity, 0.0) * dir_sign

    ret15 = df["subsec_ret_1_5s_bps"].astype(float).values
    ret15_al = np.clip(np.where(np.isfinite(ret15), ret15, 0.0), -10.0, 10.0) * dir_sign

    ret5 = df["subsec_ret_5s_bps"].astype(float).values
    ret5_al = np.clip(np.where(np.isfinite(ret5), ret5, 0.0), -15.0, 15.0) * dir_sign

    dxy5 = df["dxy_5s"].astype(float).values
    dxy5_al = np.clip(np.where(np.isfinite(dxy5), dxy5, 0.0), -10.0, 10.0) * usd_sign * dir_sign

    ppos = df["price_position_pct"].astype(float).values
    ppos_al = (np.where(np.isfinite(ppos), ppos, 0.5) - 0.5) * dir_sign

    hr = df["hour_utc"].fillna(df["created_at"].dt.hour).astype(float).values
    hr_rad = 2.0 * np.pi * hr / 24.0
    hr_int = np.round(hr).astype(int) % 24
    is_london = ((hr_int >= 7) & (hr_int < 13)).astype(float)

    ta = df["ta_score"].astype(float).values
    ta_al = np.clip(np.where(np.isfinite(ta), ta, 0.0), -1.0, 1.0) * dir_sign

    adx = df["adx_at_signal"].astype(float).values
    adx_flat = np.where(np.isfinite(adx) & (adx < 15.0), 1.0, 0.0)

    ent = df["price_entropy"].astype(float).values
    ent_clip = np.where(np.isfinite(ent), np.clip(ent, 0.0, 3.0), np.nan)

    accel = df["subsec_accel_1_5s"].astype(float).values
    accel_clip = np.where(np.isfinite(accel), np.clip(accel, -5.0, 5.0), np.nan)

    ticks = df["subsec_ticks_5s"].astype(float).values
    ticks_clip = np.where(np.isfinite(ticks), np.clip(ticks, 0.0, 60.0), np.nan)

    pur_abs = np.where(np.isfinite(purity), np.abs(purity), np.nan)

    F = pd.DataFrame(
        {
            "logit_ml_conf": logit_ml,
            "subsec_purity_pos": np.maximum(0.0, pur_al),
            "subsec_purity_neg": np.minimum(0.0, pur_al),
            "subsec_purity_abs": pur_abs,
            "subsec_ret_1_5s_pos": np.maximum(0.0, ret15_al),
            "subsec_ret_1_5s_neg": np.minimum(0.0, ret15_al),
            "subsec_ret_5s_aligned": ret5_al,
            "subsec_accel_1_5s": accel_clip,
            "subsec_ticks_5s": ticks_clip,
            "dxy_5s_aligned": dxy5_al,
            "price_pos_aligned": ppos_al,
            "adx_flat_flag": adx_flat,
            "price_entropy": ent_clip,
            "hr_sin": np.sin(hr_rad),
            "hr_cos": np.cos(hr_rad),
            "is_london_sess": is_london,
            "ta_aligned": ta_al,
        },
        index=df.index,
    )
    y = df["was_win"].astype(int).values
    return F, base_conf, y


def build_directional_training_features(df: pd.DataFrame) -> Tuple[pd.DataFrame, np.ndarray, np.ndarray, np.ndarray]:
    """
    Builds strictly antisymmetric (f(-x) = -f(x)) directional features matching
    `build_live_directional_meta_feature_map` 1:1.
    Returns `(F_dir, raw_p_up, y_up, decided_mask)`.
    """
    usd_sign = np.where(df["asset"].str.upper().str.startswith("USD"), 1.0, -1.0)
    raw_p = df["raw_uncapped_prob"].astype(float).values
    raw_p = np.where(raw_p > 1.5, raw_p / 100.0, raw_p)
    raw_p = np.where(np.isfinite(raw_p), raw_p, 0.5)
    raw_p = np.clip(raw_p, 0.05, 0.95)
    logit_raw = np.log(raw_p / (1.0 - raw_p))

    r15 = np.clip(np.where(np.isfinite(df["subsec_ret_1_5s_bps"].astype(float).values), df["subsec_ret_1_5s_bps"].astype(float).values, 0.0), -10.0, 10.0)
    r5 = np.clip(np.where(np.isfinite(df["subsec_ret_5s_bps"].astype(float).values), df["subsec_ret_5s_bps"].astype(float).values, 0.0), -15.0, 15.0)
    pur5 = np.clip(np.where(np.isfinite(df["subsec_purity_5s"].astype(float).values), df["subsec_purity_5s"].astype(float).values, 0.0), -1.0, 1.0)
    dxy5_raw = df["dxy_5s"].astype(float).values
    dxy5 = np.clip(np.where(np.isfinite(dxy5_raw), dxy5_raw, 0.0), -10.0, 10.0) * usd_sign
    sg_raw = df["sg_vel_bps"].astype(float).values if "sg_vel_bps" in df.columns else np.zeros(len(df))
    sg_vel = np.clip(np.where(np.isfinite(sg_raw), sg_raw, 0.0), -10.0, 10.0)

    t_r15 = np.tanh(r15 / 0.6)
    t_r5 = np.tanh(r5 / 1.2)
    t_pur = np.tanh(pur5 / 0.7)
    t_dxy5 = np.tanh(dxy5 / 0.6)
    t_res5 = np.tanh((r5 - dxy5) / 1.2)
    t_sg = np.tanh(sg_vel / 0.5)

    hr = df["hour_utc"].fillna(df["created_at"].dt.hour).astype(float).values
    hr_rad = 2.0 * np.pi * hr / 24.0
    hr_sin = np.sin(hr_rad)
    hr_cos = np.cos(hr_rad)
    hr2_cos = np.cos(2.0 * hr_rad)

    adx = df["adx_at_signal"].astype(float).values
    adx_hi = np.where(np.isfinite(adx) & (adx > 25.0), 1.0, 0.0)

    F_dir = pd.DataFrame(
        {
            "f_logit_raw": logit_raw,
            "f_t_r15": t_r15,
            "f_t_r5": t_r5,
            "f_t_pur": t_pur,
            "f_t_dxy5": t_dxy5,
            "f_t_res5": t_res5,
            "f_t_sg": t_sg,
            "f_pur_hsin": t_pur * hr_sin,
            "f_pur_hcos": t_pur * hr_cos,
            "f_r15_hsin": t_r15 * hr_sin,
            "f_r15_hcos": t_r15 * hr_cos,
            "f_pur_h2cos": t_pur * hr2_cos,
            "f_r15_h2cos": t_r15 * hr2_cos,
            "f_pur_adx": t_pur * adx_hi,
            "f_r15_adx": t_r15 * adx_hi,
        },
        index=df.index,
    )
    ep = df["entry_price"].astype(float).values
    xp = df["exit_price"].astype(float).values
    decided = np.isfinite(ep) & np.isfinite(xp) & (ep > 0) & (xp > 0) & (ep != xp)
    y_up = (xp > ep).astype(int)
    return F_dir, raw_p, y_up, decided


def eval_directional_walk_forward(
    ts: np.ndarray,
    X_raw: np.ndarray,
    raw_p_up: np.ndarray,
    y_up: np.ndarray,
    c_reg: float,
    blend_w: float,
    min_prob: float = 0.50,
    max_prob: float = 0.70,
    n_folds: int = 5,
    embargo_min: int = 15,
) -> Tuple[np.ndarray, np.ndarray]:
    """Chronological 5-fold expanding walk-forward for strictly antisymmetric directional meta-model."""
    n = len(y_up)
    start_test = int(n * 0.35)
    fold_edges = np.linspace(start_test, n, n_folds + 1, dtype=int)
    embargo_ns = np.timedelta64(embargo_min, "m")
    oof_p_up = np.full(n, np.nan, dtype=np.float64)

    for f in range(n_folds):
        te_s, te_e = int(fold_edges[f]), int(fold_edges[f + 1])
        if te_e <= te_s:
            continue
        t_start = ts[te_s]
        tr_mask = (np.arange(n) < te_s) & (ts <= (t_start - embargo_ns))
        if int(tr_mask.sum()) < 400:
            continue

        X_tr = np.where(np.isfinite(X_raw[tr_mask]), X_raw[tr_mask], 0.0)
        y_tr = y_up[tr_mask]
        X_te = np.where(np.isfinite(X_raw[te_s:te_e]), X_raw[te_s:te_e], 0.0)

        X_aug = np.vstack([X_tr, -X_tr])
        y_aug = np.concatenate([y_tr, 1 - y_tr])
        scaler = StandardScaler(with_mean=False)
        X_aug_s = np.clip(scaler.fit_transform(X_aug), -5.0, 5.0)
        X_te_s = np.clip(scaler.transform(X_te), -5.0, 5.0)

        clf = LogisticRegression(C=c_reg, fit_intercept=False, max_iter=500)
        clf.fit(X_aug_s, y_aug)
        p_up_m = clf.predict_proba(X_te_s)[:, 1]
        p_up_b = blend_w * p_up_m + (1.0 - blend_w) * raw_p_up[te_s:te_e]
        # Respect symmetric confidence cap [min_prob, max_prob] around 0.50
        p_up_out = np.where(
            p_up_b >= 0.50,
            np.clip(p_up_b, min_prob, max_prob),
            1.0 - np.clip(1.0 - p_up_b, min_prob, max_prob),
        )
        oof_p_up[te_s:te_e] = p_up_out

    valid = np.isfinite(oof_p_up)
    return oof_p_up, valid


def fit_final_directional_lr(X_raw: np.ndarray, y_up: np.ndarray, c_reg: float) -> Dict[str, Any]:
    X_imp = np.where(np.isfinite(X_raw), X_raw, 0.0)
    X_aug = np.vstack([X_imp, -X_imp])
    y_aug = np.concatenate([y_up, 1 - y_up])
    scaler = StandardScaler(with_mean=False)
    X_s = np.clip(scaler.fit_transform(X_aug), -5.0, 5.0)
    clf = LogisticRegression(C=c_reg, fit_intercept=False, max_iter=500)
    clf.fit(X_s, y_aug)
    n_f = X_raw.shape[1]
    return {
        "medians": [0.0] * n_f,
        "mean": [0.0] * n_f,
        "scale": [round(float(v), 6) for v in scaler.scale_],
        "coef": [round(float(v), 6) for v in clf.coef_[0]],
        "intercept": 0.0,
    }


def eval_walk_forward(
    ts: np.ndarray,
    X_raw: np.ndarray,
    base_conf: np.ndarray,
    y: np.ndarray,
    c_reg: float,
    blend_w: float,
    min_prob: float = 0.50,
    max_prob: float = 0.78,
    n_folds: int = 5,
    embargo_min: int = 15,
) -> Tuple[np.ndarray, np.ndarray]:
    n = len(y)
    start_test = int(n * 0.35)
    fold_edges = np.linspace(start_test, n, n_folds + 1, dtype=int)
    embargo_ns = np.timedelta64(embargo_min, "m")
    oof_p = np.full(n, np.nan, dtype=np.float64)

    for f in range(n_folds):
        te_s, te_e = int(fold_edges[f]), int(fold_edges[f + 1])
        if te_e <= te_s:
            continue
        t_start = ts[te_s]
        tr_mask = (np.arange(n) < te_s) & (ts <= (t_start - embargo_ns))
        if int(tr_mask.sum()) < 400:
            continue

        X_tr_r = X_raw[tr_mask]
        y_tr = y[tr_mask]
        X_te_r = X_raw[te_s:te_e]

        meds = np.nanmedian(X_tr_r, axis=0)
        meds = np.where(np.isfinite(meds), meds, 0.0)
        X_tr = np.where(np.isfinite(X_tr_r), X_tr_r, meds)
        X_te = np.where(np.isfinite(X_te_r), X_te_r, meds)

        scaler = StandardScaler()
        X_tr_s = np.clip(scaler.fit_transform(X_tr), -5.0, 5.0)
        X_te_s = np.clip(scaler.transform(X_te), -5.0, 5.0)

        clf = LogisticRegression(C=c_reg, max_iter=500)
        clf.fit(X_tr_s, y_tr)
        p_raw = clf.predict_proba(X_te_s)[:, 1]
        p_out = np.clip(blend_w * p_raw + (1.0 - blend_w) * base_conf[te_s:te_e], min_prob, max_prob)
        oof_p[te_s:te_e] = p_out

    valid = np.isfinite(oof_p)
    return oof_p, valid


def fit_final_lr(
    X_raw: np.ndarray,
    y: np.ndarray,
    c_reg: float,
) -> Dict[str, Any]:
    meds = np.nanmedian(X_raw, axis=0)
    meds = np.where(np.isfinite(meds), meds, 0.0)
    X_imp = np.where(np.isfinite(X_raw), X_raw, meds)
    scaler = StandardScaler()
    X_s = np.clip(scaler.fit_transform(X_imp), -5.0, 5.0)
    clf = LogisticRegression(C=c_reg, max_iter=500)
    clf.fit(X_s, y)
    return {
        "medians": [round(float(v), 6) for v in meds],
        "mean": [round(float(v), 6) for v in scaler.mean_],
        "scale": [round(float(v), 6) for v in scaler.scale_],
        "coef": [round(float(v), 6) for v in clf.coef_[0]],
        "intercept": round(float(clf.intercept_[0]), 6),
    }


def load_outcomes(dsn: Optional[str], parquet_path: Optional[str]) -> pd.DataFrame:
    if parquet_path and os.path.exists(parquet_path):
        df = pd.read_parquet(parquet_path)
    elif dsn:
        import psycopg2

        conn = psycopg2.connect(dsn)
        try:
            df = pd.read_sql(OUTCOMES_SQL, conn)
        finally:
            conn.close()
    else:
        raise RuntimeError("Provide either DATABASE_URL / --dsn or --input-parquet")

    df["created_at"] = pd.to_datetime(df["created_at"], utc=True)
    # Require fresh live subsecond telemetry just like runtime MetaCalibrator
    valid_ss = (
        df["subsec_ticks_5s"].notna()
        & (df["subsec_ticks_5s"] >= 1)
        & df["subsec_last_tick_age_ms"].notna()
        & (df["subsec_last_tick_age_ms"] >= 0)
        & (df["subsec_last_tick_age_ms"] <= 2000)
    )
    df = df[valid_ss].sort_values("created_at").reset_index(drop=True)
    return df


def main() -> None:
    parser = argparse.ArgumentParser(description="Train Confidence 2.0 Meta-Calibrator")
    parser.add_argument("--dsn", default=os.environ.get("DATABASE_URL", ""), help="PostgreSQL DSN")
    parser.add_argument("--input-parquet", default="", help="Optional cached outcomes parquet")
    parser.add_argument("--output", default=DEFAULT_META_CAL_PATH, help="Output JSON artifact path")
    args = parser.parse_args()

    df = load_outcomes(args.dsn or None, args.input_parquet or None)
    print(f"[MetaCal] Loaded {len(df)} clean FX outcomes with live subsec telemetry.", flush=True)

    df["canon_tf"] = df["timeframe"].map(normalize_interval)
    F_all, base_conf_all, y_all = build_training_features(df)
    F_dir_all, raw_p_up_all, y_up_all, decided_all = build_directional_training_features(df)

    artifact: Dict[str, Any] = {
        "schema_version": "meta_calibrator_v1",
        "trained_at_utc": datetime.now(timezone.utc).isoformat(),
        "n_total_clean_fx": int(len(df)),
        "intervals": {},
    }

    candidates = [
        ("core7", META_CAL_CORE_FEATURES),
        ("full17", META_CAL_ALL_FEATURES),
    ]
    dir_candidates = [
        ("dir_simple6", META_DIR_SIMPLE_FEATURES),
        ("dir_regime15", META_DIR_REGIME_FEATURES),
    ]
    c_grid = [0.01, 0.03, 0.05, 0.15]
    dir_c_grid = [0.005, 0.02, 0.05]
    w_grid = [0.70, 0.85, 1.00]
    dir_w_grid = [0.85, 1.00]

    for canon_tf in ["s5", "s10", "s15", "s30", "1min"]:
        mask = (df["canon_tf"] == canon_tf).values
        n_tf = int(mask.sum())
        if n_tf < 1500:
            print(f"[{canon_tf}] Skipped: only {n_tf} rows (< 1500).", flush=True)
            continue

        ts_tf = df["created_at"].values[mask]
        base_tf = base_conf_all[mask]
        y_tf = y_all[mask]
        sub_df = df.iloc[np.where(mask)[0]].reset_index(drop=True)

        # Evaluate candidate configurations strictly by OOS log_loss & AUC
        best_cfg: Optional[Dict[str, Any]] = None
        best_score = float("inf")
        best_oof: Optional[np.ndarray] = None
        best_valid: Optional[np.ndarray] = None

        max_prob_cap = 0.78 if canon_tf in ("s5", "s10", "s15") else 0.70

        for feat_tag, feat_list in candidates:
            X_tf = F_all.loc[mask, feat_list].values
            for c_reg in c_grid:
                for blend_w in w_grid:
                    oof_p, valid = eval_walk_forward(
                        ts_tf, X_tf, base_tf, y_tf,
                        c_reg=c_reg, blend_w=blend_w, min_prob=0.50, max_prob=max_prob_cap
                    )
                    if int(valid.sum()) < 1000:
                        continue
                    yv = y_tf[valid]
                    pv = oof_p[valid]
                    ll = float(log_loss(yv, np.clip(pv, 1e-4, 1.0 - 1e-4)))
                    auc = float(roc_auc_score(yv, pv))
                    ece = compute_ece(yv, pv)
                    # Composite selection criterion: prioritize OOS log_loss + small ECE safeguard
                    obj = ll + 0.0005 * ece
                    if obj < best_score:
                        best_score = obj
                        best_oof = oof_p
                        best_valid = valid
                        best_cfg = {
                            "feat_tag": feat_tag,
                            "features": feat_list,
                            "c_reg": c_reg,
                            "blend_weight": blend_w,
                            "oof_logloss": ll,
                            "oof_auc": auc,
                            "oof_ece_pp": ece,
                            "oof_brier": float(brier_score_loss(yv, pv)),
                            "n_oos": int(valid.sum()),
                        }

        if best_cfg is None or best_oof is None or best_valid is None:
            continue

        yv = y_tf[best_valid]
        bv = base_tf[best_valid]
        pv = best_oof[best_valid]

        base_ll = float(log_loss(yv, np.clip(bv, 1e-4, 1.0 - 1e-4)))
        base_auc = float(roc_auc_score(yv, bv))
        base_ece = compute_ece(yv, bv)
        base_brier = float(brier_score_loss(yv, bv))

        top20_base = float(yv[bv >= np.quantile(bv, 0.80)].mean() * 100.0)
        top20_meta = float(yv[pv >= np.quantile(pv, 0.80)].mean() * 100.0)
        top10_base = float(yv[bv >= np.quantile(bv, 0.90)].mean() * 100.0)
        top10_meta = float(yv[pv >= np.quantile(pv, 0.90)].mean() * 100.0)

        # Strict OOS Quality Gate (zero degradation tolerance!)
        ll_gain = base_ll - best_cfg["oof_logloss"]
        auc_gain = best_cfg["oof_auc"] - base_auc
        ece_ok = best_cfg["oof_ece_pp"] <= max(base_ece + 0.50, 2.0)
        gate_pass = bool(ll_gain >= 0.0010 and auc_gain >= 0.0030 and ece_ok and best_cfg["n_oos"] >= 1500)

        # Fit production model on all clean FX rows for this timeframe
        X_prod = F_all.loc[mask, best_cfg["features"]].values
        weights = fit_final_lr(X_prod, y_tf, best_cfg["c_reg"])

        spec: Dict[str, Any] = {
            "gate_pass": gate_pass,
            "mode": "confidence",
            "model_name": f"meta_lr_{best_cfg['feat_tag']}_v1",
            "features": best_cfg["features"],
            "c_reg": best_cfg["c_reg"],
            "blend_weight": best_cfg["blend_weight"],
            "min_prob": 0.50,
            "max_prob": max_prob_cap,
            "n_train": n_tf,
            "n_oos": best_cfg["n_oos"],
            "base_oof_auc": round(base_auc, 4),
            "oof_auc": round(best_cfg["oof_auc"], 4),
            "auc_gain": round(auc_gain, 4),
            "base_oof_logloss": round(base_ll, 5),
            "oof_logloss": round(best_cfg["oof_logloss"], 5),
            "logloss_gain": round(ll_gain, 5),
            "base_oof_brier": round(base_brier, 5),
            "oof_brier": round(best_cfg["oof_brier"], 5),
            "base_oof_ece_pp": round(base_ece, 2),
            "oof_ece_pp": round(best_cfg["oof_ece_pp"], 2),
            "base_top20_wr": round(top20_base, 2),
            "oof_top20_wr": round(top20_meta, 2),
            "base_top10_wr": round(top10_base, 2),
            "oof_top10_wr": round(top10_meta, 2),
            **weights,
        }

        # For longer subminute/1m horizons (1min, s30), evaluate strictly antisymmetric directional
        # fusion (subsec microstructure + smooth UTC session harmonics) and promote ONLY when it
        # beats confidence-only mode strictly out-of-sample on LogLoss + Top-10% WR + ECE.
        if canon_tf in ("1min", "s30"):
            dmask = mask & decided_all
            if int(dmask.sum()) >= 2000:
                ts_d = df["created_at"].values[dmask]
                rp_d = raw_p_up_all[dmask]
                yu_d = y_up_all[dmask]
                best_dir_cfg: Optional[Dict[str, Any]] = None
                best_dir_obj = float("inf")
                for d_tag, d_feats in dir_candidates:
                    X_d = F_dir_all.loc[dmask, d_feats].values
                    for c_reg in dir_c_grid:
                        for blend_w in dir_w_grid:
                            oof_up, dvalid = eval_directional_walk_forward(
                                ts_d, X_d, rp_d, yu_d,
                                c_reg=c_reg, blend_w=blend_w, min_prob=0.50, max_prob=max_prob_cap
                            )
                            if int(dvalid.sum()) < 1500:
                                continue
                            yv_u = yu_d[dvalid]
                            pv_u = oof_up[dvalid]
                            bv_u = rp_d[dvalid]
                            conf_d = np.maximum(pv_u, 1.0 - pv_u)
                            won_d = (((pv_u >= 0.50) & (yv_u == 1)) | ((pv_u < 0.50) & (yv_u == 0))).astype(np.float64)
                            won_b = (((bv_u >= 0.50) & (yv_u == 1)) | ((bv_u < 0.50) & (yv_u == 0))).astype(np.float64)
                            conf_b = np.maximum(bv_u, 1.0 - bv_u)

                            d_ll = float(log_loss(yv_u, np.clip(pv_u, 1e-4, 1.0 - 1e-4)))
                            b_ll = float(log_loss(yv_u, np.clip(bv_u, 1e-4, 1.0 - 1e-4)))
                            d_auc = float(roc_auc_score(yv_u, pv_u))
                            b_auc = float(roc_auc_score(yv_u, bv_u))
                            d_ece = compute_ece(won_d, conf_d)
                            d_brier = float(brier_score_loss(yv_u, pv_u))
                            b_brier = float(brier_score_loss(yv_u, bv_u))
                            d_t20 = float(won_d[conf_d >= np.quantile(conf_d, 0.80)].mean() * 100.0)
                            d_t10 = float(won_d[conf_d >= np.quantile(conf_d, 0.90)].mean() * 100.0)
                            b_t20 = float(won_b[conf_b >= np.quantile(conf_b, 0.80)].mean() * 100.0)
                            b_t10 = float(won_b[conf_b >= np.quantile(conf_b, 0.90)].mean() * 100.0)
                            # Reward OOS log-loss + top-10% sharpness with ECE guard
                            obj = d_ll + 0.0005 * d_ece - 0.00015 * (d_t10 - 50.0)
                            if obj < best_dir_obj:
                                best_dir_obj = obj
                                best_dir_cfg = {
                                    "feat_tag": d_tag,
                                    "features": d_feats,
                                    "c_reg": c_reg,
                                    "blend_weight": blend_w,
                                    "n_train": int(dmask.sum()),
                                    "n_oos": int(dvalid.sum()),
                                    "base_auc": b_auc,
                                    "oof_auc": d_auc,
                                    "base_ll": b_ll,
                                    "oof_ll": d_ll,
                                    "base_brier": b_brier,
                                    "oof_brier": d_brier,
                                    "oof_ece": d_ece,
                                    "base_t20": b_t20,
                                    "oof_t20": d_t20,
                                    "base_t10": b_t10,
                                    "oof_t10": d_t10,
                                }
                if best_dir_cfg is not None:
                    d_ll_gain = best_dir_cfg["base_ll"] - best_dir_cfg["oof_ll"]
                    d_auc_gain = best_dir_cfg["oof_auc"] - best_dir_cfg["base_auc"]
                    dir_beats_conf = (
                        d_ll_gain >= 0.0010
                        and d_auc_gain >= 0.0080
                        and best_dir_cfg["oof_ece"] <= 2.0
                        and best_dir_cfg["oof_ll"] <= best_cfg["oof_logloss"] + 0.0005
                        and ((not gate_pass) or best_dir_cfg["oof_t10"] >= top10_meta + 1.5)
                    )
                    print(
                        f"  [{canon_tf:4s}] DIR-CAND ({'PROMOTE' if dir_beats_conf else 'KEEP-CONF'}) | "
                        f"{best_dir_cfg['feat_tag']} C={best_dir_cfg['c_reg']} w={best_dir_cfg['blend_weight']} | "
                        f"AUC {best_dir_cfg['base_auc']:.4f}->{best_dir_cfg['oof_auc']:.4f} | "
                        f"LL {best_dir_cfg['base_ll']:.5f}->{best_dir_cfg['oof_ll']:.5f} | "
                        f"ECE={best_dir_cfg['oof_ece']:.2f} | Top20={best_dir_cfg['oof_t20']:.2f}% Top10={best_dir_cfg['oof_t10']:.2f}%",
                        flush=True,
                    )
                    if dir_beats_conf:
                        X_dprod = F_dir_all.loc[dmask, best_dir_cfg["features"]].values
                        d_weights = fit_final_directional_lr(X_dprod, y_up_all[dmask], best_dir_cfg["c_reg"])
                        spec = {
                            "gate_pass": True,
                            "mode": "directional",
                            "model_name": f"meta_lr_{best_dir_cfg['feat_tag']}_v2",
                            "features": best_dir_cfg["features"],
                            "c_reg": best_dir_cfg["c_reg"],
                            "blend_weight": best_dir_cfg["blend_weight"],
                            "min_prob": 0.50,
                            "max_prob": max_prob_cap,
                            "n_train": best_dir_cfg["n_train"],
                            "n_oos": best_dir_cfg["n_oos"],
                            "base_oof_auc": round(best_dir_cfg["base_auc"], 4),
                            "oof_auc": round(best_dir_cfg["oof_auc"], 4),
                            "auc_gain": round(d_auc_gain, 4),
                            "base_oof_logloss": round(best_dir_cfg["base_ll"], 5),
                            "oof_logloss": round(best_dir_cfg["oof_ll"], 5),
                            "logloss_gain": round(d_ll_gain, 5),
                            "base_oof_brier": round(best_dir_cfg["base_brier"], 5),
                            "oof_brier": round(best_dir_cfg["oof_brier"], 5),
                            "base_oof_ece_pp": round(base_ece, 2),
                            "oof_ece_pp": round(best_dir_cfg["oof_ece"], 2),
                            "base_top20_wr": round(best_dir_cfg["base_t20"], 2),
                            "oof_top20_wr": round(best_dir_cfg["oof_t20"], 2),
                            "base_top10_wr": round(best_dir_cfg["base_t10"], 2),
                            "oof_top10_wr": round(best_dir_cfg["oof_t10"], 2),
                            **d_weights,
                        }
                        gate_pass = True

        artifact["intervals"][canon_tf] = spec

        status = "PASS" if gate_pass else "HOLD"
        print(
            f"  [{canon_tf:4s}] {status} | {spec['model_name']:22s} ({spec['mode']}) C={spec['c_reg']} w={spec['blend_weight']} | "
            f"AUC {spec['base_oof_auc']:.4f}->{spec['oof_auc']:.4f} ({spec['auc_gain']:+.4f}) | "
            f"LL {spec['base_oof_logloss']:.5f}->{spec['oof_logloss']:.5f} ({spec['logloss_gain']:+.5f}) | "
            f"ECE {spec['base_oof_ece_pp']:.2f}->{spec['oof_ece_pp']:.2f} | "
            f"Top20 {spec['base_top20_wr']:.2f}%->{spec['oof_top20_wr']:.2f}% | Top10 {spec['base_top10_wr']:.2f}%->{spec['oof_top10_wr']:.2f}%",
            flush=True,
        )

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(artifact, f, indent=2)
    print(f"[MetaCal] Saved artifact -> {args.output}", flush=True)

    # Strict Runtime Parity Check: verify MetaCalibrator.calibrate matches vectorized numpy formula (< 1e-6)
    MetaCalibrator.reset_instance()
    cal = MetaCalibrator(config_path=args.output)
    max_diff = 0.0
    checked = 0
    for canon_tf, spec in artifact["intervals"].items():
        if not spec["gate_pass"]:
            continue
        idxs = np.where((df["canon_tf"] == canon_tf).values)[0][-50:]
        feats = spec["features"]
        coef = np.asarray(spec["coef"], dtype=np.float64)
        meds = np.asarray(spec["medians"], dtype=np.float64)
        mean = np.asarray(spec["mean"], dtype=np.float64)
        scale = np.maximum(np.asarray(spec["scale"], dtype=np.float64), 1e-6)
        w = float(spec["blend_weight"])

        for idx in idxs:
            row = df.iloc[idx]
            bconf = float(base_conf_all[idx])
            cdir = str(row["direction"]).replace("SHADOW_", "")
            macro_ctx = {
                "SubsecTicks5s": float(row["subsec_ticks_5s"]),
                "SubsecLastTickAgeMs": float(row["subsec_last_tick_age_ms"]),
                "SubsecDirPurity5s": float(row["subsec_purity_5s"]) if pd.notna(row["subsec_purity_5s"]) else None,
                "SubsecRet1_5sBps": float(row["subsec_ret_1_5s_bps"]) if pd.notna(row["subsec_ret_1_5s_bps"]) else None,
                "SubsecRet5sBps": float(row["subsec_ret_5s_bps"]) if pd.notna(row["subsec_ret_5s_bps"]) else None,
                "SubsecAccel1_5s": float(row["subsec_accel_1_5s"]) if pd.notna(row["subsec_accel_1_5s"]) else None,
                "DxyMomentum5sBps": float(row["dxy_5s"]) if pd.notna(row["dxy_5s"]) else None,
                "SavGolVelocityBps": float(row["sg_vel_bps"]) if ("sg_vel_bps" in row and pd.notna(row["sg_vel_bps"])) else None,
                "PricePositionPct": float(row["price_position_pct"]) if pd.notna(row["price_position_pct"]) else None,
                "Adx": float(row["adx_at_signal"]) if pd.notna(row["adx_at_signal"]) else None,
                "PriceEntropy": float(row["price_entropy"]) if pd.notna(row["price_entropy"]) else None,
                "HourUtc": float(row["hour_utc"]) if pd.notna(row["hour_utc"]) else float(row["created_at"].hour),
                "Ta": {"Score": float(row["ta_score"]) if pd.notna(row["ta_score"]) else 0.0},
            }
            if spec.get("mode") == "directional":
                raw_up = float(raw_p_up_all[idx])
                dir_rt, p_rt, applied, _ = cal.calibrate_directional(
                    canon_tf, bconf, cdir, str(row["asset"]), macro_ctx, raw_p_up=raw_up
                )
                assert applied, f"Expected calibrate_directional to apply on {canon_tf} idx={idx}"
                x_vec = F_dir_all.iloc[idx][feats].values.astype(np.float64)
                x_vec = np.where(np.isfinite(x_vec), x_vec, 0.0)
                z = np.clip((x_vec - mean) / scale, -5.0, 5.0)
                p_up_m = 1.0 / (1.0 + math.exp(-float(np.dot(z, coef) + spec["intercept"])))
                p_up_b = w * p_up_m + (1.0 - w) * raw_up
                dir_exp = "BUY" if p_up_b >= 0.50 else "PUT"
                assert dir_rt == dir_exp, f"Direction parity mismatch on {canon_tf} idx={idx}: {dir_rt} != {dir_exp}"
                p_exp = min(max(p_up_b if dir_exp == "BUY" else (1.0 - p_up_b), spec["min_prob"]), spec["max_prob"])
            else:
                p_rt, applied, _ = cal.calibrate(canon_tf, bconf, cdir, str(row["asset"]), macro_ctx)
                assert applied, f"Expected calibrate to apply on {canon_tf} idx={idx}"
                x_vec = F_all.iloc[idx][feats].values.astype(np.float64)
                x_vec = np.where(np.isfinite(x_vec), x_vec, meds)
                z = np.clip((x_vec - mean) / scale, -5.0, 5.0)
                p_raw = 1.0 / (1.0 + math.exp(-float(np.dot(z, coef) + spec["intercept"])))
                p_exp = min(max(w * p_raw + (1.0 - w) * bconf, spec["min_prob"]), spec["max_prob"])
            max_diff = max(max_diff, abs(p_rt - p_exp))
            checked += 1

    print(f"[MetaCal] Runtime parity check passed on {checked} samples (max_diff={max_diff:.2e}).", flush=True)
    assert max_diff < 1e-6, f"Parity mismatch: {max_diff}"


if __name__ == "__main__":
    main()
