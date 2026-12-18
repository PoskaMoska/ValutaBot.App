"""
Confidence 2.0 / 3.0 — Pure-NumPy Live Execution Meta-Calibrator
================================================================
Smooth, regularized, strictly causal second-stage probability & directional calibrator
trained on live Pocket Option FX outcomes (`trade_outcomes`, clean weekday FX only).

Capabilities:
- Supports `confidence` mode (direction-preserving) and strictly antisymmetric `directional`
  mode (`P(UP | -x) = 1 - P(UP | x)`, zero BUY/PUT bias).
- Supports pure-NumPy L2 Logistic Regression, pure-NumPy flat-tree LightGBM GBDT
  (`meta_calibrator_v3_trees.npz`), and LR+GBDT blends with < 0.1 ms runtime latency
  and zero scikit-learn / lightgbm / pickle dependency at serving time.
- Market-regime awareness: subsecond tick microstructure (late-chase vs pullback),
  5s USD basket confirmation, SavGol velocity, continuous ADX & strong-trend gate (`ADX >= 32`),
  US macro/open shock window (`13:00-14:59 UTC`), smooth UTC session harmonics,
  JPY microstructure indicator, and epistemic ensemble disagreement (`expert_agreement < 1`).
- Strict fail-safe: only activates for intervals with `gate_pass=True`, Clean FX only
  (never OTC/rollover), and requires live subsecond telemetry (`SubsecTicks5s >= 1`
  and `0 <= SubsecLastTickAgeMs <= 2000`).
"""

from __future__ import annotations

import json
import math
import os
import threading
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

MODEL_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_META_CAL_PATH = os.path.join(MODEL_DIR, "meta_calibrator_v1.json")
DEFAULT_META_TREES_PATH = os.path.join(MODEL_DIR, "meta_calibrator_v3_trees.npz")
DEFAULT_CHALLENGER_CAL_PATH = os.path.join(MODEL_DIR, "meta_calibrator_challenger.json")
DEFAULT_CHALLENGER_TREES_PATH = os.path.join(MODEL_DIR, "meta_calibrator_challenger_trees.npz")

# Compact 7-feature core subset (confidence mode)
META_CAL_CORE_FEATURES: List[str] = [
    "logit_ml_conf",
    "subsec_purity_pos",
    "subsec_purity_neg",
    "subsec_ret_1_5s_pos",
    "subsec_ret_1_5s_neg",
    "subsec_ret_5s_aligned",
    "dxy_5s_aligned",
]

# Full 17-feature legacy confidence vocabulary
META_CAL_ALL_FEATURES: List[str] = [
    "logit_ml_conf",
    "subsec_purity_pos",
    "subsec_purity_neg",
    "subsec_purity_abs",
    "subsec_ret_1_5s_pos",
    "subsec_ret_1_5s_neg",
    "subsec_ret_5s_aligned",
    "subsec_accel_1_5s",
    "subsec_ticks_5s",
    "dxy_5s_aligned",
    "price_pos_aligned",
    "adx_flat_flag",
    "price_entropy",
    "hr_sin",
    "hr_cos",
    "is_london_sess",
    "ta_aligned",
]

# Rich 22-feature market-regime confidence vocabulary (adds continuous ADX, strong-trend gate,
# US macro/open shock 13-14z, JPY microstructure flag, and epistemic ensemble split).
META_CAL_RICH_FEATURES: List[str] = META_CAL_ALL_FEATURES + [
    "adx_norm",
    "is_strong_trend",
    "is_us_shock",
    "is_jpy",
    "exp_split",
]

# v4 Clock-free, broker-payout-aware + 5-sensor self-aware confidence vocabulary:
# replaces memorizable UTC hour harmonics with verified physical/microstructure sensors:
# broker payout regime, BB squeeze (+3.98pp, t=+6.44), tick flood (-6.39pp, t=-3.35),
# minute-end :55 (-3.97pp, t=-3.50), hour boundary :00/:59 (-5.15pp, t=-2.73),
# and episodic per-pair cold streak (-3.99pp, t=-2.37).
META_CAL_PURE_V4_FEATURES: List[str] = [
    f for f in META_CAL_RICH_FEATURES if f not in ("hr_sin", "hr_cos")
] + [
    "payout_norm",
    "is_high_payout",
    "bb_squeeze",
    "is_tick_flood",
    "is_min_end_55",
    "is_hour_boundary",
    "is_cold_streak",
    "pair_recent_wr_c",
]

# Legacy directional vocabularies (preserved for backward compatibility)
META_DIR_SIMPLE_FEATURES: List[str] = [
    "f_logit_raw",
    "f_t_r15",
    "f_t_r5",
    "f_t_pur",
    "f_t_dxy5",
    "f_t_res5",
]

