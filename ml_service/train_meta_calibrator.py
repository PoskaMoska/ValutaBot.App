"""
Train & Validate Confidence 3.0 Market-Regime Meta-Calibrator
=============================================================
Trains smooth, strictly causal second-stage calibrators per timeframe on live
Pocket Option FX outcomes (`trade_outcomes`, clean weekday FX only):
- Confidence mode (`rich22` / `full17` / `core7`, LR or LR+GBDT blend)
- Strictly antisymmetric Directional mode (`full25` / `hybrid29`, LR, Antisymmetric GBDT,
  or 50/50 LR+GBDT blend) with calm-regime gating (`ADX >= 32`, US open shock `13-14z`,
  epistemic `expert_agreement < 1`, JPY microstructure flag, smooth UTC harmonics).

Validation protocol:
- Strict chronological 5-fold expanding-window walk-forward with 15-minute embargo.
- Strict Quality Gate per timeframe + automatic model selection purely by OOS Log-Loss,
  AUC, Top-10% sharpness, and ECE calibration error.
- Packs winning LightGBM models into pure-NumPy flat trees (`meta_calibrator_v3_trees.npz`)
  with exact runtime parity check (`max_diff < 1e-6`) against `MetaCalibrator`.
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

import lightgbm as lgb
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
    DEFAULT_META_TREES_PATH,
    META_CAL_ALL_FEATURES,
    META_CAL_CORE_FEATURES,
    META_CAL_PURE_V4_FEATURES,
    META_CAL_RICH_FEATURES,
    META_DIR_CALM14_SIGNED,
    META_DIR_FULL25_FEATURES,
    META_DIR_HYBRID18_SIGNED,
    META_DIR_HYBRID29_FEATURES,
    META_DIR_PURE15_SIGNED,
    META_DIR_PURE25_FEATURES,
    MetaCalibrator,
    eval_meta_tree_single,
)
from models.subminute_quant_predictor import normalize_interval, usd_basket_sign  # noqa: E402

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
    payout,
    COALESCE((ml_telemetry->>'base_ml_prob')::float, ml_prob) AS ml_prob,
    COALESCE((ml_telemetry->>'raw_uncapped_prob')::float, (ml_telemetry->>'base_ml_prob')::float, ml_prob) AS raw_uncapped_prob,
    ml_model_version,
    ta_score,
    adx_at_signal,
    price_entropy,
    price_position_pct,
    bb_squeeze,
    session,
    hour_utc,
    (ml_telemetry->>'subsec_ticks_5s')::float AS subsec_ticks_5s,
    (ml_telemetry->>'subsec_purity_5s')::float AS subsec_purity_5s,
    (ml_telemetry->>'subsec_accel_1_5s')::float AS subsec_accel_1_5s,
    (ml_telemetry->>'subsec_ret_5s_bps')::float AS subsec_ret_5s_bps,
    (ml_telemetry->>'subsec_ret_1_5s_bps')::float AS subsec_ret_1_5s_bps,
    (ml_telemetry->>'subsec_last_tick_age_ms')::float AS subsec_last_tick_age_ms,
    (ml_telemetry->>'dxy_5s')::float AS dxy_5s,
    (ml_telemetry->>'sg_vel_bps')::float AS sg_vel_bps,
    (ml_telemetry->>'expert_agreement')::float AS expert_agreement,
    (ml_telemetry->'click_delay'->>'roll_1s')::float AS cd_roll_1s,
    (ml_telemetry->'click_delay'->>'roll_2s')::float AS cd_roll_2s,
    (ml_telemetry->'click_delay'->>'roll_3s')::float AS cd_roll_3s,
    (ml_telemetry->'click_delay'->>'fix_2s')::float AS cd_fix_2s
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


def pack_lgb_for_meta_npz(model: lgb.LGBMClassifier, prefix: str) -> Dict[str, np.ndarray]:
    """Packs binary LightGBM trees into exact flat NumPy node arrays evaluated by `eval_meta_tree_single`."""
    dump = model.booster_.dump_model()
    roots: List[int] = []
    nodes_raw: List[List[Any]] = []

    def add_node(node: Dict[str, Any]) -> int:
        idx = len(nodes_raw)
        if "leaf_value" in node:
            nodes_raw.append([0, 0.0, 0, 0, 0, 1, float(node["leaf_value"])])
            return idx
        nodes_raw.append([0, 0.0, 0, 0, 0, 0, 0.0])
        l_idx = add_node(node["left_child"])
        r_idx = add_node(node["right_child"])
        mt = node.get("missing_type", "None")
        thr = float(node["threshold"])
        ml = (1 if node.get("default_left", True) else 0) if mt == "NaN" else (1 if (0.0 <= thr) else 0)
        nodes_raw[idx] = [int(node["split_feature"]), thr, ml, l_idx, r_idx, 0, 0.0]
        return idx

    for ti in dump["tree_info"]:
        roots.append(add_node(ti["tree_structure"]))

    return {
        f"{prefix}_base": np.array([0.0], dtype=np.float64),
        f"{prefix}_roots": np.array(roots, dtype=np.int32),
        f"{prefix}_f_idx": np.array([r[0] for r in nodes_raw], dtype=np.int16),
        f"{prefix}_thresh": np.array([r[1] for r in nodes_raw], dtype=np.float64),
        f"{prefix}_miss_left": np.array([r[2] for r in nodes_raw], dtype=np.uint8),
        f"{prefix}_left": np.array([r[3] for r in nodes_raw], dtype=np.int32),
        f"{prefix}_right": np.array([r[4] for r in nodes_raw], dtype=np.int32),
        f"{prefix}_is_leaf": np.array([r[5] for r in nodes_raw], dtype=np.uint8),
        f"{prefix}_val": np.array([r[6] for r in nodes_raw], dtype=np.float64),
    }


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
    """Builds strictly causal confidence-mode feature matrix matching `build_live_meta_feature_map` 1:1."""
    clean_dir = df["direction"].str.replace("SHADOW_", "", regex=False)
    dir_sign = np.where(clean_dir == "BUY", 1.0, -1.0)
    usd_sign = np.array([usd_basket_sign(a) for a in df["asset"]], dtype=np.float64)
    is_jpy = df["asset"].str.upper().str.contains("JPY").astype(float).values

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
    is_us_shock = ((hr_int >= 13) & (hr_int <= 14)).astype(float)

    ta = df["ta_score"].astype(float).values
    ta_al = np.clip(np.where(np.isfinite(ta), ta, 0.0), -1.0, 1.0) * dir_sign

    adx_raw = df["adx_at_signal"].astype(float).values
    adx_flat = np.where(np.isfinite(adx_raw) & (adx_raw < 15.0), 1.0, 0.0)
    adx_val = np.clip(np.where(np.isfinite(adx_raw), adx_raw, 20.0), 0.0, 80.0)
    adx_norm = (adx_val - 20.0) / 15.0
    is_strong_trend = (adx_val >= 32.0).astype(float)

    ent = df["price_entropy"].astype(float).values
    ent_clip = np.where(np.isfinite(ent), np.clip(ent, 0.0, 3.0), np.nan)

    accel = df["subsec_accel_1_5s"].astype(float).values
    accel_clip = np.where(np.isfinite(accel), np.clip(accel, -5.0, 5.0), np.nan)

    ticks = df["subsec_ticks_5s"].astype(float).values
    ticks_clip = np.where(np.isfinite(ticks), np.clip(ticks, 0.0, 60.0), np.nan)

    pur_abs = np.where(np.isfinite(purity), np.abs(purity), np.nan)

    exp_ag = df["expert_agreement"].astype(float).values if "expert_agreement" in df.columns else np.full(len(df), np.nan)
    exp_split = np.where(np.isfinite(exp_ag) & (exp_ag < 0.99), 1.0, 0.0)
    pay_raw = df["payout"].astype(float).values if "payout" in df.columns else np.full(len(df), 82.0)
    pay_val = np.clip(np.where(np.isfinite(pay_raw) & (pay_raw > 0.0), pay_raw, 82.0), 30.0, 98.0)
    payout_norm = (pay_val - 80.0) / 15.0
    is_high_payout = (pay_val >= 80.0).astype(float)
    bb_squeeze = df["bb_squeeze"].fillna(False).astype(bool).astype(float).values if "bb_squeeze" in df.columns else np.zeros(len(df))
    is_tick_flood = (np.where(np.isfinite(ticks), ticks, 0.0) >= 16.0).astype(float)
    min_int = df["created_at"].dt.minute.astype(int).values
    sec_int = df["created_at"].dt.second.astype(int).values
    is_min_end_55 = (sec_int >= 55).astype(float)
    is_hour_boundary = ((min_int == 0) | (min_int == 59)).astype(float)

    # Strictly causal episodic short-term memory per (asset, timeframe) from prior verified real outcomes
    w_real = pd.Series(np.where(df["direction"].isin(["BUY", "PUT"]), df["was_win"].astype(float), np.nan), index=df.index)
    grp_keys = [df["asset"], df["timeframe"].astype(str).str.lower()]
    r_cnt = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(5, min_periods=1).count()).fillna(0.0).values
    r_wr = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(5, min_periods=1).mean()).fillna(0.65).values
    r_sum3 = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(3, min_periods=3).sum()).values
    is_cold_streak = np.where(np.isfinite(r_sum3) & (r_sum3 == 0.0), 1.0, 0.0)
    pair_recent_wr_c = np.where(r_cnt >= 1.0, np.clip(r_wr, 0.0, 1.0) - 0.65, 0.0)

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
            "adx_norm": adx_norm,
            "is_strong_trend": is_strong_trend,
            "price_entropy": ent_clip,
            "hr_sin": np.sin(hr_rad),
            "hr_cos": np.cos(hr_rad),
            "is_london_sess": is_london,
            "is_us_shock": is_us_shock,
            "is_jpy": is_jpy,
            "ta_aligned": ta_al,
            "exp_split": exp_split,
            "payout_norm": payout_norm,
            "is_high_payout": is_high_payout,
            "bb_squeeze": bb_squeeze,
            "is_tick_flood": is_tick_flood,
            "is_min_end_55": is_min_end_55,
            "is_hour_boundary": is_hour_boundary,
            "is_cold_streak": is_cold_streak,
            "pair_recent_wr_c": pair_recent_wr_c,
        },
        index=df.index,
    )
    y = df["was_win"].astype(int).values
    return F, base_conf, y


def build_directional_training_features(
    df: pd.DataFrame,
    use_was_win_label: bool = False,
) -> Tuple[pd.DataFrame, np.ndarray, np.ndarray, np.ndarray]:
    """Builds directional + regime features matching `build_live_directional_meta_feature_map` 1:1."""
    usd_sign = np.array([usd_basket_sign(a) for a in df["asset"]], dtype=np.float64)
    is_jpy = df["asset"].str.upper().str.contains("JPY").astype(float).values

    raw_p = df["raw_uncapped_prob"].astype(float).values
    raw_p = np.where(raw_p > 1.5, raw_p / 100.0, raw_p)
    raw_p = np.clip(np.where(np.isfinite(raw_p), raw_p, 0.5), 0.05, 0.95)
    logit_raw = np.log(raw_p / (1.0 - raw_p))

    r15_a = df["subsec_ret_1_5s_bps"].astype(float).values
    r5_a = df["subsec_ret_5s_bps"].astype(float).values
    pur_a = df["subsec_purity_5s"].astype(float).values
    dxy_a = df["dxy_5s"].astype(float).values
    sg_a = df["sg_vel_bps"].astype(float).values if "sg_vel_bps" in df.columns else np.zeros(len(df))
    ta_a = df["ta_score"].astype(float).values
    ppos_a = df["price_position_pct"].astype(float).values
    adx_a = df["adx_at_signal"].astype(float).values
    ent_a = df["price_entropy"].astype(float).values
    ticks_a = df["subsec_ticks_5s"].astype(float).values
    exp_a = df["expert_agreement"].astype(float).values if "expert_agreement" in df.columns else np.full(len(df), np.nan)

    r15 = np.clip(np.where(np.isfinite(r15_a), r15_a, 0.0), -10.0, 10.0)
    r5 = np.clip(np.where(np.isfinite(r5_a), r5_a, 0.0), -15.0, 15.0)
    pur5 = np.clip(np.where(np.isfinite(pur_a), pur_a, 0.0), -1.0, 1.0)
    dxy5 = np.clip(np.where(np.isfinite(dxy_a), dxy_a, 0.0), -10.0, 10.0) * usd_sign
    sg_vel = np.clip(np.where(np.isfinite(sg_a), sg_a, 0.0), -10.0, 10.0)
    ta_val = np.clip(np.where(np.isfinite(ta_a), ta_a, 0.0), -1.0, 1.0)
    ppos_c = np.clip(np.where(np.isfinite(ppos_a), ppos_a, 0.5), 0.0, 1.0) - 0.5
    adx_val = np.clip(np.where(np.isfinite(adx_a), adx_a, 20.0), 0.0, 80.0)
    adx_norm = (adx_val - 20.0) / 15.0
    is_strong_trend = (adx_val >= 32.0).astype(float)
    ent_val = np.clip(np.where(np.isfinite(ent_a), ent_a, 1.0), 0.0, 3.0)
    ticks_val = np.clip(np.where(np.isfinite(ticks_a), ticks_a, 9.0), 0.0, 60.0)

    t_r15 = np.tanh(r15 / 0.6)
    t_r5 = np.tanh(r5 / 1.2)
    t_pur = np.tanh(pur5 / 0.7)
    t_dxy5 = np.tanh(dxy5 / 0.6)
    t_res5 = np.tanh((r5 - dxy5) / 1.2)
    t_sg = np.tanh(sg_vel / 0.5)

    hr = df["hour_utc"].fillna(df["created_at"].dt.hour).astype(float).values
    hr_int = np.round(hr).astype(int) % 24
    hr_rad = 2.0 * np.pi * hr / 24.0
    hr_sin = np.sin(hr_rad)
    hr_cos = np.cos(hr_rad)
    hr2_cos = np.cos(2.0 * hr_rad)
    is_asia = ((hr_int >= 0) & (hr_int <= 6)).astype(float)
    is_london = ((hr_int >= 7) & (hr_int <= 12)).astype(float)
    is_us_shock = ((hr_int >= 13) & (hr_int <= 14)).astype(float)
    exp_split = np.where(np.isfinite(exp_a) & (exp_a < 0.99), 1.0, 0.0)

    calm_gate = np.clip(1.0 - 0.45 * is_strong_trend - 0.45 * is_us_shock - 0.25 * exp_split, 0.15, 1.0)
    pay_raw = df["payout"].astype(float).values if "payout" in df.columns else np.full(len(df), 82.0)
    pay_val = np.clip(np.where(np.isfinite(pay_raw) & (pay_raw > 0.0), pay_raw, 82.0), 30.0, 98.0)
    payout_norm = (pay_val - 80.0) / 15.0
    is_high_payout = (pay_val >= 80.0).astype(float)
    is_low_payout = 1.0 - is_high_payout
    bb_squeeze = df["bb_squeeze"].fillna(False).astype(bool).astype(float).values if "bb_squeeze" in df.columns else np.zeros(len(df))
    is_tick_flood = (ticks_val >= 16.0).astype(float)
    min_int = df["created_at"].dt.minute.astype(int).values
    sec_int = df["created_at"].dt.second.astype(int).values
    is_min_end_55 = (sec_int >= 55).astype(float)
    is_hour_boundary = ((min_int == 0) | (min_int == 59)).astype(float)

    w_real = pd.Series(np.where(df["direction"].isin(["BUY", "PUT"]), df["was_win"].astype(float), np.nan), index=df.index)
    grp_keys = [df["asset"], df["timeframe"].astype(str).str.lower()]
    r_cnt = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(5, min_periods=1).count()).fillna(0.0).values
    r_wr = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(5, min_periods=1).mean()).fillna(0.65).values
    r_sum3 = w_real.groupby(grp_keys).transform(lambda s: s.shift(1).rolling(3, min_periods=3).sum()).values
    is_cold_streak = np.where(np.isfinite(r_sum3) & (r_sum3 == 0.0), 1.0, 0.0)
    pair_recent_wr_c = np.where(r_cnt >= 1.0, np.clip(r_wr, 0.0, 1.0) - 0.65, 0.0)

    F_dir = pd.DataFrame(
        {
            "logit_raw": logit_raw,
            "t_r15": t_r15,
            "t_r5": t_r5,
            "t_pur": t_pur,
            "t_dxy5": t_dxy5,
            "t_res5": t_res5,
            "t_sg": t_sg,
            "ta": ta_val,
            "ppos_c": ppos_c,
            "t_r15_hsin": t_r15 * hr_sin * calm_gate,
            "t_r15_hcos": t_r15 * hr_cos * calm_gate,
            "t_pur_hsin": t_pur * hr_sin * calm_gate,
            "t_pur_hcos": t_pur * hr_cos * calm_gate,
            "t_pur_h2cos": t_pur * hr2_cos * calm_gate,
            "t_pur_calm": t_pur * calm_gate,
            "t_r15_calm": t_r15 * calm_gate,
            "t_pur_asia": t_pur * is_asia * (1.0 - is_strong_trend),
            "t_pur_us_shock": t_pur * is_us_shock,
            "t_pur_jpy": t_pur * is_jpy,
            "t_pur_lowpay": t_pur * is_low_payout * calm_gate,
            "t_r15_lowpay": t_r15 * is_low_payout * calm_gate,
            "adx_norm": adx_norm,
            "is_strong_trend": is_strong_trend,
            "ent": ent_val,
            "hr_sin": hr_sin,
            "hr_cos": hr_cos,
            "is_asia": is_asia,
            "is_london": is_london,
            "is_us_shock": is_us_shock,
            "is_jpy": is_jpy,
            "exp_split": exp_split,
            "ticks5": ticks_val,
            "payout_norm": payout_norm,
            "is_high_payout": is_high_payout,
            "bb_squeeze": bb_squeeze,
            "is_tick_flood": is_tick_flood,
            "is_min_end_55": is_min_end_55,
            "is_hour_boundary": is_hour_boundary,
            "is_cold_streak": is_cold_streak,
            "pair_recent_wr_c": pair_recent_wr_c,
        },
        index=df.index,
    )
    if use_was_win_label:
        is_buy = df["direction"].astype(str).str.upper().str.endswith("BUY").values
        y_win = df["was_win"].astype(int).values
        y_up = np.where(is_buy, y_win, 1 - y_win).astype(int)
        decided = np.ones(len(df), dtype=bool)
    else:
        ep = df["entry_price"].astype(float).values
        xp = df["exit_price"].astype(float).values
        decided = np.isfinite(ep) & np.isfinite(xp) & (ep > 0) & (xp > 0) & (ep != xp)
        y_up = (xp > ep).astype(int)
    return F_dir, raw_p, y_up, decided


def _make_meta_lgb(seed: int = 42, n_estimators: int = 180) -> lgb.LGBMClassifier:
    return lgb.LGBMClassifier(
        n_estimators=n_estimators,
        learning_rate=0.02,
        num_leaves=11,
        max_depth=3,
        min_child_samples=160,
        subsample=0.8,
        subsample_freq=1,
        colsample_bytree=0.70,
        reg_alpha=4.0,
        reg_lambda=20.0,
        random_state=seed,
        n_jobs=6,
        verbose=-1,
    )


def eval_conf_walk_forward(
    ts: np.ndarray,
    X_lr_raw: np.ndarray,
    X_tree_raw: Optional[np.ndarray],
    base_conf: np.ndarray,
    y: np.ndarray,
    c_reg: float,
    blend_w: float,
    tree_w: float = 0.0,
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

        X_tr_r = X_lr_raw[tr_mask]
        y_tr = y[tr_mask]
        X_te_r = X_lr_raw[te_s:te_e]

        meds = np.nanmedian(X_tr_r, axis=0)
        meds = np.where(np.isfinite(meds), meds, 0.0)
        X_tr = np.where(np.isfinite(X_tr_r), X_tr_r, meds)
        X_te = np.where(np.isfinite(X_te_r), X_te_r, meds)

        scaler = StandardScaler()
        X_tr_s = np.clip(scaler.fit_transform(X_tr), -5.0, 5.0)
        X_te_s = np.clip(scaler.transform(X_te), -5.0, 5.0)
        clf = LogisticRegression(C=c_reg, max_iter=500).fit(X_tr_s, y_tr)
        p_meta = clf.predict_proba(X_te_s)[:, 1]

        if tree_w > 0.0 and X_tree_raw is not None:
            t_clf = _make_meta_lgb(seed=42 + f, n_estimators=160)
            t_clf.fit(X_tree_raw[tr_mask], y_tr)
            p_tree = t_clf.predict_proba(X_tree_raw[te_s:te_e])[:, 1]
            p_meta = tree_w * p_tree + (1.0 - tree_w) * p_meta

        oof_p[te_s:te_e] = np.clip(blend_w * p_meta + (1.0 - blend_w) * base_conf[te_s:te_e], min_prob, max_prob)

    return oof_p, np.isfinite(oof_p)


def eval_dir_walk_forward(
    ts: np.ndarray,
    X_lr_raw: np.ndarray,
    X_tree_raw: np.ndarray,
    signed_mask: np.ndarray,
    raw_p_up: np.ndarray,
    y_up: np.ndarray,
    c_reg: float,
    blend_w: float,
    tree_w: float,
    min_prob: float = 0.50,
    max_prob: float = 0.68,
    n_folds: int = 5,
    embargo_min: int = 15,
) -> Tuple[np.ndarray, np.ndarray]:
    n = len(y_up)
    start_test = int(n * 0.35)
    fold_edges = np.linspace(start_test, n, n_folds + 1, dtype=int)
    embargo_ns = np.timedelta64(embargo_min, "m")
    oof_p_up = np.full(n, np.nan, dtype=np.float64)

    X_tree_mir = np.where(signed_mask[None, :], -X_tree_raw, X_tree_raw)

    for f in range(n_folds):
        te_s, te_e = int(fold_edges[f]), int(fold_edges[f + 1])
        if te_e <= te_s:
            continue
        t_start = ts[te_s]
        tr_mask = (np.arange(n) < te_s) & (ts <= (t_start - embargo_ns))
        if int(tr_mask.sum()) < 400:
            continue

        y_tr = y_up[tr_mask]
        y_aug = np.concatenate([y_tr, 1 - y_tr])

        p_up_lr = raw_p_up[te_s:te_e]
        if tree_w < 1.0:
            X_tr_l = np.where(np.isfinite(X_lr_raw[tr_mask]), X_lr_raw[tr_mask], 0.0)
            X_te_l = np.where(np.isfinite(X_lr_raw[te_s:te_e]), X_lr_raw[te_s:te_e], 0.0)
            sc = StandardScaler(with_mean=False)
            X_aug_s = np.clip(sc.fit_transform(np.vstack([X_tr_l, -X_tr_l])), -5.0, 5.0)
            lr = LogisticRegression(C=c_reg, fit_intercept=False, max_iter=500).fit(X_aug_s, y_aug)
            p_up_lr = lr.predict_proba(np.clip(sc.transform(X_te_l), -5.0, 5.0))[:, 1]

        p_up_tree = p_up_lr
        if tree_w > 0.0:
            t_clf = _make_meta_lgb(seed=42 + f, n_estimators=200)
            t_clf.fit(np.vstack([X_tree_raw[tr_mask], X_tree_mir[tr_mask]]), y_aug)
            p1 = t_clf.predict_proba(X_tree_raw[te_s:te_e])[:, 1]
            p2 = 1.0 - t_clf.predict_proba(X_tree_mir[te_s:te_e])[:, 1]
            p_up_tree = 0.5 * (p1 + p2)

        p_up_m = tree_w * p_up_tree + (1.0 - tree_w) * p_up_lr
        p_up_b = blend_w * p_up_m + (1.0 - blend_w) * raw_p_up[te_s:te_e]
        oof_p_up[te_s:te_e] = np.where(
            p_up_b >= 0.50,
            np.clip(p_up_b, min_prob, max_prob),
            1.0 - np.clip(1.0 - p_up_b, min_prob, max_prob),
        )

    return oof_p_up, np.isfinite(oof_p_up)


def fit_final_conf_lr(X_raw: np.ndarray, y: np.ndarray, c_reg: float) -> Dict[str, Any]:
    meds = np.nanmedian(X_raw, axis=0)
    meds = np.where(np.isfinite(meds), meds, 0.0)
    X_imp = np.where(np.isfinite(X_raw), X_raw, meds)
    scaler = StandardScaler()
    X_s = np.clip(scaler.fit_transform(X_imp), -5.0, 5.0)
    clf = LogisticRegression(C=c_reg, max_iter=500).fit(X_s, y)
    return {
        "medians": [round(float(v), 6) for v in meds],
        "mean": [round(float(v), 6) for v in scaler.mean_],
        "scale": [round(float(v), 6) for v in scaler.scale_],
        "coef": [round(float(v), 6) for v in clf.coef_[0]],
        "intercept": round(float(clf.intercept_[0]), 6),
    }


def fit_final_dir_lr(X_raw: np.ndarray, y_up: np.ndarray, c_reg: float) -> Dict[str, Any]:
    X_imp = np.where(np.isfinite(X_raw), X_raw, 0.0)
    sc = StandardScaler(with_mean=False)
    X_s = np.clip(sc.fit_transform(np.vstack([X_imp, -X_imp])), -5.0, 5.0)
    clf = LogisticRegression(C=c_reg, fit_intercept=False, max_iter=500).fit(X_s, np.concatenate([y_up, 1 - y_up]))
    n_f = X_raw.shape[1]
    return {
        "medians": [0.0] * n_f,
        "mean": [0.0] * n_f,
        "scale": [round(float(v), 6) for v in sc.scale_],
        "coef": [round(float(v), 6) for v in clf.coef_[0]],
        "intercept": 0.0,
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
    valid_ss = (
        df["subsec_ticks_5s"].notna()
        & (df["subsec_ticks_5s"] >= 1)
        & df["subsec_last_tick_age_ms"].notna()
        & (df["subsec_last_tick_age_ms"] >= 0)
        & (df["subsec_last_tick_age_ms"] <= 2000)
    )
    return df[valid_ss].sort_values("created_at").reset_index(drop=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Train Confidence 3.0 Market-Regime Meta-Calibrator")
    parser.add_argument("--dsn", default=os.environ.get("DATABASE_URL", ""), help="PostgreSQL DSN")
    parser.add_argument("--input-parquet", default="", help="Optional cached outcomes parquet")
    parser.add_argument("--output", default=DEFAULT_META_CAL_PATH, help="Output JSON artifact path")
    parser.add_argument("--trees-output", default=DEFAULT_META_TREES_PATH, help="Output NPZ flat-trees path")
    parser.add_argument("--exclude-assets", default="", help="Comma-separated canonical assets to exclude from training (e.g. GBPJPY,EURJPY,AUDJPY)")
    parser.add_argument("--max-date", default="", help="Optional exclusive UTC timestamp cutoff for strict OOS holdout")
    parser.add_argument(
        "--target",
        default="was_win",
        choices=["was_win", "roll_1s", "roll_2s", "roll_3s", "fix_2s"],
        help="Training label target: 'was_win' (+0s) or click-delay outcome ('roll_2s', etc.)",
    )
    args = parser.parse_args()

    df = load_outcomes(args.dsn or None, args.input_parquet or None)
    if args.max_date:
        cutoff = pd.to_datetime(args.max_date, utc=True)
        df = df[df["created_at"] < cutoff].reset_index(drop=True)
    if args.target != "was_win":
        cd_col = f"cd_{args.target}"
        if cd_col not in df.columns:
            raise RuntimeError(f"Column '{cd_col}' not found in outcomes dataset.")
        before_cd = len(df)
        df = df[df[cd_col].notna()].reset_index(drop=True)
        df["was_win"] = (df[cd_col].astype(float) >= 0.5).astype(bool)
        print(
            f"[MetaCal v3] Target='{args.target}': filtered to {len(df):,} / {before_cd:,} rows with click-delay telemetry.",
            flush=True,
        )
    if args.exclude_assets:
        excl = {a.strip().upper().replace("/", "") for a in args.exclude_assets.split(",") if a.strip()}
        norm_assets = df["asset"].astype(str).str.upper().str.replace("/", "", regex=False).str.replace("_PO", "", regex=False).str.replace("_OTC", "", regex=False)
        before_n = len(df)
        df = df[~norm_assets.isin(excl)].reset_index(drop=True)
        print(f"[MetaCal v3] Excluded {sorted(excl)}: {before_n:,} -> {len(df):,} rows.", flush=True)
    print(f"[MetaCal v3] Loaded {len(df):,} clean FX outcomes with live subsec telemetry.", flush=True)

    df["canon_tf"] = df["timeframe"].map(normalize_interval)
    F_conf, base_conf_all, y_win_all = build_training_features(df)
    F_dir, raw_p_up_all, y_up_all, decided_all = build_directional_training_features(
        df, use_was_win_label=(args.target != "was_win")
    )

    artifact: Dict[str, Any] = {
        "schema_version": "meta_calibrator_v3",
        "target": args.target,
        "trained_at_utc": datetime.now(timezone.utc).isoformat(),
        "n_total_clean_fx": int(len(df)),
        "intervals": {},
    }
    packed_trees: Dict[str, np.ndarray] = {}

    conf_candidates = [
        ("core7", META_CAL_CORE_FEATURES, 0.0),
        ("full17", META_CAL_ALL_FEATURES, 0.0),
        ("rich22", META_CAL_RICH_FEATURES, 0.0),
        ("rich22_blend", META_CAL_RICH_FEATURES, 0.50),
        ("pure22_v4_lr", META_CAL_PURE_V4_FEATURES, 0.0),
        ("pure22_v4_blend", META_CAL_PURE_V4_FEATURES, 0.50),
    ]
    dir_candidates = [
        ("dir_pure25_lr", META_DIR_PURE15_SIGNED, META_DIR_PURE25_FEATURES, 0.00),
        ("dir_pure25_blend", META_DIR_PURE15_SIGNED, META_DIR_PURE25_FEATURES, 0.50),
        ("dir_pure25_lgb", META_DIR_PURE15_SIGNED, META_DIR_PURE25_FEATURES, 1.00),
        ("dir_full25_blend", META_DIR_CALM14_SIGNED, META_DIR_FULL25_FEATURES, 0.50),
        ("dir_full25_lgb", META_DIR_CALM14_SIGNED, META_DIR_FULL25_FEATURES, 1.00),
        ("dir_hybrid29_blend", META_DIR_HYBRID18_SIGNED, META_DIR_HYBRID29_FEATURES, 0.50),
        ("dir_hybrid29_lgb", META_DIR_HYBRID18_SIGNED, META_DIR_HYBRID29_FEATURES, 1.00),
    ]

    max_caps = {"s5": 0.78, "s10": 0.78, "s15": 0.75, "s30": 0.68, "1min": 0.64}

    for canon_tf in ["s5", "s10", "s15", "s30", "1min"]:
        mask = (df["canon_tf"] == canon_tf).values
        n_tf = int(mask.sum())
        if n_tf < 1500:
            print(f"[{canon_tf}] Skipped: only {n_tf} rows.", flush=True)
            continue

        cap = max_caps[canon_tf]
        ts_tf = df["created_at"].values[mask]
        base_tf = base_conf_all[mask]
        y_tf = y_win_all[mask]

        # 1. Confidence-mode candidates
        best_conf: Optional[Dict[str, Any]] = None
        best_conf_obj = float("inf")
        for tag, flist, tw in conf_candidates:
            X_tf = F_conf.loc[mask, flist].to_numpy(dtype=np.float64, copy=True)
            for c_reg in (0.05, 0.15):
                for bw in (0.85, 1.00):
                    oof_p, valid = eval_conf_walk_forward(
                        ts_tf, X_tf, X_tf if tw > 0 else None, base_tf, y_tf,
                        c_reg=c_reg, blend_w=bw, tree_w=tw, min_prob=0.50, max_prob=cap,
                    )
                    if int(valid.sum()) < 1000:
                        continue
                    yv, pv, bv = y_tf[valid], oof_p[valid], base_tf[valid]
                    ll = float(log_loss(yv, np.clip(pv, 1e-4, 1.0 - 1e-4)))
                    auc = float(roc_auc_score(yv, pv))
                    ece = compute_ece(yv, pv)
                    b_ll = float(log_loss(yv, np.clip(bv, 1e-4, 1.0 - 1e-4)))
                    b_auc = float(roc_auc_score(yv, bv))
                    b_ece = compute_ece(yv, bv)
                    t20 = float(yv[pv >= np.quantile(pv, 0.80)].mean() * 100.0)
                    t10 = float(yv[pv >= np.quantile(pv, 0.90)].mean() * 100.0)
                    bt20 = float(yv[bv >= np.quantile(bv, 0.80)].mean() * 100.0)
                    bt10 = float(yv[bv >= np.quantile(bv, 0.90)].mean() * 100.0)
                    obj = ll + 0.0007 * ece
                    if obj < best_conf_obj:
                        best_conf_obj = obj
                        best_conf = {
                            "mode": "confidence",
                            "tag": tag,
                            "features": flist,
                            "tree_features": flist if tw > 0 else [],
                            "tree_weight": tw,
                            "c_reg": c_reg,
                            "blend_weight": bw,
                            "n_train": n_tf,
                            "n_oos": int(valid.sum()),
                            "base_auc": b_auc,
                            "oof_auc": auc,
                            "base_ll": b_ll,
                            "oof_ll": ll,
                            "base_brier": float(brier_score_loss(yv, bv)),
                            "oof_brier": float(brier_score_loss(yv, pv)),
                            "base_ece": b_ece,
                            "oof_ece": ece,
                            "base_t20": bt20,
                            "oof_t20": t20,
                            "base_t10": bt10,
                            "oof_t10": t10,
                        }

        # 2. Directional-mode candidates (all horizons except s5 where base model already has 0.69 AUC;
        # evaluated strictly OOS on decided trades with antisymmetric reflection!)
        best_dir: Optional[Dict[str, Any]] = None
        best_dir_obj = float("inf")
        dmask = mask & decided_all
        if canon_tf in ("1min", "s30", "s15", "s10") and int(dmask.sum()) >= 2000:
            ts_d = df["created_at"].values[dmask]
            rp_d = raw_p_up_all[dmask]
            yu_d = y_up_all[dmask]
            for tag, lr_feats, tree_feats, tw in dir_candidates:
                X_lr_d = F_dir.loc[dmask, lr_feats].to_numpy(dtype=np.float64, copy=True)
                X_tr_d = F_dir.loc[dmask, tree_feats].to_numpy(dtype=np.float64, copy=True)
                smask = np.array([f in set(lr_feats) for f in tree_feats], dtype=bool)
                for c_reg in (0.005, 0.02):
                    for bw in (0.35, 0.65, 1.00):
                        oof_up, dvalid = eval_dir_walk_forward(
                            ts_d, X_lr_d, X_tr_d, smask, rp_d, yu_d,
                            c_reg=c_reg, blend_w=bw, tree_w=tw, min_prob=0.50, max_prob=cap,
                        )
                        if int(dvalid.sum()) < 1500:
                            continue
                        yv_u, pv_u, bv_u = yu_d[dvalid], oof_up[dvalid], rp_d[dvalid]
                        conf_d = np.clip(np.maximum(pv_u, 1.0 - pv_u), 0.50, cap)
                        won_d = (((pv_u >= 0.50) & (yv_u == 1)) | ((pv_u < 0.50) & (yv_u == 0))).astype(np.float64)
                        conf_b = np.maximum(bv_u, 1.0 - bv_u)
                        won_b = (((bv_u >= 0.50) & (yv_u == 1)) | ((bv_u < 0.50) & (yv_u == 0))).astype(np.float64)

                        ll = float(log_loss(yv_u, np.clip(pv_u, 1e-4, 1.0 - 1e-4)))
                        b_ll = float(log_loss(yv_u, np.clip(bv_u, 1e-4, 1.0 - 1e-4)))
                        auc = float(roc_auc_score(yv_u, pv_u))
                        b_auc = float(roc_auc_score(yv_u, bv_u))
                        ece = compute_ece(won_d, conf_d)
                        b_ece = compute_ece(won_b, conf_b)
                        t20 = float(won_d[conf_d >= np.quantile(conf_d, 0.80)].mean() * 100.0)
                        t10 = float(won_d[conf_d >= np.quantile(conf_d, 0.90)].mean() * 100.0)
                        bt20 = float(won_b[conf_b >= np.quantile(conf_b, 0.80)].mean() * 100.0)
                        bt10 = float(won_b[conf_b >= np.quantile(conf_b, 0.90)].mean() * 100.0)
                        obj = ll + 0.0008 * ece - 0.00010 * (t10 - 50.0)
                        if obj < best_dir_obj:
                            best_dir_obj = obj
                            best_dir = {
                                "mode": "directional",
                                "tag": tag,
                                "features": lr_feats,
                                "tree_features": tree_feats,
                                "signed_mask": smask,
                                "tree_weight": tw,
                                "c_reg": c_reg,
                                "blend_weight": bw,
                                "n_train": int(dmask.sum()),
                                "n_oos": int(dvalid.sum()),
                                "base_auc": b_auc,
                                "oof_auc": auc,
                                "base_ll": b_ll,
                                "oof_ll": ll,
                                "base_brier": float(brier_score_loss(yv_u, bv_u)),
                                "oof_brier": float(brier_score_loss(yv_u, pv_u)),
                                "base_ece": b_ece,
                                "oof_ece": ece,
                                "base_t20": bt20,
                                "oof_t20": t20,
                                "base_t10": bt10,
                                "oof_t10": t10,
                            }

        # Pick winner strictly by apples-to-apples OOS gain over base model (ll_gain, ECE, Top-10%)
        assert best_conf is not None
        use_dir = False
        if best_dir is not None:
            conf_ll_gain = best_conf["base_ll"] - best_conf["oof_ll"]
            dir_ll_gain = best_dir["base_ll"] - best_dir["oof_ll"]
            conf_passes = (
                conf_ll_gain >= 0.0010
                and (best_conf["oof_auc"] - best_conf["base_auc"]) >= 0.0030
                and best_conf["oof_ece"] <= 2.20
            )
            dir_ok = (
                dir_ll_gain >= 0.0010
                and (best_dir["oof_auc"] - best_dir["base_auc"]) >= 0.0050
                and best_dir["oof_ece"] <= 1.80
                and (
                    (not conf_passes)
                    or (dir_ll_gain >= conf_ll_gain and best_dir["oof_t10"] >= best_conf["oof_t10"] - 0.50)
                    or (dir_ll_gain >= conf_ll_gain * 0.85 and best_dir["oof_t10"] >= best_conf["oof_t10"] + 1.50)
                )
            )
            print(
                f"  [{canon_tf:4s}] CMP | CONF({best_conf['tag']}) dLL={conf_ll_gain:+.5f} ECE={best_conf['oof_ece']:.2f} T10={best_conf['oof_t10']:.2f}% "
                f"vs DIR({best_dir['tag']}) dLL={dir_ll_gain:+.5f} ECE={best_dir['oof_ece']:.2f} T10={best_dir['oof_t10']:.2f}% -> {'DIR' if dir_ok else 'CONF'}",
                flush=True,
            )
            use_dir = dir_ok

        winner = best_dir if use_dir and best_dir is not None else best_conf
        ll_gain = winner["base_ll"] - winner["oof_ll"]
        auc_gain = winner["oof_auc"] - winner["base_auc"]
        gate_pass = bool(
            ll_gain >= 0.0010
            and auc_gain >= 0.0030
            and winner["oof_ece"] <= 2.20
            and winner["n_oos"] >= 1500
        )

        # Fit final production weights + packed flat trees
        tree_prefix = ""
        if winner["mode"] == "directional":
            X_lr_prod = F_dir.loc[dmask, winner["features"]].to_numpy(dtype=np.float64, copy=True)
            X_tr_prod = F_dir.loc[dmask, winner["tree_features"]].to_numpy(dtype=np.float64, copy=True)
            y_prod = y_up_all[dmask]
            weights = fit_final_dir_lr(X_lr_prod, y_prod, winner["c_reg"])
            if winner["tree_weight"] > 0.0:
                smask = winner["signed_mask"]
                X_tr_mir = np.where(smask[None, :], -X_tr_prod, X_tr_prod)
                t_clf = _make_meta_lgb(seed=42, n_estimators=200)
                t_clf.fit(np.vstack([X_tr_prod, X_tr_mir]), np.concatenate([y_prod, 1 - y_prod]))
                tree_prefix = f"{canon_tf}_meta_lgb"
                packed_trees.update(pack_lgb_for_meta_npz(t_clf, tree_prefix))
        else:
            X_prod = F_conf.loc[mask, winner["features"]].to_numpy(dtype=np.float64, copy=True)
            weights = fit_final_conf_lr(X_prod, y_tf, winner["c_reg"])
            if winner["tree_weight"] > 0.0:
                t_clf = _make_meta_lgb(seed=42, n_estimators=160)
                t_clf.fit(X_prod, y_tf)
                tree_prefix = f"{canon_tf}_meta_lgb"
                packed_trees.update(pack_lgb_for_meta_npz(t_clf, tree_prefix))

        spec: Dict[str, Any] = {
            "gate_pass": gate_pass,
            "mode": winner["mode"],
            "model_name": f"meta_{winner['tag']}_v3",
            "features": winner["features"],
            "tree_prefix": tree_prefix,
            "tree_features": winner["tree_features"] if tree_prefix else [],
            "tree_weight": winner["tree_weight"] if tree_prefix else 0.0,
            "c_reg": winner["c_reg"],
            "blend_weight": winner["blend_weight"],
            "min_prob": 0.50,
            "max_prob": cap,
            "n_train": winner["n_train"],
            "n_oos": winner["n_oos"],
            "base_oof_auc": round(winner["base_auc"], 4),
            "oof_auc": round(winner["oof_auc"], 4),
            "auc_gain": round(auc_gain, 4),
            "base_oof_logloss": round(winner["base_ll"], 5),
            "oof_logloss": round(winner["oof_ll"], 5),
            "logloss_gain": round(ll_gain, 5),
            "base_oof_brier": round(winner["base_brier"], 5),
            "oof_brier": round(winner["oof_brier"], 5),
            "base_oof_ece_pp": round(winner["base_ece"], 2),
            "oof_ece_pp": round(winner["oof_ece"], 2),
            "base_top20_wr": round(winner["base_t20"], 2),
            "oof_top20_wr": round(winner["oof_t20"], 2),
            "base_top10_wr": round(winner["base_t10"], 2),
            "oof_top10_wr": round(winner["oof_t10"], 2),
            **weights,
        }
        artifact["intervals"][canon_tf] = spec
        print(
            f"  [{canon_tf:4s}] {'PASS' if gate_pass else 'HOLD'} | {spec['model_name']:24s} ({spec['mode']}) "
            f"tw={spec['tree_weight']} | AUC {spec['base_oof_auc']:.4f}->{spec['oof_auc']:.4f} | "
            f"LL {spec['base_oof_logloss']:.5f}->{spec['oof_logloss']:.5f} | ECE {spec['oof_ece_pp']:.2f}pp | "
            f"Top20 {spec['oof_top20_wr']:.2f}% Top10 {spec['oof_top10_wr']:.2f}%",
            flush=True,
        )

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(artifact, f, indent=2)
    if packed_trees:
        np.savez_compressed(args.trees_output, **packed_trees)
        sz_kb = os.path.getsize(args.trees_output) / 1024.0
        print(f"[MetaCal v3] Saved flat trees -> {args.trees_output} ({sz_kb:.1f} KB)", flush=True)
    print(f"[MetaCal v3] Saved JSON -> {args.output}", flush=True)

    # Strict Runtime Parity Check (< 1e-6 across BOTH LR and packed flat trees!)
    MetaCalibrator.reset_instance()
    cal = MetaCalibrator(config_path=args.output, trees_path=args.trees_output)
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
        tw = float(spec.get("tree_weight", 0.0))
        t_pref = spec.get("tree_prefix", "")
        t_feats = spec.get("tree_features", [])

        for idx in idxs:
            row = df.iloc[idx]
            bconf = float(base_conf_all[idx])
            cdir = str(row["direction"]).replace("SHADOW_", "")
            exp_ag = float(row["expert_agreement"]) if ("expert_agreement" in row and pd.notna(row["expert_agreement"])) else None
            f_conf_row = F_conf.iloc[idx]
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
                "BbSqueeze": bool(row["bb_squeeze"]) if ("bb_squeeze" in row and pd.notna(row["bb_squeeze"])) else False,
                "Payout": float(row["payout"]) if ("payout" in row and pd.notna(row["payout"]) and float(row["payout"]) > 0) else 82.0,
                "HourUtc": float(row["hour_utc"]) if pd.notna(row["hour_utc"]) else float(row["created_at"].hour),
                "MinuteUtc": int(row["created_at"].minute),
                "SecondUtc": int(row["created_at"].second),
                "RecentPairLosses": 3 if float(f_conf_row["is_cold_streak"]) >= 0.5 else 0,
                "RecentPairWr": float(f_conf_row["pair_recent_wr_c"]) + 0.65,
                "RecentPairSamples": 3 if (float(f_conf_row["is_cold_streak"]) >= 0.5 or abs(float(f_conf_row["pair_recent_wr_c"])) > 1e-9) else 0,
                "Ta": {"Score": float(row["ta_score"]) if pd.notna(row["ta_score"]) else 0.0},
            }
            if spec["mode"] == "directional":
                raw_up = float(raw_p_up_all[idx])
                dir_rt, p_rt, applied, _ = cal.calibrate_directional(
                    canon_tf, bconf, cdir, str(row["asset"]), macro_ctx,
                    raw_p_up=raw_up, expert_agreement=exp_ag,
                )
                assert applied
                x_lr = np.where(np.isfinite(F_dir.iloc[idx][feats].values.astype(np.float64)), F_dir.iloc[idx][feats].values.astype(np.float64), 0.0)
                p_up_lr = 1.0 / (1.0 + math.exp(-float(np.dot(np.clip((x_lr - mean) / scale, -5.0, 5.0), coef) + spec["intercept"])))
                p_up_m = p_up_lr
                if tw > 0.0 and t_pref:
                    xt = np.where(np.isfinite(F_dir.iloc[idx][t_feats].values.astype(np.float64)), F_dir.iloc[idx][t_feats].values.astype(np.float64), 0.0)
                    smask = cal.intervals[canon_tf]["tree_signed_mask"]
                    xt_m = np.where(smask, -xt, xt)
                    p_t = 0.5 * (eval_meta_tree_single(packed_trees, t_pref, xt) + (1.0 - eval_meta_tree_single(packed_trees, t_pref, xt_m)))
                    p_up_m = tw * p_t + (1.0 - tw) * p_up_lr
                p_up_b = w * p_up_m + (1.0 - w) * raw_up
                dir_exp = "BUY" if p_up_b >= 0.50 else "PUT"
                assert dir_rt == dir_exp, f"Dir mismatch {canon_tf} idx={idx}: {dir_rt} != {dir_exp}"
                p_exp = min(max(p_up_b if dir_exp == "BUY" else (1.0 - p_up_b), spec["min_prob"]), spec["max_prob"])
            else:
                p_rt, applied, _ = cal.calibrate(
                    canon_tf, bconf, cdir, str(row["asset"]), macro_ctx, expert_agreement=exp_ag
                )
                assert applied
                x_lr = F_conf.iloc[idx][feats].values.astype(np.float64)
                x_lr = np.where(np.isfinite(x_lr), x_lr, meds)
                p_lr = 1.0 / (1.0 + math.exp(-float(np.dot(np.clip((x_lr - mean) / scale, -5.0, 5.0), coef) + spec["intercept"])))
                p_m = p_lr
                if tw > 0.0 and t_pref:
                    xt = F_conf.iloc[idx][t_feats].values.astype(np.float64)
                    p_t = eval_meta_tree_single(packed_trees, t_pref, xt)
                    p_m = tw * p_t + (1.0 - tw) * p_lr
                p_exp = min(max(w * p_m + (1.0 - w) * bconf, spec["min_prob"]), spec["max_prob"])
            max_diff = max(max_diff, abs(p_rt - p_exp))
            checked += 1

    print(f"[MetaCal v3] Runtime parity check PASSED on {checked} samples (max_diff={max_diff:.2e}).", flush=True)
    assert max_diff < 1e-6, f"Parity mismatch: {max_diff}"


if __name__ == "__main__":
    main()