META_DIR_REGIME_FEATURES: List[str] = META_DIR_SIMPLE_FEATURES + [
    "f_t_sg",
    "f_pur_hsin",
    "f_pur_hcos",
    "f_r15_hsin",
    "f_r15_hcos",
    "f_pur_h2cos",
    "f_r15_h2cos",
    "f_pur_adx",
    "f_r15_adx",
]

# v3 Calm-gated & non-linear directional vocabularies:
# Signed features flip sign under exact price reflection; invariant features define market regime.
META_DIR_CALM14_SIGNED: List[str] = [
    "logit_raw",
    "t_r15",
    "t_r5",
    "t_pur",
    "t_dxy5",
    "t_res5",
    "t_sg",
    "ta",
    "ppos_c",
    "t_r15_calm",
    "t_pur_calm",
    "t_pur_asia",
    "t_pur_us_shock",
    "t_pur_jpy",
]

META_DIR_HYBRID18_SIGNED: List[str] = [
    "logit_raw",
    "t_r15",
    "t_r5",
    "t_pur",
    "t_dxy5",
    "t_res5",
    "t_sg",
    "ta",
    "ppos_c",
    "t_r15_hsin",
    "t_r15_hcos",
    "t_pur_hsin",
    "t_pur_hcos",
    "t_pur_h2cos",
    "t_pur_calm",
    "t_r15_calm",
    "t_pur_us_shock",
    "t_pur_jpy",
]

META_DIR_REGIME_INV: List[str] = [
    "adx_norm",
    "is_strong_trend",
    "ent",
    "hr_sin",
    "hr_cos",
    "is_asia",
    "is_london",
    "is_us_shock",
    "is_jpy",
    "exp_split",
    "ticks5",
]

META_DIR_FULL25_FEATURES: List[str] = META_DIR_CALM14_SIGNED + META_DIR_REGIME_INV
META_DIR_HYBRID29_FEATURES: List[str] = META_DIR_HYBRID18_SIGNED + META_DIR_REGIME_INV

# v4 Clock-free, payout-aware antisymmetric directional vocabulary:
# drops Fourier clock harmonics (prevents memorizing specific night hours across days)
# and adds live broker implied-volatility regime (`payout_norm`, `is_high_payout`, low-payout interactions).
META_DIR_PURE15_SIGNED: List[str] = [
    "logit_raw",
    "t_r15",
    "t_r5",
    "t_pur",
    "t_dxy5",
    "t_res5",
    "t_sg",
    "ta",
    "ppos_c",
    "t_pur_calm",
    "t_r15_calm",
    "t_pur_us_shock",
    "t_pur_jpy",
    "t_pur_lowpay",
    "t_r15_lowpay",
]
META_DIR_PURE_REGIME_INV: List[str] = [
    "adx_norm",
    "is_strong_trend",
    "ent",
    "is_london",
    "is_us_shock",
    "is_jpy",
    "exp_split",
    "ticks5",
    "payout_norm",
    "is_high_payout",
    "bb_squeeze",
    "is_tick_flood",
    "is_min_end_55",
    "is_hour_boundary",
    "is_cold_streak",
    "pair_recent_wr_c",
]
META_DIR_PURE25_FEATURES: List[str] = META_DIR_PURE15_SIGNED + META_DIR_PURE_REGIME_INV

_ALL_SIGNED_DIR_NAMES = (
    set(META_DIR_REGIME_FEATURES)
    | set(META_DIR_CALM14_SIGNED)
    | set(META_DIR_HYBRID18_SIGNED)
    | set(META_DIR_PURE15_SIGNED)
)


def _safe_float(val: Any) -> Optional[float]:
    if val is None:
        return None
    try:
        v = float(val)
        return v if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _extract_field(ctx: Dict[str, Any], *keys: str) -> Optional[float]:
    for k in keys:
        if k in ctx:
            v = _safe_float(ctx[k])
            if v is not None:
                return v
    return None


def _extract_ta_score(ctx: Dict[str, Any]) -> Optional[float]:
    direct = _extract_field(ctx, "TaScore", "ta_score")
    if direct is not None:
        return direct
    ta_obj = ctx.get("Ta") or ctx.get("ta")
    if isinstance(ta_obj, dict):
        return _extract_field(ta_obj, "Score", "score")
    return None


def _logit_scalar(p: float) -> float:
    pc = min(max(float(p), 0.5001), 0.99)
    return math.log(pc / (1.0 - pc))


def _sigmoid_scalar(z: float) -> float:
    zc = min(max(float(z), -40.0), 40.0)
    return 1.0 / (1.0 + math.exp(-zc))


def _usd_sign_from_symbol(symbol: Optional[str]) -> float:
    if not symbol:
        return 0.0
    s = str(symbol).upper().replace("/", "").replace("_OTC", "").replace("_PO", "").strip()
    if s.startswith("USD"):
        return 1.0
    if s.endswith("USD") or "USD" in s:
        return -1.0
    return 0.0


def _is_jpy_symbol(symbol: Optional[str]) -> float:
    if not symbol:
        return 0.0
    return 1.0 if "JPY" in str(symbol).upper() else 0.0


_META_TREE_LIST_CACHE: Dict[Tuple[int, str], Tuple[float, List[int], List[int], List[float], List[int], List[int], List[int], List[int], List[float]]] = {}


def eval_meta_tree_single(arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray) -> float:
    """Evaluates packed flat binary GBDT trees in pure Python/NumPy (< 0.15ms per call)."""
    cache_key = (id(arrays), prefix)
    cached = _META_TREE_LIST_CACHE.get(cache_key)
    if cached is None or len(_META_TREE_LIST_CACHE) > 64:
        if len(_META_TREE_LIST_CACHE) > 64:
            _META_TREE_LIST_CACHE.clear()
        cached = (
            float(arrays[f"{prefix}_base"][0]),
            arrays[f"{prefix}_roots"].tolist(),
            arrays[f"{prefix}_f_idx"].tolist(),
            arrays[f"{prefix}_thresh"].tolist(),
            arrays[f"{prefix}_miss_left"].tolist(),
            arrays[f"{prefix}_left"].tolist(),
            arrays[f"{prefix}_right"].tolist(),
            arrays[f"{prefix}_is_leaf"].tolist(),
            arrays[f"{prefix}_val"].tolist(),
        )
        _META_TREE_LIST_CACHE[cache_key] = cached

    s, roots, f_idx, thresh, miss_left, left, right, is_leaf, val = cached
    xl = x.tolist() if hasattr(x, "tolist") else list(x)
    n_f = len(xl)
    for node in roots:
        while not is_leaf[node]:
            fi = f_idx[node]
            xv = xl[fi] if fi < n_f else float("nan")
            if xv != xv:
                node = left[node] if miss_left[node] else right[node]
            elif xv <= thresh[node]:
                node = left[node]
            else:
                node = right[node]
        s += val[node]
    return _sigmoid_scalar(s)


def build_live_meta_feature_map(
    base_ml_conf: float,
    direction: str,
    symbol: str,
    macro_context: Optional[Dict[str, Any]],
    expert_agreement: Optional[float] = None,
) -> Optional[Dict[str, float]]:
    """
    Extracts strictly causal confidence-mode meta-calibration features from `macro_context`.
    Returns None if live subsecond telemetry is absent/stale so offline calls stay pure.
    """
    if not macro_context or not isinstance(macro_context, dict):
        return None
    if direction not in ("BUY", "PUT"):
        return None

    raw = macro_context.get("MacroContext") or macro_context.get("macro_context") or macro_context
    if not isinstance(raw, dict):
        return None

    ticks_5s = _extract_field(raw, "SubsecTicks5s", "subsec_ticks_5s")
    tick_age_ms = _extract_field(raw, "SubsecLastTickAgeMs", "subsec_last_tick_age_ms")
    if ticks_5s is None or ticks_5s < 1.0:
        return None
    if tick_age_ms is None or tick_age_ms < 0.0 or tick_age_ms > 2000.0:
        return None

    dir_sign = 1.0 if direction == "BUY" else -1.0
    usd_sign = _usd_sign_from_symbol(symbol)

    purity_5s = _extract_field(raw, "SubsecDirPurity5s", "subsec_purity_5s", "subsec_dir_purity_5s")
    ret_1_5s = _extract_field(raw, "SubsecRet1_5sBps", "subsec_ret_1_5s_bps")
    ret_5s = _extract_field(raw, "SubsecRet5sBps", "subsec_ret_5s_bps")
    accel_1_5s = _extract_field(raw, "SubsecAccel1_5s", "subsec_accel_1_5s")
    dxy_5s = _extract_field(raw, "DxyMomentum5sBps", "dxy_5s", "dxy_momentum_5s_bps")
    price_pos = _extract_field(raw, "PricePositionPct", "price_position_pct")
    adx = _extract_field(raw, "Adx", "adx", "adx_at_signal")
    entropy = _extract_field(raw, "PriceEntropy", "price_entropy")
    hour_utc = _extract_field(raw, "HourUtc", "hour_utc")
    minute_utc = _extract_field(raw, "MinuteUtc", "minute_utc")
    second_utc = _extract_field(raw, "SecondUtc", "second_utc")
    payout_raw = _extract_field(raw, "Payout", "payout")
    bb_sq_raw = raw.get("BbSqueeze", raw.get("bb_squeeze"))
    recent_wr_raw = _extract_field(raw, "RecentPairWr", "recent_pair_wr")
    recent_losses_raw = _extract_field(raw, "RecentPairLosses", "recent_pair_losses")
    ta_score = _extract_ta_score(raw)

    if expert_agreement is None:
        expert_agreement = _extract_field(raw, "ExpertAgreement", "expert_agreement")

    pur_al = (purity_5s if purity_5s is not None else 0.0) * dir_sign
    ret15_al = min(max(ret_1_5s if ret_1_5s is not None else 0.0, -10.0), 10.0) * dir_sign
    ret5_al = min(max(ret_5s if ret_5s is not None else 0.0, -15.0), 15.0) * dir_sign
    dxy5_al = min(max(dxy_5s if dxy_5s is not None else 0.0, -10.0), 10.0) * usd_sign * dir_sign
    ppos_al = ((price_pos if price_pos is not None else 0.5) - 0.5) * dir_sign

    adx_val = min(max(adx if adx is not None else 20.0, 0.0), 80.0)
    hr_val = float(hour_utc) if hour_utc is not None else 12.0
    hr_rad = 2.0 * math.pi * hr_val / 24.0
    hr_int = int(round(hr_val)) % 24
    min_int = int(round(minute_utc)) % 60 if minute_utc is not None else 30
    sec_int = int(round(second_utc)) % 60 if second_utc is not None else 25
    is_london = 1.0 if (7 <= hr_int < 13) else 0.0
    is_us_shock = 1.0 if (13 <= hr_int <= 14) else 0.0
    exp_split = 1.0 if (expert_agreement is not None and math.isfinite(expert_agreement) and expert_agreement < 0.99) else 0.0
    pay_val = min(max(payout_raw if (payout_raw is not None and payout_raw > 0.0) else 82.0, 30.0), 98.0)
    payout_norm = (pay_val - 80.0) / 15.0
    is_high_payout = 1.0 if pay_val >= 80.0 else 0.0
    bb_squeeze = 1.0 if (bb_sq_raw is True or str(bb_sq_raw).strip().lower() in ("true", "1")) else 0.0
    is_tick_flood = 1.0 if ticks_5s >= 16.0 else 0.0
    is_min_end_55 = 1.0 if sec_int >= 55 else 0.0
    is_hour_boundary = 1.0 if (min_int == 0 or min_int == 59) else 0.0
    is_cold_streak = 1.0 if (recent_losses_raw is not None and recent_losses_raw >= 3.0) else 0.0
    pair_recent_wr_c = min(max(recent_wr_raw if recent_wr_raw is not None else 0.65, 0.0), 1.0) - 0.65

    return {
        "logit_ml_conf": _logit_scalar(base_ml_conf),
        "subsec_purity_pos": max(0.0, pur_al),
        "subsec_purity_neg": min(0.0, pur_al),
        "subsec_purity_abs": abs(purity_5s) if purity_5s is not None else float("nan"),
        "subsec_ret_1_5s_pos": max(0.0, ret15_al),
        "subsec_ret_1_5s_neg": min(0.0, ret15_al),
        "subsec_ret_5s_aligned": ret5_al,
        "subsec_accel_1_5s": min(max(accel_1_5s, -5.0), 5.0) if accel_1_5s is not None else float("nan"),
        "subsec_ticks_5s": min(max(ticks_5s, 0.0), 60.0),
        "dxy_5s_aligned": dxy5_al,
        "price_pos_aligned": ppos_al,
        "adx_flat_flag": 1.0 if (adx is not None and adx < 15.0) else 0.0,
        "adx_norm": (adx_val - 20.0) / 15.0,
        "is_strong_trend": 1.0 if adx_val >= 32.0 else 0.0,
        "price_entropy": min(max(entropy, 0.0), 3.0) if entropy is not None else float("nan"),
        "hr_sin": math.sin(hr_rad),
        "hr_cos": math.cos(hr_rad),
        "is_london_sess": is_london,
        "is_us_shock": is_us_shock,
        "is_jpy": _is_jpy_symbol(symbol),
        "ta_aligned": min(max(ta_score if ta_score is not None else 0.0, -1.0), 1.0) * dir_sign,
        "exp_split": exp_split,
        "payout_norm": payout_norm,
        "is_high_payout": is_high_payout,
        "bb_squeeze": bb_squeeze,
        "is_tick_flood": is_tick_flood,
        "is_min_end_55": is_min_end_55,
        "is_hour_boundary": is_hour_boundary,
        "is_cold_streak": is_cold_streak,
        "pair_recent_wr_c": pair_recent_wr_c,
    }


def build_live_directional_meta_feature_map(
    raw_p_up: float,
    symbol: str,
    macro_context: Optional[Dict[str, Any]],
    expert_agreement: Optional[float] = None,
) -> Optional[Dict[str, float]]:
    """
    Extracts directional + market-regime features from live subsecond tick microstructure,
    5s USD basket, SavGol velocity, TA/price position, continuous ADX & strong-trend gate,
    US open shock window (13-14z), JPY flag, and epistemic ensemble split.
    Signed features are strictly odd under reflection (`f(-x) = -f(x)`).
    """
    if not macro_context or not isinstance(macro_context, dict):
        return None

    raw = macro_context.get("MacroContext") or macro_context.get("macro_context") or macro_context
    if not isinstance(raw, dict):
        return None

    ticks_5s = _extract_field(raw, "SubsecTicks5s", "subsec_ticks_5s")
    tick_age_ms = _extract_field(raw, "SubsecLastTickAgeMs", "subsec_last_tick_age_ms")
    if ticks_5s is None or ticks_5s < 1.0:
        return None
    if tick_age_ms is None or tick_age_ms < 0.0 or tick_age_ms > 2000.0:
        return None

    usd_sign = _usd_sign_from_symbol(symbol)
    is_jpy = _is_jpy_symbol(symbol)
    p_c = min(max(float(raw_p_up), 0.05), 0.95)
    logit_raw = math.log(p_c / (1.0 - p_c))

    r15_v = _extract_field(raw, "SubsecRet1_5sBps", "subsec_ret_1_5s_bps")
    r5_v = _extract_field(raw, "SubsecRet5sBps", "subsec_ret_5s_bps")
    pur5_v = _extract_field(raw, "SubsecDirPurity5s", "subsec_purity_5s", "subsec_dir_purity_5s")
    dxy5_v = _extract_field(raw, "DxyMomentum5sBps", "dxy_5s", "dxy_momentum_5s_bps")
    sg_v = _extract_field(raw, "SavGolVelocityBps", "sg_vel_bps", "savgol_velocity_bps")
    adx_v = _extract_field(raw, "Adx", "adx", "adx_at_signal")
    ent_v = _extract_field(raw, "PriceEntropy", "price_entropy")
    ppos_v = _extract_field(raw, "PricePositionPct", "price_position_pct")
    ta_v = _extract_ta_score(raw)
    hr_v = _extract_field(raw, "HourUtc", "hour_utc")
    min_v = _extract_field(raw, "MinuteUtc", "minute_utc")
    sec_v = _extract_field(raw, "SecondUtc", "second_utc")
    payout_raw = _extract_field(raw, "Payout", "payout")
    bb_sq_raw = raw.get("BbSqueeze", raw.get("bb_squeeze"))
    recent_wr_raw = _extract_field(raw, "RecentPairWr", "recent_pair_wr")
    recent_losses_raw = _extract_field(raw, "RecentPairLosses", "recent_pair_losses")

    if expert_agreement is None:
        expert_agreement = _extract_field(raw, "ExpertAgreement", "expert_agreement")

    r15 = min(max(r15_v if r15_v is not None else 0.0, -10.0), 10.0)
    r5 = min(max(r5_v if r5_v is not None else 0.0, -15.0), 15.0)
    pur5 = min(max(pur5_v if pur5_v is not None else 0.0, -1.0), 1.0)
    dxy5 = min(max(dxy5_v if dxy5_v is not None else 0.0, -10.0), 10.0) * usd_sign
    sg_vel = min(max(sg_v if sg_v is not None else 0.0, -10.0), 10.0)
    ta_val = min(max(ta_v if ta_v is not None else 0.0, -1.0), 1.0)
    ppos_c = min(max(ppos_v if ppos_v is not None else 0.5, 0.0), 1.0) - 0.5

    adx_val = min(max(adx_v if adx_v is not None else 20.0, 0.0), 80.0)
    adx_norm = (adx_val - 20.0) / 15.0
    is_strong_trend = 1.0 if adx_val >= 32.0 else 0.0
    ent_val = min(max(ent_v if ent_v is not None else 1.0, 0.0), 3.0)

    t_r15 = math.tanh(r15 / 0.6)
    t_r5 = math.tanh(r5 / 1.2)
    t_pur = math.tanh(pur5 / 0.7)
    t_dxy5 = math.tanh(dxy5 / 0.6)
    t_res5 = math.tanh((r5 - dxy5) / 1.2)
    t_sg = math.tanh(sg_vel / 0.5)

    hr_val = float(hr_v) if hr_v is not None else 12.0
    hr_int = int(round(hr_val)) % 24
    hr_rad = 2.0 * math.pi * hr_val / 24.0
    hr_sin = math.sin(hr_rad)
    hr_cos = math.cos(hr_rad)
    hr2_cos = math.cos(2.0 * hr_rad)
    is_asia = 1.0 if (0 <= hr_int <= 6) else 0.0
    is_london = 1.0 if (7 <= hr_int <= 12) else 0.0
    is_us_shock = 1.0 if (13 <= hr_int <= 14) else 0.0
    exp_split = 1.0 if (expert_agreement is not None and math.isfinite(expert_agreement) and expert_agreement < 0.99) else 0.0

    # Bounded dampening gate [0.15, 1.0] — suppresses mean-reversion over-conviction during
    # strong trends (ADX >= 32), US macro/open shock (13-14z), and ensemble disagreement.
    calm_gate = min(max(1.0 - 0.45 * is_strong_trend - 0.45 * is_us_shock - 0.25 * exp_split, 0.15), 1.0)
    calm_simple = min(max(1.0 - 0.50 * is_strong_trend - 0.50 * is_us_shock, 0.20), 1.0)
    adx_hi_legacy = 1.0 if adx_val > 25.0 else 0.0
    pay_val = min(max(payout_raw if (payout_raw is not None and payout_raw > 0.0) else 82.0, 30.0), 98.0)
    payout_norm = (pay_val - 80.0) / 15.0
    is_high_payout = 1.0 if pay_val >= 80.0 else 0.0
    is_low_payout = 1.0 - is_high_payout
    min_int = int(round(min_v)) % 60 if min_v is not None else 30
    sec_int = int(round(sec_v)) % 60 if sec_v is not None else 25
    bb_squeeze = 1.0 if (bb_sq_raw is True or str(bb_sq_raw).strip().lower() in ("true", "1")) else 0.0
    is_tick_flood = 1.0 if ticks_5s >= 16.0 else 0.0
    is_min_end_55 = 1.0 if sec_int >= 55 else 0.0
    is_hour_boundary = 1.0 if (min_int == 0 or min_int == 59) else 0.0
    is_cold_streak = 1.0 if (recent_losses_raw is not None and recent_losses_raw >= 3.0) else 0.0
    pair_recent_wr_c = min(max(recent_wr_raw if recent_wr_raw is not None else 0.65, 0.0), 1.0) - 0.65

    return {
        # v3/v4 hybrid/calm/pure directional features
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
        # v3/v4 market-regime invariant context (all even under price reflection)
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
        "ticks5": min(max(ticks_5s, 0.0), 60.0),
        "payout_norm": payout_norm,
        "is_high_payout": is_high_payout,
        "bb_squeeze": bb_squeeze,
        "is_tick_flood": is_tick_flood,
        "is_min_end_55": is_min_end_55,
        "is_hour_boundary": is_hour_boundary,
        "is_cold_streak": is_cold_streak,
        "pair_recent_wr_c": pair_recent_wr_c,
        # Backward-compatible v2 aliases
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
        "f_pur_adx": t_pur * adx_hi_legacy,
        "f_r15_adx": t_r15 * adx_hi_legacy,
        "t_r15_calm_simple": t_r15 * calm_simple,
        "t_pur_calm_simple": t_pur * calm_simple,
    }


class MetaCalibrator:
    """Thread-safe pure-NumPy second-stage confidence & directional calibrator."""

    _instance: Optional["MetaCalibrator"] = None
    _lock = threading.Lock()

    def __init__(
        self,
        config_path: str = DEFAULT_META_CAL_PATH,
        trees_path: Optional[str] = None,
    ):
        self.config_path = config_path
        self.trees_path = trees_path or os.path.join(
            os.path.dirname(os.path.abspath(config_path)),
            os.path.basename(DEFAULT_META_TREES_PATH),
        )
        self.meta: Dict[str, Any] = {}
        self.intervals: Dict[str, Dict[str, Any]] = {}
        self.tree_arrays: Dict[str, np.ndarray] = {}
        self._load()

    _challenger_instance: Optional["MetaCalibrator"] = None

    @classmethod
    def get_instance(cls) -> "MetaCalibrator":
        with cls._lock:
            if cls._instance is None:
                cls._instance = cls()
            return cls._instance

    @classmethod
    def get_challenger_instance(cls) -> "MetaCalibrator":
        with cls._lock:
            if cls._challenger_instance is None:
                cls._challenger_instance = cls(
                    config_path=DEFAULT_CHALLENGER_CAL_PATH,
                    trees_path=DEFAULT_CHALLENGER_TREES_PATH,
                )
            return cls._challenger_instance

    @classmethod
    def reset_instance(cls) -> None:
        with cls._lock:
            cls._instance = None
            cls._challenger_instance = None

    def _load(self) -> None:
        if not os.path.exists(self.config_path):
            return
        try:
            with open(self.config_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.meta = data

            if self.trees_path and os.path.exists(self.trees_path):
                with np.load(self.trees_path, allow_pickle=False) as npz:
                    self.tree_arrays = {k: npz[k] for k in npz.files}

            raw_ivs = data.get("intervals") or {}
            for iv, spec in raw_ivs.items():
                if not spec.get("gate_pass"):
                    continue
                feats = spec.get("features") or []
                coef = np.asarray(spec.get("coef") or [], dtype=np.float64)
                meds = np.asarray(spec.get("medians") or [], dtype=np.float64)
                mean = np.asarray(spec.get("mean") or [], dtype=np.float64)
                scale = np.asarray(spec.get("scale") or [], dtype=np.float64)
                has_lr = bool(feats) and (len(feats) == len(coef) == len(meds) == len(mean) == len(scale))

                tree_prefix = str(spec.get("tree_prefix", "") or "")
                tree_feats = list(spec.get("tree_features") or [])
                tree_w = float(np.clip(spec.get("tree_weight", 0.0), 0.0, 1.0))
                has_trees = bool(
                    tree_w > 0.0
                    and tree_prefix
                    and tree_feats
                    and f"{tree_prefix}_roots" in self.tree_arrays
                )
                if not has_lr and not has_trees:
                    continue
                if not has_trees:
                    tree_w = 0.0

                tree_signed_mask = np.array(
                    [name in _ALL_SIGNED_DIR_NAMES for name in tree_feats],
                    dtype=bool,
                )

                self.intervals[iv] = {
                    "mode": str(spec.get("mode", "confidence")),
                    "features": list(feats),
                    "coef": coef,
                    "intercept": float(spec.get("intercept", 0.0)),
                    "medians": meds,
                    "mean": mean,
                    "scale": np.maximum(scale, 1e-6) if len(scale) else scale,
                    "has_lr": has_lr,
                    "tree_prefix": tree_prefix,
                    "tree_features": tree_feats,
                    "tree_signed_mask": tree_signed_mask,
                    "tree_weight": tree_w,
                    "has_trees": has_trees,
                    "blend_weight": float(np.clip(spec.get("blend_weight", 1.0), 0.0, 1.0)),
                    "min_prob": float(spec.get("min_prob", 0.50)),
                    "max_prob": float(spec.get("max_prob", 0.78)),
                    "model_name": str(spec.get("model_name", "meta_lr_v1")),
                }
        except Exception as exc:
            print(f"[MetaCalibrator] Load warning: {exc}")
            self.intervals.clear()
            self.tree_arrays.clear()

    def is_active_for(self, interval: Optional[str]) -> bool:
        return bool(interval) and interval in self.intervals

    def calibrate(
        self,
        interval: str,
        base_ml_conf: float,
        direction: str,
        symbol: str,
        macro_context: Optional[Dict[str, Any]],
        expert_agreement: Optional[float] = None,
    ) -> Tuple[float, bool, Dict[str, Any]]:
        """
        Returns `(calibrated_conf, was_applied, telemetry_info)`.
        Strictly preserves direction in `confidence` mode; delegates safely in `directional` mode.
        """
        spec = self.intervals.get(interval)
        if spec is None:
            return (float(base_ml_conf), False, {})

        if spec.get("mode") == "directional":
            _, p_out, applied, info = self.calibrate_directional(
                interval, base_ml_conf, direction, symbol, macro_context,
                expert_agreement=expert_agreement,
            )
            return (p_out, applied, info)

        feat_map = build_live_meta_feature_map(
            base_ml_conf, direction, symbol, macro_context, expert_agreement=expert_agreement
        )
        if feat_map is None:
            return (float(base_ml_conf), False, {})

        p_lr = float(base_ml_conf)
        top_shift = None
        if spec["has_lr"]:
            feats: Sequence[str] = spec["features"]
            x = np.empty(len(feats), dtype=np.float64)
            for i, name in enumerate(feats):
                v = feat_map.get(name, float("nan"))
                x[i] = v if math.isfinite(v) else spec["medians"][i]
            z = np.clip((x - spec["mean"]) / spec["scale"], -5.0, 5.0)
            p_lr = _sigmoid_scalar(float(np.dot(z, spec["coef"]) + spec["intercept"]))

            contribs = z * spec["coef"]
            best_abs = 0.0
            for i, name in enumerate(feats):
                if name == "logit_ml_conf":
                    continue
                if abs(contribs[i]) > best_abs:
                    best_abs = abs(contribs[i])
                    top_shift = f"{name}:{contribs[i]:+.2f}"

        p_meta = p_lr
        if spec["has_trees"]:
            t_feats: Sequence[str] = spec["tree_features"]
            xt = np.array([feat_map.get(name, float("nan")) for name in t_feats], dtype=np.float64)
            p_tree = eval_meta_tree_single(self.tree_arrays, spec["tree_prefix"], xt)
            tw = spec["tree_weight"]
            p_meta = (tw * p_tree + (1.0 - tw) * p_lr) if spec["has_lr"] else p_tree

        w = spec["blend_weight"]
        p_out = w * p_meta + (1.0 - w) * float(base_ml_conf)
        p_out = float(min(max(p_out, spec["min_prob"]), spec["max_prob"]))

        info = {
            "meta_model": spec["model_name"],
            "meta_mode": "confidence",
            "meta_raw_prob": round(float(p_meta), 4),
            "meta_delta_pp": round((p_out - float(base_ml_conf)) * 100.0, 2),
            "meta_top_driver": top_shift,
        }
        return (p_out, True, info)

    def calibrate_directional(
        self,
        interval: str,
        base_ml_conf: float,
        direction: str,
        symbol: str,
        macro_context: Optional[Dict[str, Any]],
        raw_p_up: Optional[float] = None,
        expert_agreement: Optional[float] = None,
    ) -> Tuple[str, float, bool, Dict[str, Any]]:
        """
        Unified runtime entry point supporting `confidence` mode and strictly antisymmetric
        `directional` mode (LR, flat-tree Antisymmetric GBDT, or LR+GBDT blend).
        Returns `(out_direction, out_conf, was_applied, telemetry_info)`.
        """
        spec = self.intervals.get(interval)
        if spec is None:
            return (direction, float(base_ml_conf), False, {})

        if spec.get("mode") != "directional":
            p_out, applied, info = self.calibrate(
                interval, base_ml_conf, direction, symbol, macro_context,
                expert_agreement=expert_agreement,
            )
            return (direction, p_out, applied, info)

        if direction not in ("BUY", "PUT"):
            return (direction, float(base_ml_conf), False, {})

        base_p_up = (
            float(raw_p_up)
            if (raw_p_up is not None and math.isfinite(float(raw_p_up)))
            else (float(base_ml_conf) if direction == "BUY" else (1.0 - float(base_ml_conf)))
        )
        feat_map = build_live_directional_meta_feature_map(
            base_p_up, symbol, macro_context, expert_agreement=expert_agreement
        )
        if feat_map is None:
            return (direction, float(base_ml_conf), False, {})

        p_up_lr = base_p_up
        top_shift = None
        if spec["has_lr"]:
            feats: Sequence[str] = spec["features"]
            x = np.empty(len(feats), dtype=np.float64)
            for i, name in enumerate(feats):
                v = feat_map.get(name, 0.0)
                x[i] = v if math.isfinite(v) else 0.0
            z = np.clip((x - spec["mean"]) / spec["scale"], -5.0, 5.0)
            p_up_lr = _sigmoid_scalar(float(np.dot(z, spec["coef"]) + spec["intercept"]))

            contribs = z * spec["coef"]
            best_abs = 0.0
            for i, name in enumerate(feats):
                if name in ("f_logit_raw", "logit_raw"):
                    continue
                if abs(contribs[i]) > best_abs:
                    best_abs = abs(contribs[i])
                    top_shift = f"{name}:{contribs[i]:+.2f}"

        p_up_meta = p_up_lr
        if spec["has_trees"]:
            t_feats: Sequence[str] = spec["tree_features"]
            xt = np.array([feat_map.get(name, 0.0) for name in t_feats], dtype=np.float64)
            xt = np.where(np.isfinite(xt), xt, 0.0)
            xt_mir = np.where(spec["tree_signed_mask"], -xt, xt)
            p_t1 = eval_meta_tree_single(self.tree_arrays, spec["tree_prefix"], xt)
            p_t2 = 1.0 - eval_meta_tree_single(self.tree_arrays, spec["tree_prefix"], xt_mir)
            p_up_tree = 0.5 * (p_t1 + p_t2)
            tw = spec["tree_weight"]
            p_up_meta = (tw * p_up_tree + (1.0 - tw) * p_up_lr) if spec["has_lr"] else p_up_tree

        w = spec["blend_weight"]
        p_up_out = w * p_up_meta + (1.0 - w) * base_p_up
        out_dir = "BUY" if p_up_out >= 0.50 else "PUT"
        raw_conf = p_up_out if out_dir == "BUY" else (1.0 - p_up_out)
        p_out = float(min(max(raw_conf, spec["min_prob"]), spec["max_prob"]))

        info = {
            "meta_model": spec["model_name"],
            "meta_mode": "directional",
            "meta_raw_prob": round(float(p_up_meta), 4),
            "meta_flipped": bool(out_dir != direction),
            "meta_delta_pp": round((p_out - float(base_ml_conf)) * 100.0, 2),
            "meta_top_driver": top_shift,
        }
        return (out_dir, p_out, True, info)
