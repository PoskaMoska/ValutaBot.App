"""
Subminute Microstructure Predictor (s5, s10, s15, s30, 1m)
=========================================================
Pure-NumPy / JSON runtime inference with zero scikit-learn or pickle dependency
for production parity across Python 3.9 - 3.14 (Windows/Linux Docker).

Exports:
- Interval normalization across PocketOption / C# / API formats ('m1', '1m', '1min' -> '1min').
- Deterministic, strictly causal pure-NumPy feature extractor shared identically by
  offline training (`train_subminute_quant.py`) and live `/predict` serving.
- Vectorized/scalar GBDT tree-walker + regularized Linear model + OOF piecewise-linear
  isotonic probability calibration + tie-hazard dampener.
"""

from __future__ import annotations

import json
import math
import os
import threading
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .candle_cnn_eye import CandleCnnEye
from .meta_calibrator import MetaCalibrator

MODEL_VERSION = "neural_quant_v10"
MODEL_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_NPZ_PATH = os.path.join(MODEL_DIR, "subminute_quant_v7.npz")
DEFAULT_META_PATH = os.path.join(MODEL_DIR, "subminute_quant_v7.json")

INTERVAL_SECONDS: Dict[str, int] = {
    "s5": 5,
    "s10": 10,
    "s15": 15,
    "s30": 30,
    "1min": 60,
}


def is_weekend_otc_mask(ts_sec: np.ndarray) -> np.ndarray:
    """True during Pocket Option weekend synthetic OTC stream (Fri 20:44 UTC - Sun 21:00 UTC)."""
    ts_i = np.asarray(ts_sec, dtype=np.int64)
    dow = ((ts_i // 86400) + 3) % 7  # 0=Mon .. 4=Fri, 5=Sat, 6=Sun
    sod = ts_i % 86400
    return ((dow == 4) & (sod >= (20 * 3600 + 44 * 60))) | (dow == 5) | ((dow == 6) & (sod < 21 * 3600))


def is_weekend_otc_unix(ts_sec: int) -> bool:
    """Scalar check for weekend synthetic PRNG OTC hours (Fri 20:44 UTC - Sun 21:00 UTC)."""
    return bool(is_weekend_otc_mask(np.array([int(ts_sec)], dtype=np.int64))[0])


def is_rollover_otc_mask(ts_sec: np.ndarray) -> np.ndarray:
    """True during daily NY close / bank rollover OTC window (21:00-23:59 UTC outside weekend OTC)."""
    ts_i = np.asarray(ts_sec, dtype=np.int64)
    hr = (ts_i // 3600) % 24
    return (hr >= 21) & (~is_weekend_otc_mask(ts_i))


def is_rollover_otc_unix(ts_sec: int) -> bool:
    """Scalar check for daily synthetic rollover OTC hours (21:00-23:59 UTC)."""
    return bool(is_rollover_otc_mask(np.array([int(ts_sec)], dtype=np.int64))[0])


def is_synthetic_otc_mask(ts_sec: np.ndarray) -> np.ndarray:
    """True across both weekend synthetic OTC and daily 21:00-23:59 UTC rollover OTC."""
    return is_weekend_otc_mask(ts_sec) | is_rollover_otc_mask(ts_sec)


def canonical_asset_base(symbol: Optional[str]) -> str:
    """Normalizes symbol strings like 'EUR/USD', 'EURUSD_PO', or 'EURUSD_otc' -> 'EURUSD'."""
    if not symbol:
        return ""
    return str(symbol).upper().replace("/", "").replace("_OTC", "").replace("_PO", "").strip()


def usd_basket_sign(symbol: Optional[str]) -> float:
    """Returns +1.0 for direct USD pairs (USDJPY, USDCAD, USDCHF), -1.0 for inverse (EURUSD...), else 0.0."""
    s = canonical_asset_base(symbol)
    if not s:
        return 0.0
    if s.startswith("USD"):
        return 1.0
    if s.endswith("USD") or "USD" in s:
        return -1.0
    return 0.0

CORE_FEATURES: List[str] = [
    "r0",
    "body_signed",
    "r1",
    "r2",
    "r3",
    "accel",
    "sum_r2",
    "sum_r3",
    "sum_r5",
    "sum_r8",
    "sum_r12",
    "sum_r20",
    "sum_r40",
    "z_r0",
    "z_body0",
    "z_r3",
    "z_r5",
    "z_r12",
    "z_r20",
    "body_bps",
    "rng_bps",
    "body_ratio",
    "uwick_ratio",
    "lwick_ratio",
    "wick_asym",
    "close_pos",
    "prev_close_pos",
    "m5_close_pos",
    "m15_close_pos",
    "atr5",
    "atr14",
    "atr20",
    "atr_ratio_5_20",
    "rng_atr_ratio",
    "std5",
    "std20",
    "vol_comp",
    "tie_rate5",
    "tie_rate20",
    "zero_rng_rate10",
    "streak",
    "up_frac10",
    "up_frac20",
    "dist_ema9_atr",
    "dist_ema21_atr",
    "dist_ema50_atr",
    "ema9_slope",
    "bb_z20",
    "donchian_pos20",
    "rsi7",
    "rsi14",
    "vol_rel",
    "hr_sin",
    "hr_cos",
]

REGIME_FEATURES: List[str] = [
    "rev_rate12",
    "rev_rate24",
    "autocorr1_24",
    "vr5_20",
    "vr12_48",
    "med_abs_r12",
    "jump_max5",
]

BASKET_FEATURES: List[str] = [
    "usd_idx_1m",
    "usd_idx_5m",
    "basket_sync",
    "resid_1m",
    "resid_5m",
    "usd_idx_5s",
    "usd_idx_15s",
    "usd_idx_30s",
    "resid_5s",
    "resid_15s",
    "resid_30s",
    "basket_sync_5s",
]

STATE_FEATURES: List[str] = [
    "sg_vel_z",
    "sg_acc_z",
    "kal_dev_z",
]

HTF_FEATURES: List[str] = [
    "z_s60",
    "z_s120",
    "dist_ema120",
    "ch60",
    "ch120",
    "er20",
    "er60",
    "m5_slope_z",
    "m15_slope_z",
]

STRUCT_FEATURES: List[str] = [
    "tick_churn",
    "tick_eff",
    "signed_tick_thrust",
    "wick_rej_at_edge",
    "htf_ch_288",
    "ext_vs_htf",
    "imp_eff_dir",
    "dxy_sync_move",
]

MACRO_LIQUIDITY_FEATURES: List[str] = [
    "p_usd_1m",
    "p_usd_5m",
    "p_disp_1m",
    "day_pos",
    "day_wick_rej",
    "vol_shock_5_120",
    "vol_coil_20_60",
    "body_eff_20",
]

MICRO_FEATURES: List[str] = [
    "micro_last_r",
    "micro_last2_r",
    "micro_first_half_r",
    "micro_second_half_r",
    "micro_late_share",
    "micro_path_eff",
    "micro_flips",
    "micro_last5_cpos",
    "micro_last5_wick",
    "micro_last_z",
    "micro_last2_z",
    "micro_sec_half_z",
]

ALL_FEATURES: List[str] = (
    CORE_FEATURES
    + REGIME_FEATURES
    + BASKET_FEATURES
    + STATE_FEATURES
    + HTF_FEATURES
    + STRUCT_FEATURES
    + MACRO_LIQUIDITY_FEATURES
    + MICRO_FEATURES
)

_MIRROR_FLIP_SIGN = {
    "r0", "body_signed", "r1", "r2", "r3", "accel",
    "sum_r2", "sum_r3", "sum_r5", "sum_r8", "sum_r12", "sum_r20", "sum_r40",
    "z_r0", "z_body0", "z_r3", "z_r5", "z_r12", "z_r20",
    "wick_asym", "streak", "dist_ema9_atr", "dist_ema21_atr", "dist_ema50_atr",
    "ema9_slope", "bb_z20",
    "usd_idx_1m", "usd_idx_5m", "resid_1m", "resid_5m",
    "usd_idx_5s", "usd_idx_15s", "usd_idx_30s", "resid_5s", "resid_15s", "resid_30s",
    "sg_vel_z", "sg_acc_z", "kal_dev_z",
    "z_s60", "z_s120", "dist_ema120", "m5_slope_z", "m15_slope_z",
    "signed_tick_thrust", "wick_rej_at_edge", "imp_eff_dir",
    "p_usd_1m", "p_usd_5m", "day_wick_rej",
    "micro_last_r", "micro_last2_r", "micro_first_half_r", "micro_second_half_r", "micro_late_share",
    "micro_last5_cpos", "micro_last5_wick",
    "micro_last_z", "micro_last2_z", "micro_sec_half_z",
}
_MIRROR_ONE_MINUS = {
    "close_pos", "prev_close_pos", "m5_close_pos", "m15_close_pos", "donchian_pos20",
    "up_frac10", "up_frac20",
    "ch60", "ch120", "htf_ch_288", "day_pos",
}
_MIRROR_HUNDRED_MINUS = {"rsi7", "rsi14"}
_MIRROR_SWAP = [("uwick_ratio", "lwick_ratio")]


def mirror_feature_matrix(X: np.ndarray, feature_names: Sequence[str]) -> np.ndarray:
    """
    Applies exact price-inversion reflection (P -> -P) on a feature matrix so models can
    enforce exact 50/50 antisymmetry: P(BUY | mirror(X)) == 1 - P(BUY | X).
    """
    M = np.array(X, dtype=np.float64, copy=True)
    is_1d = M.ndim == 1
    if is_1d:
        M = M.reshape(1, -1)
    idx_map = {name: i for i, name in enumerate(feature_names)}
    for n in _MIRROR_FLIP_SIGN:
        i = idx_map.get(n)
        if i is not None:
            M[:, i] = -M[:, i]
    for n in _MIRROR_ONE_MINUS:
        i = idx_map.get(n)
        if i is not None:
            M[:, i] = 1.0 - M[:, i]
    for n in _MIRROR_HUNDRED_MINUS:
        i = idx_map.get(n)
        if i is not None:
            M[:, i] = 100.0 - M[:, i]
    for a, b in _MIRROR_SWAP:
        ia, ib = idx_map.get(a), idx_map.get(b)
        if ia is not None and ib is not None:
            tmp = M[:, ia].copy()
            M[:, ia] = M[:, ib]
            M[:, ib] = tmp
    return M[0] if is_1d else M


def normalize_interval(interval: Optional[str]) -> Optional[str]:
    """Maps API/DB interval variants into canonical subminute keys or None."""
    if not interval:
        return None
    s = str(interval).strip().lower()
    if s in ("s5", "5s"):
        return "s5"
    if s in ("s10", "10s"):
        return "s10"
    if s in ("s15", "15s"):
        return "s15"
    if s in ("s30", "30s"):
        return "s30"
    if s in ("1m", "m1", "1min", "60s"):
        return "1min"
    return None


def _rolling_sum(arr: np.ndarray, k: int) -> np.ndarray:
    n = len(arr)
    out = np.full(n, np.nan, dtype=np.float64)
    if n < k:
        return out
    cs = np.empty(n + 1, dtype=np.float64)
    cs[0] = 0.0
    np.cumsum(arr, out=cs[1:])
    out[k - 1 :] = cs[k:] - cs[:-k]
    return out


def _rolling_mean(arr: np.ndarray, k: int) -> np.ndarray:
    return _rolling_sum(arr, k) / float(k)


def _rolling_std(arr: np.ndarray, k: int) -> np.ndarray:
    s1 = _rolling_sum(arr, k)
    s2 = _rolling_sum(arr * arr, k)
    var = np.maximum(s2 / float(k) - (s1 / float(k)) ** 2, 0.0)
    return np.sqrt(var)


def _rolling_mean_warmup(arr: np.ndarray, k: int, min_periods: int) -> np.ndarray:
    n = len(arr)
    out = _rolling_mean(arr, k)
    if n >= min_periods:
        hi = min(k - 1, n)
        if hi > min_periods - 1:
            cs = np.empty(hi + 1, dtype=np.float64)
            cs[0] = 0.0
            np.cumsum(arr[:hi], out=cs[1:])
            cnts = np.arange(min_periods, hi + 1, dtype=np.float64)
            out[min_periods - 1 : hi] = cs[min_periods : hi + 1] / cnts
    return out


def _rolling_std_warmup(arr: np.ndarray, k: int, min_periods: int) -> np.ndarray:
    n = len(arr)
    out = _rolling_std(arr, k)
    if n >= min_periods:
        hi = min(k - 1, n)
        if hi > min_periods - 1:
            cs1 = np.empty(hi + 1, dtype=np.float64)
            cs2 = np.empty(hi + 1, dtype=np.float64)
            cs1[0] = 0.0
            cs2[0] = 0.0
            np.cumsum(arr[:hi], out=cs1[1:])
            np.cumsum(arr[:hi] * arr[:hi], out=cs2[1:])
            cnts = np.arange(min_periods, hi + 1, dtype=np.float64)
            m1 = cs1[min_periods : hi + 1] / cnts
            m2 = cs2[min_periods : hi + 1] / cnts
            out[min_periods - 1 : hi] = np.sqrt(np.maximum(m2 - m1 * m1, 0.0))
    return out


def _compute_savgol_kalman_arrays(close_arr: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Causal mirror-antisymmetric SavGol velocity/accel z-scores & Kalman deviation z-score."""
    n = len(close_arr)
    vel_z = np.full(n, np.nan, dtype=np.float64)
    acc_z = np.full(n, np.nan, dtype=np.float64)
    kal_z = np.full(n, np.nan, dtype=np.float64)
    if n < 15:
        return vel_z, acc_z, kal_z

    c = np.maximum(np.asarray(close_arr, dtype=np.float64), 1e-9)
    inst_v = np.zeros(n, dtype=np.float64)
    inst_a = np.zeros(n, dtype=np.float64)
    inst_v[4:] = ((2.0 * (c[4:] - c[:-4]) + (c[3:-1] - c[1:-3])) / 10.0) / c[2:-2] * 10000.0
    d0 = c[:-4] - c[2:-2]
    d1 = c[1:-3] - c[2:-2]
    d3 = c[3:-1] - c[2:-2]
    d4 = c[4:] - c[2:-2]
    inst_a[4:] = ((2.0 * (d4 + d0) - (d3 + d1)) / 7.0) / c[2:-2] * 10000.0

    sd_v = _rolling_std_warmup(inst_v, 60, min_periods=10)
    sd_a = _rolling_std_warmup(inst_a, 60, min_periods=10)
    vel_z = np.where(np.isfinite(sd_v), np.clip(inst_v / np.maximum(sd_v, 0.05), -8.0, 8.0), np.nan)
    acc_z = np.where(np.isfinite(sd_a), np.clip(inst_a / np.maximum(sd_a, 0.01), -8.0, 8.0), np.nan)

    diffs = np.abs(np.diff(c, prepend=c[0])) / c * 10000.0
    atr_bps = _rolling_mean_warmup(diffs, 20, min_periods=5)
    ema_fast = _ema(c, 7)
    kal_z = np.where(
        np.isfinite(atr_bps),
        np.clip(((c - ema_fast) / c * 10000.0) / np.maximum(atr_bps, 0.05), -8.0, 8.0),
        np.nan,
    )
    return vel_z, acc_z, kal_z


def _ema(arr: np.ndarray, span: int) -> np.ndarray:
    n = len(arr)
    out = np.empty(n, dtype=np.float64)
    if n == 0:
        return out
    alpha = 2.0 / (float(span) + 1.0)
    one_a = 1.0 - alpha
    out[0] = arr[0]
    for i in range(1, n):
        out[i] = alpha * arr[i] + one_a * out[i - 1]
    return out


def _wilder_rsi(delta: np.ndarray, period: int) -> np.ndarray:
    n = len(delta)
    if n == 0:
        return np.empty(0, dtype=np.float64)
    alpha = 1.0 / float(period)
    one_a = 1.0 - alpha
    up = np.maximum(delta, 0.0)
    dn = np.maximum(-delta, 0.0)
    e_up = np.empty(n, dtype=np.float64)
    e_dn = np.empty(n, dtype=np.float64)
    e_up[0] = up[0]
    e_dn[0] = dn[0]
    for i in range(1, n):
        e_up[i] = alpha * up[i] + one_a * e_up[i - 1]
        e_dn[i] = alpha * dn[i] + one_a * e_dn[i - 1]
    denom = e_up + e_dn
    return np.where(denom <= 1e-12, 50.0, 100.0 * e_up / np.maximum(denom, 1e-12))


def _rolling_channel_pos(h: np.ndarray, l: np.ndarray, c: np.ndarray, k: int) -> np.ndarray:
    n = len(c)
    out = np.full(n, 0.5, dtype=np.float64)
    if n < k:
        for i in range(n):
            lo = float(np.min(l[: i + 1]))
            hi = float(np.max(h[: i + 1]))
            if hi > lo:
                out[i] = (c[i] - lo) / (hi - lo)
        return out
    for i in range(k - 1, n):
        lo = float(np.min(l[i - k + 1 : i + 1]))
        hi = float(np.max(h[i - k + 1 : i + 1]))
        if hi > lo:
            out[i] = (c[i] - lo) / (hi - lo)
    return out


def _extract_macro_field(macro: Dict[str, Any], *keys: str) -> Optional[float]:
    for k in keys:
        if k in macro and macro[k] is not None:
            try:
                v = float(macro[k])
                if math.isfinite(v):
                    return v
            except (TypeError, ValueError):
                pass
    return None


SEQ_MIRROR_SIGNS = np.array([-1.0, -1.0, -1.0, 1.0, -1.0], dtype=np.float32)


def _compute_causal_day_extrema(ts: np.ndarray, h: np.ndarray, l: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Strictly causal running UTC-day High & Low extrema up to each bar index."""
    n = len(ts)
    day_ids = ts // 86400
    day_high = np.empty(n, dtype=np.float64)
    day_low = np.empty(n, dtype=np.float64)
    cur_d = -1
    dh = -1e18
    dl = 1e18
    for i in range(n):
        d = int(day_ids[i])
        if d != cur_d:
            cur_d = d
            dh = float(h[i])
            dl = float(l[i])
        else:
            if h[i] > dh:
                dh = float(h[i])
            if l[i] < dl:
                dl = float(l[i])
        day_high[i] = dh
        day_low[i] = dl
    return day_high, day_low


def compute_seq_tensor_batch(
    ts: np.ndarray,
    o: np.ndarray,
    h: np.ndarray,
    l: np.ndarray,
    c: np.ndarray,
    dt: int,
    win: int = 24,
) -> np.ndarray:
    """
    Vectorized strictly-causal `(N, win, 5)` float32 bar-trajectory tensor matching `HybridSeqResMLPNet`:
    channels `[ret/atr20, body_signed/atr20, wick_asym, rng/atr20, close_pos_centered]`.
    """
    n = len(c)
    seq = np.zeros((n, win, 5), dtype=np.float32)
    if n < win:
        return seq

    ts = np.asarray(ts, dtype=np.int64)
    o = np.maximum(np.asarray(o, dtype=np.float64), 1e-9)
    h = np.asarray(h, dtype=np.float64)
    l = np.asarray(l, dtype=np.float64)
    c = np.maximum(np.asarray(c, dtype=np.float64), 1e-9)

    prev_c = np.empty(n, dtype=np.float64)
    prev_c[0] = o[0]
    prev_c[1:] = c[:-1]
    prev_c = np.maximum(prev_c, 1e-9)
    dt_prev = np.empty(n, dtype=np.int64)
    dt_prev[0] = dt
    dt_prev[1:] = np.diff(ts)
    is_contig = dt_prev == dt

    ret_close = (c - prev_c) / prev_c * 10000.0
    body_signed = (c - o) / o * 10000.0
    ret = np.where(is_contig, ret_close, body_signed)
    rng = np.maximum(h - l, 0.0) / prev_c * 10000.0
    uwick = np.maximum(h - np.maximum(o, c), 0.0) / prev_c * 10000.0
    lwick = np.maximum(np.minimum(o, c) - l, 0.0) / prev_c * 10000.0
    eps_rng = np.maximum(rng, 0.05)
    wick_asym = (lwick - uwick) / eps_rng
    atr20 = _rolling_mean(rng, 20)
    eps_atr20 = np.maximum(np.where(np.isfinite(atr20), atr20, 0.5), 0.05)
    span_hl = h - l
    close_pos_c = np.where(span_hl > 1e-12, np.clip((c - l) / np.maximum(span_hl, 1e-12), 0.0, 1.0) - 0.5, 0.0)

    raw = np.column_stack([ret, body_signed, wick_asym, rng, close_pos_c]).astype(np.float32)
    w_view = np.lib.stride_tricks.sliding_window_view(raw, win, axis=0).transpose(0, 2, 1).copy()
    ea = eps_atr20[win - 1 :].astype(np.float32)
    w_view[:, :, 0] = np.clip(w_view[:, :, 0] / ea[:, None], -6.0, 6.0)
    w_view[:, :, 1] = np.clip(w_view[:, :, 1] / ea[:, None], -6.0, 6.0)
    w_view[:, :, 3] = np.clip(w_view[:, :, 3] / ea[:, None], 0.0, 8.0)
    seq[win - 1 :] = np.nan_to_num(w_view, nan=0.0)
    return seq


def compute_seq_tensor_latest(
    candles: Sequence[Dict[str, Any]], interval: str, win: int = 24
) -> Optional[np.ndarray]:
    """O(win) extraction of the final causal `(win, 5)` bar-trajectory tensor matching `compute_seq_tensor_batch[-1]`."""
    canon = normalize_interval(interval)
    if canon is None or not candles or len(candles) < win:
        return None
    dt = INTERVAL_SECONDS[canon]
    ordered = sorted(candles, key=lambda row: int(row.get("openTime", row.get("open_time", 0))))
    tail = ordered[-(win + 2) :]
    ts = np.array([int(r.get("openTime", r.get("open_time", 0))) for r in tail], dtype=np.int64)
    o = np.maximum(np.array([float(r.get("open", 0.0)) for r in tail], dtype=np.float64), 1e-9)
    h = np.array([float(r.get("high", 0.0)) for r in tail], dtype=np.float64)
    l = np.array([float(r.get("low", 0.0)) for r in tail], dtype=np.float64)
    c = np.maximum(np.array([float(r.get("close", 0.0)) for r in tail], dtype=np.float64), 1e-9)
    if np.any(~np.isfinite(o)) or np.any(~np.isfinite(c)) or np.any(c <= 0):
        return None
    return compute_seq_tensor_batch(ts, o, h, l, c, dt, win=win)[-1]


def compute_features_batch(
    ts: np.ndarray,
    o: np.ndarray,
    h: np.ndarray,
    l: np.ndarray,
    c: np.ndarray,
    v: np.ndarray,
    dt: int,
    s5_ts: Optional[np.ndarray] = None,
    s5_o: Optional[np.ndarray] = None,
    s5_c: Optional[np.ndarray] = None,
    only_last: bool = False,
    basket_arrays: Optional[Tuple[np.ndarray, ...]] = None,
    usd_sign: float = 0.0,
    s5_h: Optional[np.ndarray] = None,
    s5_l: Optional[np.ndarray] = None,
    peer_arrays: Optional[Tuple[np.ndarray, np.ndarray, np.ndarray]] = None,
    day_anchors: Optional[Tuple[np.ndarray, np.ndarray]] = None,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Computes the exact (N, len(ALL_FEATURES)) feature matrix and valid_history boolean mask
    strictly causally over ascending candles of a single asset.

    When `only_last=True`, evaluates micro_features only for index `n - 1` (fast live path)
    while retaining identical numerical output on row `-1` as batch mode.
    """
    n = len(c)
    if n < 25:
        return np.empty((0, len(ALL_FEATURES)), dtype=np.float64), np.zeros(0, dtype=bool)

    ts = np.asarray(ts, dtype=np.int64)
    o = np.maximum(np.asarray(o, dtype=np.float64), 1e-9)
    h = np.asarray(h, dtype=np.float64)
    l = np.asarray(l, dtype=np.float64)
    c = np.maximum(np.asarray(c, dtype=np.float64), 1e-9)
    v = np.maximum(np.asarray(v, dtype=np.float64), 0.0)

    prev_c = np.empty(n, dtype=np.float64)
    prev_c[0] = o[0]
    prev_c[1:] = c[:-1]

    dt_prev = np.empty(n, dtype=np.int64)
    dt_prev[0] = dt
    dt_prev[1:] = np.diff(ts)
    is_contig = dt_prev == dt

    ret_close = (c - prev_c) / prev_c * 10000.0
    body_signed = (c - o) / o * 10000.0
    ret = np.where(is_contig, ret_close, body_signed)
    body = np.abs(body_signed)
    rng = np.maximum(h - l, 0.0) / prev_c * 10000.0
    uwick = np.maximum(h - np.maximum(o, c), 0.0) / prev_c * 10000.0
    lwick = np.maximum(np.minimum(o, c) - l, 0.0) / prev_c * 10000.0

    def lag(arr: np.ndarray, k: int) -> np.ndarray:
        out = np.full(n, np.nan, dtype=np.float64)
        if n > k:
            out[k:] = arr[:-k]
        return out

    atr5 = _rolling_mean(rng, 5)
    atr14 = _rolling_mean(rng, 14)
    atr20 = _rolling_mean(rng, 20)
    std5 = _rolling_std(ret, 5)
    std20 = _rolling_std(ret, 20)

    is_tie = (np.abs(ret) < 1e-9).astype(np.float64)
    tie_rate5 = _rolling_mean(is_tie, 5)
    tie_rate20 = _rolling_mean(is_tie, 20)
    zero_rng_rate10 = _rolling_mean((rng < 1e-9).astype(np.float64), 10)

    sign = np.sign(body_signed)
    streak = np.zeros(n, dtype=np.float64)
    cur_s = 0.0
    for i in range(n):
        if sign[i] == 0.0:
            cur_s = 0.0
        elif (cur_s > 0 and sign[i] > 0) or (cur_s < 0 and sign[i] < 0):
            cur_s += sign[i]
        else:
            cur_s = sign[i]
        streak[i] = cur_s

    up_score = np.where(body_signed > 0, 1.0, np.where(body_signed < 0, 0.0, 0.5))
    up_frac10 = _rolling_mean(up_score, 10)
    up_frac20 = _rolling_mean(up_score, 20)

    ema9 = _ema(c, 9)
    ema21 = _ema(c, 21)
    ema50 = _ema(c, 50)
    sma20 = _rolling_mean(c, 20)
    pstd20 = _rolling_std(c, 20)
    bb_z20 = (c - sma20) / np.maximum(pstd20, c * 1e-7)

    donchian_pos20 = _rolling_channel_pos(h, l, c, 20)
    m5_close_pos = _rolling_channel_pos(h, l, c, 5)
    m15_close_pos = _rolling_channel_pos(h, l, c, 15)

    rsi7 = _wilder_rsi(ret, 7)
    rsi14 = _wilder_rsi(ret, 14)

    vol_ma20 = _rolling_mean(v, 20)
    eps_rng = np.maximum(rng, 0.05)
    eps_atr20 = np.maximum(atr20, 0.05)
    eps_std20 = np.maximum(std20, 0.05)

    r1 = lag(ret, 1)
    r2 = lag(ret, 2)
    r3 = lag(ret, 3)
    sum_r2 = _rolling_sum(ret, 2)
    sum_r3 = _rolling_sum(ret, 3)
    sum_r5 = _rolling_sum(ret, 5)
    sum_r8 = _rolling_sum(ret, 8)
    sum_r12 = _rolling_sum(ret, 12)
    sum_r20 = _rolling_sum(ret, 20)
    sum_r40 = _rolling_sum(ret, 40)

    span_hl = h - l
    close_pos = np.where(span_hl > 1e-12, np.clip((c - l) / np.maximum(span_hl, 1e-12), 0.0, 1.0), 0.5)
    prev_close_pos = lag(close_pos, 1)
    hr = ((ts // 3600) % 24).astype(np.float64)

    # Strictly causal regime microstructure indicators (symmetric/invariant under P -> -P)
    nz_ret = np.abs(ret) > 1e-9
    same_prev_nz = nz_ret[:-1] & nz_ret[1:] & is_contig[1:]
    rev_flag = np.zeros(n, dtype=np.float64)
    valid_rev = np.zeros(n, dtype=np.float64)
    rev_flag[1:] = np.where(same_prev_nz & ((ret[1:] * ret[:-1]) < 0.0), 1.0, 0.0)
    valid_rev[1:] = np.where(same_prev_nz, 1.0, 0.0)
    rev_rate12 = _rolling_mean(rev_flag, 12) / np.maximum(_rolling_mean(valid_rev, 12), 1e-6)
    rev_rate24 = _rolling_mean(rev_flag, 24) / np.maximum(_rolling_mean(valid_rev, 24), 1e-6)

    prod1 = np.zeros(n, dtype=np.float64)
    prod1[1:] = np.where(is_contig[1:], ret[1:] * ret[:-1], 0.0)
    std24 = _rolling_std(ret, 24)
    autocorr1_24 = np.clip(_rolling_mean(prod1, 24) / np.maximum(std24 * std24, 1e-4), -1.0, 1.0)

    cs_ret = np.cumsum(np.insert(np.where(np.isfinite(ret), ret, 0.0), 0, 0.0))
    s5_sum = np.zeros(n, dtype=np.float64)
    if n >= 5:
        s5_sum[4:] = cs_ret[5:] - cs_ret[:-5]
    s12_sum = np.zeros(n, dtype=np.float64)
    if n >= 12:
        s12_sum[11:] = cs_ret[12:] - cs_ret[:-12]
    vr5_20 = (_rolling_std(s5_sum, 24) ** 2) / np.maximum(5.0 * (std24 ** 2), 1e-4)
    std48 = _rolling_std(ret, 48)
    vr12_48 = (_rolling_std(s12_sum, 48) ** 2) / np.maximum(12.0 * (std48 ** 2), 1e-4)
    med_abs_r12 = _rolling_mean(body, 12)

    abs_gap = np.abs(ret_close)
    jump_max5 = abs_gap.copy()
    for k_j in range(1, min(5, n)):
        jump_max5[k_j:] = np.maximum(jump_max5[k_j:], abs_gap[:-k_j])

    # Cross-pair USD basket features (NaN when macro_context / peer basket unavailable)
    usd_idx_1m = np.full(n, np.nan, dtype=np.float64)
    usd_idx_5m = np.full(n, np.nan, dtype=np.float64)
    basket_sync_f = np.full(n, np.nan, dtype=np.float64)
    resid_1m = np.full(n, np.nan, dtype=np.float64)
    resid_5m = np.full(n, np.nan, dtype=np.float64)
    usd_idx_5s = np.full(n, np.nan, dtype=np.float64)
    usd_idx_15s = np.full(n, np.nan, dtype=np.float64)
    usd_idx_30s = np.full(n, np.nan, dtype=np.float64)
    resid_5s = np.full(n, np.nan, dtype=np.float64)
    resid_15s = np.full(n, np.nan, dtype=np.float64)
    resid_30s = np.full(n, np.nan, dtype=np.float64)
    basket_sync_5s = np.full(n, np.nan, dtype=np.float64)

    def _lagged_pair_bps(k_bars: int, target_sec: int) -> np.ndarray:
        out = np.full(n, np.nan, dtype=np.float64)
        if n > k_bars:
            dt_ok = (ts[k_bars:] - ts[:-k_bars]) <= int(max(dt, target_sec) * 1.6)
            raw_m = (c[k_bars:] - c[:-k_bars]) / np.maximum(c[:-k_bars], 1e-9) * 10000.0
            out[k_bars:] = np.where(dt_ok, raw_m, np.nan)
        return out

    if basket_arrays is not None and abs(usd_sign) > 0.5:
        dxy_1m_arr = np.asarray(basket_arrays[0], dtype=np.float64)
        dxy_5m_arr = np.asarray(basket_arrays[1], dtype=np.float64)
        bsync_arr = np.asarray(basket_arrays[2], dtype=np.float64)
        valid_b = np.isfinite(dxy_1m_arr) & np.isfinite(dxy_5m_arr) & np.isfinite(bsync_arr) & (bsync_arr > 0.01)

        bars_1m = max(1, int(round(60.0 / max(1, dt))))
        bars_5m = max(1, int(round(300.0 / max(1, dt))))
        pair_1m = _lagged_pair_bps(bars_1m, 60)
        pair_5m = _lagged_pair_bps(bars_5m, 300)

        u1 = np.where(valid_b, np.clip(dxy_1m_arr, -50.0, 50.0) * usd_sign, np.nan)
        u5 = np.where(valid_b, np.clip(dxy_5m_arr, -50.0, 50.0) * usd_sign, np.nan)
        bs = np.where(valid_b, np.clip(bsync_arr, 0.0, 1.0), np.nan)
        usd_idx_1m = u1
        usd_idx_5m = u5
        basket_sync_f = bs
        resid_1m = np.where(valid_b & np.isfinite(pair_1m), np.clip(pair_1m - u1, -50.0, 50.0), np.nan)
        resid_5m = np.where(valid_b & np.isfinite(pair_5m), np.clip(pair_5m - u5, -50.0, 50.0), np.nan)

        if len(basket_arrays) >= 7:
            dxy_5s_arr = np.asarray(basket_arrays[3], dtype=np.float64)
            dxy_15s_arr = np.asarray(basket_arrays[4], dtype=np.float64)
            dxy_30s_arr = np.asarray(basket_arrays[5], dtype=np.float64)
            bsync5_arr = np.asarray(basket_arrays[6], dtype=np.float64)
            valid_b5 = np.isfinite(dxy_5s_arr) & np.isfinite(bsync5_arr) & (bsync5_arr > 0.01)
            usd_idx_5s = np.where(valid_b5, np.clip(dxy_5s_arr, -50.0, 50.0) * usd_sign, np.nan)
            usd_idx_15s = np.where(
                valid_b5 & np.isfinite(dxy_15s_arr), np.clip(dxy_15s_arr, -50.0, 50.0) * usd_sign, np.nan
            )
            usd_idx_30s = np.where(
                valid_b5 & np.isfinite(dxy_30s_arr), np.clip(dxy_30s_arr, -50.0, 50.0) * usd_sign, np.nan
            )
            basket_sync_5s = np.where(valid_b5, np.clip(bsync5_arr, 0.0, 1.0), np.nan)

    sg_vel_z = np.full(n, np.nan, dtype=np.float64)
    sg_acc_z = np.full(n, np.nan, dtype=np.float64)
    kal_dev_z = np.full(n, np.nan, dtype=np.float64)
    pair_5s = _lagged_pair_bps(1, 5) if dt == 5 else np.full(n, np.nan, dtype=np.float64)
    pair_15s = _lagged_pair_bps(3, 15) if dt == 5 else np.full(n, np.nan, dtype=np.float64)
    pair_30s = _lagged_pair_bps(6, 30) if dt == 5 else np.full(n, np.nan, dtype=np.float64)
    if dt == 5:
        sg_vel_z, sg_acc_z, kal_dev_z = _compute_savgol_kalman_arrays(c)

    micro_last_r = np.full(n, np.nan, dtype=np.float64)
    micro_last2_r = np.full(n, np.nan, dtype=np.float64)
    micro_first_half_r = np.full(n, np.nan, dtype=np.float64)
    micro_second_half_r = np.full(n, np.nan, dtype=np.float64)
    micro_late_share = np.full(n, np.nan, dtype=np.float64)
    micro_path_eff = np.full(n, np.nan, dtype=np.float64)
    micro_flips = np.full(n, np.nan, dtype=np.float64)
    micro_last5_cpos = np.full(n, np.nan, dtype=np.float64)
    micro_last5_wick = np.full(n, np.nan, dtype=np.float64)

    if dt > 5 and s5_ts is not None and s5_o is not None and s5_c is not None and len(s5_ts) >= 2:
        st = np.asarray(s5_ts, dtype=np.int64)
        so = np.maximum(np.asarray(s5_o, dtype=np.float64), 1e-9)
        sc = np.maximum(np.asarray(s5_c, dtype=np.float64), 1e-9)
        sh = np.asarray(s5_h, dtype=np.float64) if s5_h is not None else None
        sl = np.asarray(s5_l, dtype=np.float64) if s5_l is not None else None
        sr = (sc - so) / so * 10000.0
        s5_vz, s5_az, s5_kz = _compute_savgol_kalman_arrays(sc)
        m_expected = dt // 5
        idx_range = [n - 1] if only_last else range(20, n)
        ends = np.searchsorted(st, ts + dt, side="left")
        starts = np.searchsorted(st, ts, side="left")
        for i in idx_range:
            a_i, b_i = int(starts[i]), int(ends[i])
            cnt = b_i - a_i
            if cnt >= max(2, m_expected // 2):
                # Reject bogus stub streams whose step doesn't match 5s ticks
                if cnt >= 2 and np.median(np.diff(st[a_i:b_i])) > 7:
                    continue
                seg = sr[a_i:b_i]
                micro_last_r[i] = seg[-1]
                micro_last2_r[i] = float(np.sum(seg[-min(2, cnt) :]))
                half = cnt // 2
                fh = float(np.sum(seg[:half]))
                sh_val = float(np.sum(seg[half:]))
                micro_first_half_r[i] = fh
                micro_second_half_r[i] = sh_val
                atr_val = atr20[i] if np.isfinite(atr20[i]) else np.nanmean(rng[max(0, i - 19) : i + 1])
                micro_late_share[i] = (sh_val - fh) / max(float(atr_val), 0.05)
                abs_s = float(np.sum(np.abs(seg)))
                micro_path_eff[i] = abs(float(np.sum(seg))) / max(abs_s, 0.05)
                if cnt >= 3:
                    nz = np.sign(seg)
                    flips = int(np.sum((nz[1:] * nz[:-1]) < 0))
                    micro_flips[i] = float(flips) / float(cnt - 1)

                last_pos = b_i - 1
                sg_vel_z[i] = s5_vz[last_pos]
                sg_acc_z[i] = s5_az[last_pos]
                kal_dev_z[i] = s5_kz[last_pos]

                if last_pos >= 1 and (st[last_pos] - st[last_pos - 1]) <= 8:
                    pair_5s[i] = (sc[last_pos] - sc[last_pos - 1]) / sc[last_pos - 1] * 10000.0
                if last_pos >= 3 and (st[last_pos] - st[last_pos - 3]) <= 24:
                    pair_15s[i] = (sc[last_pos] - sc[last_pos - 3]) / sc[last_pos - 3] * 10000.0
                if last_pos >= 6 and (st[last_pos] - st[last_pos - 6]) <= 48:
                    pair_30s[i] = (sc[last_pos] - sc[last_pos - 6]) / sc[last_pos - 6] * 10000.0

                if sh is not None and sl is not None:
                    rng5 = float(sh[last_pos] - sl[last_pos])
                    if rng5 > 1e-12:
                        c5 = float(sc[last_pos])
                        o5 = float(so[last_pos])
                        h5 = float(sh[last_pos])
                        l5 = float(sl[last_pos])
                        micro_last5_cpos[i] = (c5 - l5) / rng5 - 0.5
                        micro_last5_wick[i] = ((min(o5, c5) - l5) - (h5 - max(o5, c5))) / rng5
                    else:
                        micro_last5_cpos[i] = 0.0
                        micro_last5_wick[i] = 0.0

    resid_5s = np.where(np.isfinite(usd_idx_5s) & np.isfinite(pair_5s), np.clip(pair_5s - usd_idx_5s, -50.0, 50.0), np.nan)
    resid_15s = np.where(np.isfinite(usd_idx_15s) & np.isfinite(pair_15s), np.clip(pair_15s - usd_idx_15s, -50.0, 50.0), np.nan)
    resid_30s = np.where(np.isfinite(usd_idx_30s) & np.isfinite(pair_30s), np.clip(pair_30s - usd_idx_30s, -50.0, 50.0), np.nan)

    ema9_lag3 = lag(ema9, 3)

    # Higher-horizon causal context & Kaufman efficiency ratios (vectorized, zero look-ahead)
    z_s60 = _rolling_sum(ret, 60) / (eps_std20 * np.sqrt(60.0))
    z_s120 = _rolling_sum(ret, 120) / (eps_std20 * np.sqrt(120.0))
    ema120 = _ema(c, 120)
    dist_ema120 = ((c - ema120) / np.maximum(ema120, 1e-9) * 10000.0) / eps_atr20
    ch60 = _rolling_channel_pos(h, l, c, 60)
    ch120 = _rolling_channel_pos(h, l, c, 120)
    abs_ret = np.abs(ret)
    er20 = np.abs(_rolling_sum(ret, 20)) / np.maximum(_rolling_sum(abs_ret, 20), 0.05)
    er60 = np.abs(_rolling_sum(ret, 60)) / np.maximum(_rolling_sum(abs_ret, 60), 0.05)
    ema5 = _ema(c, 5)
    ema15 = _ema(c, 15)
    ema5_lag5 = lag(ema5, 5)
    ema15_lag15 = lag(ema15, 15)
    m5_slope_z = ((ema5 - ema5_lag5) / np.maximum(ema5, 1e-9) * 10000.0) / eps_atr20
    m15_slope_z = ((ema15 - ema15_lag15) / np.maximum(ema15, 1e-9) * 10000.0) / eps_atr20

    micro_last_z = micro_last_r / eps_atr20
    micro_last2_z = micro_last2_r / eps_atr20
    micro_sec_half_z = micro_second_half_r / eps_atr20

    # Universal regime / structural awareness features (pair-agnostic & exact mirror-consistent)
    wick_asym = (lwick - uwick) / eps_rng
    sum_r4 = _rolling_sum(ret, 4)
    rng_sum4 = _rolling_sum(rng, 4)
    tick_churn = np.minimum(
        np.where(body > 0.02, rng / np.maximum(body, 0.02), np.where(rng > 0.02, 6.0, 1.0)),
        6.0,
    )
    tick_eff = np.clip(np.abs(sum_r4) / np.maximum(rng_sum4, 0.05), 0.0, 1.0)
    signed_tick_thrust = (body_signed / eps_rng) * (rng / eps_atr20)
    wick_rej_at_edge = wick_asym * (np.abs(donchian_pos20 - 0.5) * 2.0)
    htf_ch_288 = _rolling_channel_pos(h, l, c, 288)
    ext_vs_htf = np.where(np.isfinite(z_s60), np.clip(bb_z20 * np.tanh(z_s60), -5.0, 5.0), np.nan)
    imp_eff_dir = (sum_r4 / eps_atr20) * er20
    dxy_sync_move = np.where(np.isfinite(usd_idx_1m), np.tanh(usd_idx_1m * (ret / eps_atr20) * 0.25), np.nan)

    # Multi-pair LOO USD basket + cross-pair dispersion + causal Day High/Low liquidity + universal shock/coil ratios
    p_usd_1m = np.full(n, np.nan, dtype=np.float64)
    p_usd_5m = np.full(n, np.nan, dtype=np.float64)
    p_disp_1m = np.full(n, np.nan, dtype=np.float64)
    if peer_arrays is not None:
        raw_p1 = np.asarray(peer_arrays[0], dtype=np.float64)
        raw_p5 = np.asarray(peer_arrays[1], dtype=np.float64)
        raw_disp = np.asarray(peer_arrays[2], dtype=np.float64)
        if abs(usd_sign) > 0.5:
            p_usd_1m = np.where(np.isfinite(raw_p1), np.clip(raw_p1, -50.0, 50.0) * usd_sign, np.nan)
            p_usd_5m = np.where(np.isfinite(raw_p5), np.clip(raw_p5, -80.0, 80.0) * usd_sign, np.nan)
        p_disp_1m = np.where(np.isfinite(raw_disp), np.clip(raw_disp, 0.0, 50.0), np.nan)
    elif np.any(np.isfinite(usd_idx_1m)):
        p_usd_1m = usd_idx_1m
        p_usd_5m = usd_idx_5m

    if day_anchors is not None:
        day_high = np.asarray(day_anchors[0], dtype=np.float64)
        day_low = np.asarray(day_anchors[1], dtype=np.float64)
    else:
        day_high, day_low = _compute_causal_day_extrema(ts, h, l)
    day_span = np.maximum(day_high - day_low, 0.0)
    day_pos = np.where(day_span > 1e-12, np.clip((c - day_low) / np.maximum(day_span, 1e-12), 0.0, 1.0), 0.5)
    day_wick_rej = wick_asym * (np.abs(day_pos - 0.5) * 2.0)

    rng_ma90 = _rolling_mean(rng, 90)
    vol_shock_5_120 = np.where(np.isfinite(rng_ma90), np.clip(atr5 / np.maximum(rng_ma90, 0.05), 0.0, 8.0), np.nan)
    std60 = _rolling_std(ret, 60)
    vol_coil_20_60 = np.where(np.isfinite(std60), np.clip(std20 / np.maximum(std60, 0.05), 0.0, 5.0), np.nan)
    body_eff_20 = _rolling_mean(body, 20) / eps_atr20

    cols = [
        ret,
        body_signed,
        r1,
        r2,
        r3,
        ret - r1,
        sum_r2,
        sum_r3,
        sum_r5,
        sum_r8,
        sum_r12,
        sum_r20,
        sum_r40,
        ret / eps_std20,
        body_signed / eps_std20,
        sum_r3 / eps_std20,
        sum_r5 / eps_std20,
        sum_r12 / eps_std20,
        sum_r20 / eps_std20,
        body,
        rng,
        body / eps_rng,
        uwick / eps_rng,
        lwick / eps_rng,
        (lwick - uwick) / eps_rng,
        close_pos,
        prev_close_pos,
        m5_close_pos,
        m15_close_pos,
        atr5,
        atr14,
        atr20,
        atr5 / eps_atr20,
        rng / eps_atr20,
        std5,
        std20,
        std5 / eps_std20,
        tie_rate5,
        tie_rate20,
        zero_rng_rate10,
        streak,
        up_frac10,
        up_frac20,
        ((c - ema9) / np.maximum(ema9, 1e-9) * 10000.0) / eps_atr20,
        ((c - ema21) / np.maximum(ema21, 1e-9) * 10000.0) / eps_atr20,
        ((c - ema50) / np.maximum(ema50, 1e-9) * 10000.0) / eps_atr20,
        ((ema9 - ema9_lag3) / np.maximum(ema9, 1e-9) * 10000.0) / eps_atr20,
        bb_z20,
        donchian_pos20,
        rsi7,
        rsi14,
        v / np.maximum(vol_ma20, 1.0),
        np.sin(2.0 * np.pi * hr / 24.0),
        np.cos(2.0 * np.pi * hr / 24.0),
        rev_rate12,
        rev_rate24,
        autocorr1_24,
        vr5_20,
        vr12_48,
        med_abs_r12,
        jump_max5,
        usd_idx_1m,
        usd_idx_5m,
        basket_sync_f,
        resid_1m,
        resid_5m,
        usd_idx_5s,
        usd_idx_15s,
        usd_idx_30s,
        resid_5s,
        resid_15s,
        resid_30s,
        basket_sync_5s,
        sg_vel_z,
        sg_acc_z,
        kal_dev_z,
        z_s60,
        z_s120,
        dist_ema120,
        ch60,
        ch120,
        er20,
        er60,
        m5_slope_z,
        m15_slope_z,
        tick_churn,
        tick_eff,
        signed_tick_thrust,
        wick_rej_at_edge,
        htf_ch_288,
        ext_vs_htf,
        imp_eff_dir,
        dxy_sync_move,
        p_usd_1m,
        p_usd_5m,
        p_disp_1m,
        day_pos,
        day_wick_rej,
        vol_shock_5_120,
        vol_coil_20_60,
        body_eff_20,
        micro_last_r,
        micro_last2_r,
        micro_first_half_r,
        micro_second_half_r,
        micro_late_share,
        micro_path_eff,
        micro_flips,
        micro_last5_cpos,
        micro_last5_wick,
        micro_last_z,
        micro_last2_z,
        micro_sec_half_z,
    ]
    mat = np.column_stack(cols)

    # Require at least 45 bars of history cleanly; sum_r40 has first valid at idx 39
    valid_hist = np.zeros(n, dtype=bool)
    min_req = 45
    if n > min_req:
        valid_hist[min_req:] = (ts[min_req:] - ts[:-min_req]) <= dt * int(min_req * 1.45)

    return mat, valid_hist


def compute_features_latest(
    candles: Sequence[Dict[str, Any]],
    interval: str,
    micro_candles: Optional[Sequence[Dict[str, Any]]] = None,
    symbol: Optional[str] = None,
    macro_context: Optional[Dict[str, Any]] = None,
) -> Optional[np.ndarray]:
    """Extracts the final closed feature row (shape (len(ALL_FEATURES),)) from API candle dicts."""
    canon = normalize_interval(interval)
    if canon is None or not candles or len(candles) < 25:
        return None
    dt = INTERVAL_SECONDS[canon]

    ordered = sorted(candles, key=lambda row: int(row.get("openTime", row.get("open_time", 0))))
    ts = np.array([int(r.get("openTime", r.get("open_time", 0))) for r in ordered], dtype=np.int64)
    o = np.array([float(r.get("open", 0.0)) for r in ordered], dtype=np.float64)
    h = np.array([float(r.get("high", 0.0)) for r in ordered], dtype=np.float64)
    l = np.array([float(r.get("low", 0.0)) for r in ordered], dtype=np.float64)
    c = np.array([float(r.get("close", 0.0)) for r in ordered], dtype=np.float64)
    v = np.array([float(r.get("volume", 1.0)) for r in ordered], dtype=np.float64)

    if np.any(~np.isfinite(o)) or np.any(~np.isfinite(c)) or np.any(c <= 0):
        return None

    s5_ts = s5_o = s5_h = s5_l = s5_c = None
    if dt > 5 and micro_candles and len(micro_candles) >= 2:
        last_close_boundary = int(ts[-1]) + dt
        m_ord = sorted(
            (m for m in micro_candles if int(m.get("openTime", m.get("open_time", 0))) < last_close_boundary),
            key=lambda row: int(row.get("openTime", row.get("open_time", 0))),
        )
        if len(m_ord) >= 2:
            s5_ts = np.array([int(r.get("openTime", r.get("open_time", 0))) for r in m_ord], dtype=np.int64)
            s5_o = np.array([float(r.get("open", 0.0)) for r in m_ord], dtype=np.float64)
            s5_h = np.array([float(r.get("high", r.get("close", 0.0))) for r in m_ord], dtype=np.float64)
            s5_l = np.array([float(r.get("low", r.get("close", 0.0))) for r in m_ord], dtype=np.float64)
            s5_c = np.array([float(r.get("close", 0.0)) for r in m_ord], dtype=np.float64)

    basket_arrays = None
    peer_arrays = None
    day_anchors = None
    u_sign = usd_basket_sign(symbol)
    raw_m = (
        macro_context.get("MacroContext") or macro_context.get("macro_context") or macro_context
        if isinstance(macro_context, dict)
        else None
    )
    if isinstance(raw_m, dict):
        dh_m = _extract_macro_field(raw_m, "DayHigh", "day_high")
        dl_m = _extract_macro_field(raw_m, "DayLow", "day_low")
        if dh_m is not None and dl_m is not None and dh_m >= dl_m > 0.0:
            dh_arr, dl_arr = _compute_causal_day_extrema(ts, h, l)
            dh_arr[-1] = max(float(dh_arr[-1]), float(dh_m))
            dl_arr[-1] = min(float(dl_arr[-1]), float(dl_m))
            day_anchors = (dh_arr, dl_arr)

        if abs(u_sign) > 0.5:
            d1 = _extract_macro_field(raw_m, "DxyMomentum1mBps", "dxy_momentum_1m_bps")
            d5 = _extract_macro_field(raw_m, "DxyMomentum5mBps", "dxy_momentum_5m_bps")
            bs = _extract_macro_field(raw_m, "BasketSyncScore", "basket_sync_score")
            if d1 is not None and d5 is not None and bs is not None and bs > 0.01:
                n_c = len(c)
                a1 = np.full(n_c, np.nan, dtype=np.float64)
                a5 = np.full(n_c, np.nan, dtype=np.float64)
                ab = np.full(n_c, np.nan, dtype=np.float64)
                a1[-1] = d1
                a5[-1] = d5
                ab[-1] = bs
                pd1 = _extract_macro_field(raw_m, "PeerDxyMomentum1mBps", "peer_dxy_momentum_1m_bps")
                pd5 = _extract_macro_field(raw_m, "PeerDxyMomentum5mBps", "peer_dxy_momentum_5m_bps")
                disp1 = _extract_macro_field(raw_m, "BasketDispersion1mBps", "basket_dispersion_1m_bps")
                if pd1 is not None or disp1 is not None:
                    ap1 = np.full(n_c, np.nan, dtype=np.float64)
                    ap5 = np.full(n_c, np.nan, dtype=np.float64)
                    adisp = np.full(n_c, np.nan, dtype=np.float64)
                    ap1[-1] = pd1 if pd1 is not None else d1
                    ap5[-1] = pd5 if pd5 is not None else d5
                    adisp[-1] = disp1 if disp1 is not None else np.nan
                    peer_arrays = (ap1, ap5, adisp)

                d5s = _extract_macro_field(raw_m, "DxyMomentum5sBps", "dxy_momentum_5s_bps")
                d15s = _extract_macro_field(raw_m, "DxyMomentum15sBps", "dxy_momentum_15s_bps")
                d30s = _extract_macro_field(raw_m, "DxyMomentum30sBps", "dxy_momentum_30s_bps")
                bs5 = _extract_macro_field(raw_m, "BasketSync5sScore", "basket_sync_5s_score")
                if d5s is not None:
                    a5s = np.full(n_c, np.nan, dtype=np.float64)
                    a15s = np.full(n_c, np.nan, dtype=np.float64)
                    a30s = np.full(n_c, np.nan, dtype=np.float64)
                    ab5 = np.full(n_c, np.nan, dtype=np.float64)
                    a5s[-1] = d5s
                    a15s[-1] = d15s if d15s is not None else np.nan
                    a30s[-1] = d30s if d30s is not None else np.nan
                    ab5[-1] = bs5 if (bs5 is not None and bs5 > 0.01) else bs
                    basket_arrays = (a1, a5, ab, a5s, a15s, a30s, ab5)
                else:
                    basket_arrays = (a1, a5, ab)

    mat, _ = compute_features_batch(
        ts, o, h, l, c, v, dt,
        s5_ts=s5_ts, s5_o=s5_o, s5_c=s5_c,
        only_last=True,
        basket_arrays=basket_arrays,
        usd_sign=u_sign,
        s5_h=s5_h, s5_l=s5_l,
        peer_arrays=peer_arrays,
        day_anchors=day_anchors,
    )
    if len(mat) == 0:
        return None
    return mat[-1]


# ---------------------------------------------------------------------------
# Pure-NumPy Flat GBDT Serialization & Fast Evaluation (Zero Pickle / Sklearn)
# ---------------------------------------------------------------------------

def pack_hgb_for_npz(model: Any, prefix: str) -> Dict[str, np.ndarray]:
    """Packs sklearn HistGradientBoostingClassifier binary trees into flat 1D arrays."""
    baselines = np.array([float(model._baseline_prediction[0, 0])], dtype=np.float64)
    roots: List[int] = []
    f_idx: List[np.ndarray] = []
    thresh: List[np.ndarray] = []
    miss_left: List[np.ndarray] = []
    left_arr: List[np.ndarray] = []
    right_arr: List[np.ndarray] = []
    is_leaf_arr: List[np.ndarray] = []
    val_arr: List[np.ndarray] = []

    offset = 0
    for pred_list in model._predictors:
        nodes = pred_list[0].nodes
        cnt = len(nodes)
        roots.append(offset)
        f_idx.append(nodes["feature_idx"].astype(np.int32))
        thresh.append(nodes["num_threshold"].astype(np.float64))
        miss_left.append(nodes["missing_go_to_left"].astype(np.uint8))
        is_leaf = nodes["is_leaf"].astype(np.uint8)
        is_leaf_arr.append(is_leaf)
        left_arr.append(nodes["left"].astype(np.int32) + offset)
        right_arr.append(nodes["right"].astype(np.int32) + offset)
        val_arr.append(nodes["value"].astype(np.float64))
        offset += cnt

    return {
        f"{prefix}_baseline": baselines,
        f"{prefix}_roots": np.array(roots, dtype=np.int32),
        f"{prefix}_fidx": np.concatenate(f_idx),
        f"{prefix}_thresh": np.concatenate(thresh),
        f"{prefix}_mleft": np.concatenate(miss_left),
        f"{prefix}_left": np.concatenate(left_arr),
        f"{prefix}_right": np.concatenate(right_arr),
        f"{prefix}_leaf": np.concatenate(is_leaf_arr),
        f"{prefix}_val": np.concatenate(val_arr),
    }


def _sigmoid_clip(z: np.ndarray | float) -> np.ndarray | float:
    z_c = np.clip(z, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-z_c))


_FLAT_TREE_LIST_CACHE: Dict[Tuple[int, str], Tuple[float, List[int], List[int], List[float], List[int], List[int], List[int], List[int], List[float]]] = {}


def eval_hgb_flat_single(arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray) -> float:
    """Evaluates a packed GBDT binary classifier on a single 1D feature vector in ~0.05ms."""
    cache_key = (id(arrays), prefix)
    cached = _FLAT_TREE_LIST_CACHE.get(cache_key)
    if cached is None or len(_FLAT_TREE_LIST_CACHE) > 256:
        if len(_FLAT_TREE_LIST_CACHE) > 256:
            _FLAT_TREE_LIST_CACHE.clear()
        cached = (
            float(arrays[f"{prefix}_baseline"][0]),
            arrays[f"{prefix}_roots"].tolist(),
            arrays[f"{prefix}_fidx"].tolist(),
            arrays[f"{prefix}_thresh"].tolist(),
            arrays[f"{prefix}_mleft"].tolist(),
            arrays[f"{prefix}_left"].tolist(),
            arrays[f"{prefix}_right"].tolist(),
            arrays[f"{prefix}_leaf"].tolist(),
            arrays[f"{prefix}_val"].tolist(),
        )
        _FLAT_TREE_LIST_CACHE[cache_key] = cached

    raw, roots, fidx, thresh, mleft, left, right, leaf, val = cached
    xl = x.tolist() if hasattr(x, "tolist") else list(x)

    for cur in roots:
        while leaf[cur] == 0:
            v = xl[fidx[cur]]
            if v != v:  # NaN check without math.isnan lookup overhead
                cur = left[cur] if mleft[cur] else right[cur]
            elif v <= thresh[cur]:
                cur = left[cur]
            else:
                cur = right[cur]
        raw += val[cur]
    return float(_sigmoid_clip(raw))


def eval_hgb_flat_batch(arrays: Dict[str, np.ndarray], prefix: str, X: np.ndarray) -> np.ndarray:
    """Evaluates a packed GBDT binary classifier vectorized over (N, F)."""
    n = len(X)
    raw = np.full(n, float(arrays[f"{prefix}_baseline"][0]), dtype=np.float64)
    roots = arrays[f"{prefix}_roots"]
    fidx = arrays[f"{prefix}_fidx"]
    thresh = arrays[f"{prefix}_thresh"]
    mleft = arrays[f"{prefix}_mleft"]
    left = arrays[f"{prefix}_left"]
    right = arrays[f"{prefix}_right"]
    leaf = arrays[f"{prefix}_leaf"]
    val = arrays[f"{prefix}_val"]

    for root in roots:
        cur = np.full(n, int(root), dtype=np.int32)
        while True:
            is_lf = leaf[cur] != 0
            if np.all(is_lf):
                break
            active = ~is_lf
            ac = cur[active]
            fv = X[active, fidx[ac]]
            is_nan = np.isnan(fv)
            go_l = np.where(is_nan, mleft[ac] != 0, fv <= thresh[ac])
            cur[active] = np.where(go_l, left[ac], right[ac])
        raw += val[cur]
    return _sigmoid_clip(raw)


def _eval_lr(arrays: Dict[str, np.ndarray], prefix: str, X_core: np.ndarray) -> np.ndarray:
    meds = arrays[f"{prefix}_lr_meds"]
    mean = arrays[f"{prefix}_lr_mean"]
    scale = arrays[f"{prefix}_lr_scale"]
    coef = arrays[f"{prefix}_lr_coef"]
    intercept = float(arrays[f"{prefix}_lr_intercept"][0])

    x_imp = np.where(np.isfinite(X_core), X_core, meds)
    x_std = np.clip((x_imp - mean) / np.maximum(scale, 1e-9), -8.0, 8.0)
    z = x_std @ coef + intercept
    return _sigmoid_clip(z)


def _sigmoid60(z: np.ndarray | float) -> np.ndarray | float:
    return 1.0 / (1.0 + np.exp(-np.clip(z, -60.0, 60.0)))


def _layer_norm(x: np.ndarray, w: np.ndarray, b: np.ndarray, eps: float = 1e-5) -> np.ndarray:
    mean = np.mean(x, axis=-1, keepdims=True)
    var = np.mean((x - mean) ** 2, axis=-1, keepdims=True)
    return ((x - mean) / np.sqrt(var + eps)) * w + b


def _silu(x: np.ndarray) -> np.ndarray:
    return x * _sigmoid60(x)


def eval_resnn_raw_logit(arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray) -> np.ndarray | float:
    """Evaluates raw directional logit of a single stream (`(D,)` or `(N, D)`) in pure NumPy."""
    meds = arrays[f"{prefix}_meds"]
    scale = arrays[f"{prefix}_scale"]
    fin = np.isfinite(x)
    x_imp = np.where(fin, x, meds)
    x_norm = np.clip((x_imp - meds) / np.maximum(scale, 1e-6), -6.0, 6.0)
    z_in = np.concatenate([x_norm, fin.astype(np.float64)], axis=-1)

    h = z_in @ arrays[f"{prefix}_in_w"].T + arrays[f"{prefix}_in_b"]
    h = _silu(_layer_norm(h, arrays[f"{prefix}_ln0_w"], arrays[f"{prefix}_ln0_b"]))
    for blk in ("1", "2"):
        hn = _layer_norm(h, arrays[f"{prefix}_n{blk}_w"], arrays[f"{prefix}_n{blk}_b"])
        ab = hn @ arrays[f"{prefix}_g{blk}_w"].T + arrays[f"{prefix}_g{blk}_b"]
        half = ab.shape[-1] // 2
        act = ab[..., :half] * _sigmoid60(ab[..., half:])
        h = h + (act @ arrays[f"{prefix}_o{blk}_w"].T + arrays[f"{prefix}_o{blk}_b"])

    logit = h @ arrays[f"{prefix}_dir_w"] + arrays[f"{prefix}_dir_b"][0]
    return float(logit) if np.ndim(x) == 1 else logit


def eval_resnn_prob_single(
    arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray, x_mir: np.ndarray
) -> float:
    """Evaluates strictly antisymmetric probability P(BUY) for a single feature vector in pure NumPy."""
    lp = float(eval_resnn_raw_logit(arrays, prefix, x))
    ln = float(eval_resnn_raw_logit(arrays, prefix, x_mir))
    return float(_sigmoid_clip(0.5 * (lp - ln)))


def eval_resnn_prob_batch(
    arrays: Dict[str, np.ndarray], prefix: str, X: np.ndarray, X_mir: np.ndarray
) -> np.ndarray:
    """Vectorized strictly antisymmetric ResNN probability evaluation for `(N, D)` matrices."""
    lp = eval_resnn_raw_logit(arrays, prefix, X)
    ln = eval_resnn_raw_logit(arrays, prefix, X_mir)
    return _sigmoid_clip(0.5 * (lp - ln))


def _causal_conv1d_k3(x: np.ndarray, w: np.ndarray, b: np.ndarray, dilation: int) -> np.ndarray:
    """
    Pure-NumPy causal dilated Conv1d(kernel_size=3, padding=2*dilation)[..., :T].
    Accepts 2D `(T, C_in)` or 3D `(N, T, C_in)` with `w` shaped `(C_out, C_in, 3)`.
    """
    pad = 2 * dilation
    if x.ndim == 2:
        t_len = x.shape[0]
        xp = np.pad(x, ((pad, 0), (0, 0)), mode="constant")
        return (
            xp[0:t_len] @ w[:, :, 0].T
            + xp[dilation : dilation + t_len] @ w[:, :, 1].T
            + xp[2 * dilation : 2 * dilation + t_len] @ w[:, :, 2].T
            + b
        )
    t_len = x.shape[1]
    xp = np.pad(x, ((0, 0), (pad, 0), (0, 0)), mode="constant")
    return (
        xp[:, 0:t_len] @ w[:, :, 0].T
        + xp[:, dilation : dilation + t_len] @ w[:, :, 1].T
        + xp[:, 2 * dilation : 2 * dilation + t_len] @ w[:, :, 2].T
        + b
    )


def eval_hybnn_raw_logit(
    arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray, seq: np.ndarray
) -> np.ndarray | float:
    """Evaluates raw directional logit of `HybridSeqResMLPNet` (`1D` or `2D` batch) in pure NumPy."""
    meds = arrays[f"{prefix}_meds"]
    scale = arrays[f"{prefix}_scale"]
    fin = np.isfinite(x)
    x_imp = np.where(fin, x, meds)
    x_norm = np.clip((x_imp - meds) / np.maximum(scale, 1e-6), -6.0, 6.0)

    s_in = np.asarray(seq, dtype=np.float64)
    hs = _silu(_causal_conv1d_k3(s_in, arrays[f"{prefix}_c1_w"], arrays[f"{prefix}_c1_b"], dilation=1))
    hs = hs + _silu(_causal_conv1d_k3(hs, arrays[f"{prefix}_c2_w"], arrays[f"{prefix}_c2_b"], dilation=2))
    hs = hs + _silu(_causal_conv1d_k3(hs, arrays[f"{prefix}_c3_w"], arrays[f"{prefix}_c3_b"], dilation=4))
    att_w_key = f"{prefix}_att_w"
    if att_w_key in arrays:
        att_w = arrays[att_w_key]
        att_b = arrays[f"{prefix}_att_b"][0]
        logits_att = hs @ att_w + att_b
        logits_att = logits_att - np.max(logits_att, axis=-1, keepdims=True)
        alpha = np.exp(np.clip(logits_att, -40.0, 0.0))
        alpha = alpha / np.maximum(np.sum(alpha, axis=-1, keepdims=True), 1e-12)
        if np.ndim(x) == 1:
            attn_ctx = np.sum(hs * alpha[:, None], axis=0)
            s_feat = np.concatenate([hs[-1], attn_ctx], axis=-1)
        else:
            attn_ctx = np.sum(hs * alpha[:, :, None], axis=1)
            s_feat = np.concatenate([hs[:, -1, :], attn_ctx], axis=-1)
    else:
        if np.ndim(x) == 1:
            s_feat = np.concatenate([hs[-1], np.mean(hs[-6:], axis=0)], axis=-1)
        else:
            s_feat = np.concatenate([hs[:, -1, :], np.mean(hs[:, -6:, :], axis=1)], axis=-1)
    s_emb = _layer_norm(s_feat, arrays[f"{prefix}_sln_w"], arrays[f"{prefix}_sln_b"])

    z_in = np.concatenate([x_norm, fin.astype(np.float64), s_emb], axis=-1)
    h = z_in @ arrays[f"{prefix}_in_w"].T + arrays[f"{prefix}_in_b"]
    h = _silu(_layer_norm(h, arrays[f"{prefix}_ln0_w"], arrays[f"{prefix}_ln0_b"]))
    for blk in ("1", "2"):
        hn = _layer_norm(h, arrays[f"{prefix}_n{blk}_w"], arrays[f"{prefix}_n{blk}_b"])
        ab = hn @ arrays[f"{prefix}_g{blk}_w"].T + arrays[f"{prefix}_g{blk}_b"]
        half = ab.shape[-1] // 2
        act = ab[..., :half] * _sigmoid60(ab[..., half:])
        h = h + (act @ arrays[f"{prefix}_o{blk}_w"].T + arrays[f"{prefix}_o{blk}_b"])

    logit = h @ arrays[f"{prefix}_dir_w"] + arrays[f"{prefix}_dir_b"][0]
    return float(logit) if np.ndim(x) == 1 else logit


def eval_hybnn_prob_single(
    arrays: Dict[str, np.ndarray],
    prefix: str,
    x: np.ndarray,
    x_mir: np.ndarray,
    seq: np.ndarray,
    seq_mir: np.ndarray,
) -> float:
    """Strictly antisymmetric single-sample `HybridSeqResMLPNet` probability in pure NumPy."""
    lp = float(eval_hybnn_raw_logit(arrays, prefix, x, seq))
    ln = float(eval_hybnn_raw_logit(arrays, prefix, x_mir, seq_mir))
    return float(_sigmoid_clip(0.5 * (lp - ln)))


def eval_hybnn_prob_batch(
    arrays: Dict[str, np.ndarray],
    prefix: str,
    X: np.ndarray,
    X_mir: np.ndarray,
    Seq: np.ndarray,
    Seq_mir: np.ndarray,
) -> np.ndarray:
    """Vectorized strictly antisymmetric `HybridSeqResMLPNet` probability batch evaluation."""
    lp = eval_hybnn_raw_logit(arrays, prefix, X, Seq)
    ln = eval_hybnn_raw_logit(arrays, prefix, X_mir, Seq_mir)
    return _sigmoid_clip(0.5 * (lp - ln))


MOE_CONTEXT_FEATURES: List[str] = [
    "atr_ratio_5_20",
    "vol_comp",
    "er20",
    "er60",
    "vr5_20",
    "vr12_48",
    "autocorr1_24",
    "rev_rate12",
    "tie_rate5",
    "tie_rate20",
    "basket_sync",
    "p_disp_1m",
    "vol_shock_5_120",
    "vol_coil_20_60",
    "hr_sin",
    "hr_cos",
]


def build_moe_context_matrix(
    X_all: np.ndarray,
    expert_probs: np.ndarray,
    active_mask: Optional[np.ndarray] = None,
) -> np.ndarray:
    """
    Constructs sign-invariant (even) market-regime + expert-disagreement context features
    for the Mixture-of-Experts gating router.
    `expert_probs` shape: (N, 5) for [HGB, LGB, AntiSymNN, HybridSeq, LR].
    """
    X_2d = np.atleast_2d(np.asarray(X_all, dtype=np.float64))
    P_2d = np.atleast_2d(np.asarray(expert_probs, dtype=np.float64))
    n = X_2d.shape[0]
    idx_map = {name: i for i, name in enumerate(ALL_FEATURES)}
    cols = [X_2d[:, idx_map[name]] for name in MOE_CONTEXT_FEATURES]
    ctx_base = np.column_stack(cols) if cols else np.empty((n, 0), dtype=np.float64)

    if active_mask is not None:
        mask = np.asarray(active_mask, dtype=bool)
        if np.any(mask):
            p_act = P_2d[:, mask]
            exp_std = np.std(p_act, axis=1)
            exp_margin = np.mean(np.abs(p_act - 0.5), axis=1)
        else:
            exp_std = np.zeros(n, dtype=np.float64)
            exp_margin = np.zeros(n, dtype=np.float64)
    else:
        exp_std = np.std(P_2d, axis=1)
        exp_margin = np.mean(np.abs(P_2d - 0.5), axis=1)

    return np.column_stack([ctx_base, exp_std, exp_margin])


def eval_moe_blend_batch(
    arrays: Dict[str, np.ndarray],
    prefix: str,
    X_all: np.ndarray,
    expert_probs: np.ndarray,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Evaluates the Regime-Gated Mixture-of-Experts router + Epistemic Uncertainty scaling in pure NumPy.
    Returns `(p_final, weights [N, 5], gamma [N])`.
    Preserves exact antisymmetry since all context inputs are sign-invariant.
    """
    ctx = build_moe_context_matrix(X_all, expert_probs, arrays.get(f"{prefix}_moe_mask"))
    meds = arrays[f"{prefix}_moe_meds"]
    scale = arrays[f"{prefix}_moe_scale"]
    fin = np.isfinite(ctx)
    c_imp = np.where(fin, ctx, meds)
    c_norm = np.clip((c_imp - meds) / np.maximum(scale, 1e-6), -5.0, 5.0)

    h = np.tanh(c_norm @ arrays[f"{prefix}_moe_h_w"].T + arrays[f"{prefix}_moe_h_b"])
    gate_logits = h @ arrays[f"{prefix}_moe_g_w"].T + arrays[f"{prefix}_moe_g_b"]
    mask = np.asarray(arrays[f"{prefix}_moe_mask"], dtype=bool)
    gate_logits[:, ~mask] = -1e9
    gate_logits = gate_logits - np.max(gate_logits, axis=1, keepdims=True)
    exp_g = np.exp(np.clip(gate_logits, -40.0, 0.0)) * mask[None, :].astype(np.float64)
    w = exp_g / np.maximum(np.sum(exp_g, axis=1, keepdims=True), 1e-12)

    unc_logit = h @ arrays[f"{prefix}_moe_u_w"] + arrays[f"{prefix}_moe_u_b"][0]
    gamma = 0.45 + 0.55 * _sigmoid60(unc_logit)

    p_mix = np.sum(w * np.asarray(expert_probs, dtype=np.float64), axis=1)
    p_final = np.clip(0.5 + gamma * (p_mix - 0.5), 1e-6, 1.0 - 1e-6)
    return p_final, w, gamma


class SubminuteQuantPredictor:
    """Thread-safe singleton predictor for s5, s10, s15, s30, 1m PocketOption/Forex signals."""

    _instance: Optional["SubminuteQuantPredictor"] = None
    _lock = threading.Lock()

    def __init__(self, npz_path: str = DEFAULT_NPZ_PATH, meta_path: str = DEFAULT_META_PATH):
        self.npz_path = npz_path
        self.meta_path = meta_path
        self.arrays: Dict[str, np.ndarray] = {}
        self.meta: Dict[str, Any] = {}
        self.loaded_intervals: set[str] = set()
        self.gated_intervals: set[str] = set()
        self._load()

    @classmethod
    def get_instance(cls) -> "SubminuteQuantPredictor":
        with cls._lock:
            if cls._instance is None:
                cls._instance = cls()
            return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        with cls._lock:
            cls._instance = None

    def _load(self) -> None:
        if not (os.path.exists(self.npz_path) and os.path.exists(self.meta_path)):
            return
        try:
            with open(self.meta_path, "r", encoding="utf-8") as f:
                self.meta = json.load(f)
            with np.load(self.npz_path, allow_pickle=False) as z:
                self.arrays = {k: z[k] for k in z.files}
            for iv, info in self.meta.get("intervals", {}).items():
                if f"{iv}_dir_roots" not in self.arrays:
                    continue
                if info.get("gate_pass"):
                    self.loaded_intervals.add(iv)
                else:
                    self.gated_intervals.add(iv)
        except Exception as exc:
            print(f"[SubminuteQuantPredictor] Load warning: {exc}")
            self.loaded_intervals.clear()
            self.gated_intervals.clear()

    def is_available_for(self, interval: Optional[str]) -> bool:
        canon = normalize_interval(interval)
        return canon is not None and (canon in self.loaded_intervals or canon in self.gated_intervals)

    def is_available(self) -> bool:
        return len(self.loaded_intervals) > 0 or len(self.gated_intervals) > 0

    def get_interval_meta(self, interval: Optional[str]) -> Dict[str, Any]:
        canon = normalize_interval(interval)
        if not canon:
            return {}
        return dict(self.meta.get("intervals", {}).get(canon, {}))

    def predict(
        self,
        symbol: str,
        interval: str,
        candles: Sequence[Dict[str, Any]],
        mtf_candles: Optional[Sequence[Dict[str, Any]]] = None,
        micro_candles: Optional[Sequence[Dict[str, Any]]] = None,
        macro_context: Optional[Dict[str, Any]] = None,
    ) -> Optional[Tuple[str, float, str, int, float, Dict[str, Any]]]:
        """
        Returns `(direction, confidence, model_version, horizon_candles, raw_confidence, details)`
        where `raw_confidence` is signed P(BUY) in [0.0, 1.0] (`>0.5` BUY, `<0.5` PUT).
        Returns None if `interval` is not supported or model is unavailable.
        """
        canon = normalize_interval(interval)
        if canon is None or not (canon in self.loaded_intervals or canon in self.gated_intervals):
            return None

        feat = compute_features_latest(
            candles,
            canon,
            micro_candles=micro_candles,
            symbol=symbol,
            macro_context=macro_context,
        )
        if feat is None:
            return ("NEUTRAL", 0.50, MODEL_VERSION, 1, 0.50, {"reason": "insufficient_history"})

        feat_mir = mirror_feature_matrix(feat, ALL_FEATURES)

        iv_meta = self.meta["intervals"][canon]
        hgb_feats_len = int(iv_meta["n_hgb_features"])
        hgb_idx = iv_meta.get("hgb_feature_indices")
        core_len = int(iv_meta["n_core_features"])
        lr_idx = iv_meta.get("lr_feature_indices")

        x_hgb = feat[hgb_idx] if hgb_idx is not None else feat[:hgb_feats_len]
        x_hgb_mir = feat_mir[hgb_idx] if hgb_idx is not None else feat_mir[:hgb_feats_len]
        x_lr = feat[lr_idx] if lr_idx is not None else feat[:core_len]
        x_lr_mir = feat_mir[lr_idx] if lr_idx is not None else feat_mir[:core_len]
        lr_names = [ALL_FEATURES[int(j)] for j in lr_idx] if lr_idx is not None else CORE_FEATURES[:core_len]

        has_moe = f"{canon}_moe_h_w" in self.arrays and f"{canon}_moe_mask" in self.arrays
        moe_mask = (
            np.asarray(self.arrays[f"{canon}_moe_mask"], dtype=bool)
            if has_moe
            else np.array([True, False, False, False, False], dtype=bool)
        )

        p_hgb = 0.5 * (
            eval_hgb_flat_single(self.arrays, f"{canon}_dir", x_hgb)
            + (1.0 - eval_hgb_flat_single(self.arrays, f"{canon}_dir", x_hgb_mir))
        )
        w_hgb = float(iv_meta.get("w_hgb", 0.70))
        w_lgb = float(iv_meta.get("w_lgb", 0.0))
        has_lgb = (w_lgb > 0.0 or (has_moe and bool(moe_mask[1]))) and f"{canon}_lgb_roots" in self.arrays
        if has_lgb:
            p_lgb = 0.5 * (
                eval_hgb_flat_single(self.arrays, f"{canon}_lgb", x_hgb)
                + (1.0 - eval_hgb_flat_single(self.arrays, f"{canon}_lgb", x_hgb_mir))
            )
        else:
            p_lgb = p_hgb
            w_lgb = 0.0

        w_nn = float(iv_meta.get("w_nn", 0.0))
        has_nn = (w_nn > 0.0 or (has_moe and bool(moe_mask[2]))) and f"{canon}_nn_in_w" in self.arrays
        if has_nn:
            p_nn = eval_resnn_prob_single(self.arrays, f"{canon}_nn", x_hgb, x_hgb_mir)
        else:
            p_nn = 0.5
            w_nn = 0.0

        w_hyb = float(iv_meta.get("w_hyb", 0.0))
        has_hyb = (w_hyb > 0.0 or (has_moe and bool(moe_mask[3]))) and f"{canon}_hyb_in_w" in self.arrays
        if has_hyb:
            seq_latest = compute_seq_tensor_latest(candles, canon, win=24)
            if seq_latest is not None:
                p_hyb = eval_hybnn_prob_single(
                    self.arrays, f"{canon}_hyb", x_hgb, x_hgb_mir, seq_latest, seq_latest * SEQ_MIRROR_SIGNS
                )
            else:
                p_hyb = 0.5
                w_hyb = 0.0
                has_hyb = False
        else:
            p_hyb = 0.5
            w_hyb = 0.0

        w_lr = float(iv_meta.get("w_lr", max(0.0, 1.0 - w_hgb - w_lgb - w_nn - w_hyb)))
        has_lr = (w_lr > 0.0 or (has_moe and bool(moe_mask[4]))) and f"{canon}_lr_coef" in self.arrays
        if has_lr:
            p_lr = 0.5 * (
                float(_eval_lr(self.arrays, canon, x_lr.reshape(1, -1))[0])
                + (1.0 - float(_eval_lr(self.arrays, canon, x_lr_mir.reshape(1, -1))[0]))
            )
        else:
            p_lr = 0.5
            w_lr = 0.0

        moe_gamma = 1.0
        if has_moe:
            p_vec = np.array([[p_hgb, p_lgb, p_nn, p_hyb, p_lr]], dtype=np.float64)
            p_moe_arr, w_moe_arr, gamma_arr = eval_moe_blend_batch(self.arrays, canon, feat.reshape(1, -1), p_vec)
            p_raw_up = float(p_moe_arr[0])
            w_hgb, w_lgb, w_nn, w_hyb, w_lr = [float(v) for v in w_moe_arr[0]]
            moe_gamma = float(gamma_arr[0])
        else:
            w_sum = w_hgb + w_lgb + w_nn + w_hyb + w_lr
            if w_sum > 0.0:
                w_hgb /= w_sum
                w_lgb /= w_sum
                w_nn /= w_sum
                w_hyb /= w_sum
                w_lr /= w_sum
            else:
                w_hgb, w_lgb, w_nn, w_hyb, w_lr = 1.0, 0.0, 0.0, 0.0, 0.0
            p_raw_up = w_hgb * p_hgb + w_lgb * p_lgb + w_nn * p_nn + w_hyb * p_hyb + w_lr * p_lr

        # Pure-NumPy 1D-CNN "Eye" layer (strictly antisymmetric raw OHLC geometry, 0 MB PyTorch)
        cnn_eye = CandleCnnEye.get_instance()
        w_cnn = cnn_eye.blend_weight_for(canon)
        p_cnn: Optional[float] = None
        if w_cnn > 0.0:
            p_cnn = cnn_eye.predict_candles(canon, candles)
            if p_cnn is not None:
                p_raw_up = (1.0 - w_cnn) * p_raw_up + w_cnn * p_cnn

        # Epistemic ensemble disagreement across active experts
        active_experts = [
            (w_hgb, p_hgb),
            (w_lgb, p_lgb),
            (w_nn, p_nn),
            (w_hyb, p_hyb),
            (w_lr, p_lr),
        ]
        if p_cnn is not None and w_cnn > 0.0:
            active_experts.append((w_cnn, p_cnn))
        active_probs = [p for w, p in active_experts if w > 1e-6]
        if len(active_probs) >= 2:
            expert_std = float(np.std(active_probs))
            dir_buy_raw = p_raw_up >= 0.50
            agree_count = sum(1 for p in active_probs if (p >= 0.50) == dir_buy_raw)
            expert_agreement = float(agree_count / len(active_probs))
        else:
            expert_std = 0.0
            expert_agreement = 1.0

        # Tie probability hazard check (symmetric across mirror)
        p_tie = 0.0
        if f"{canon}_tie_roots" in self.arrays:
            p_tie = 0.5 * (
                eval_hgb_flat_single(self.arrays, f"{canon}_tie", x_hgb)
                + eval_hgb_flat_single(self.arrays, f"{canon}_tie", x_hgb_mir)
            )

        last_ts = max(int(r.get("openTime", r.get("open_time", 0))) for r in candles)
        weekend_otc = is_weekend_otc_unix(last_ts)
        rollover_otc = is_rollover_otc_unix(last_ts)
        jump_idx = ALL_FEATURES.index("jump_max5")
        jump_max5_val = float(feat[jump_idx]) if np.isfinite(feat[jump_idx]) else 0.0
        jump_guarded = jump_max5_val > 30.0

        # Intra-candle vision: refine live entry probability using closed s5 micro-candles inside the
        # currently forming bar (openTime >= last_close_boundary) and real-time LiveDisplacementBps.
        dt = INTERVAL_SECONDS[canon]
        last_close_boundary = int(last_ts) + dt
        last_close = float(max(candles, key=lambda r: int(r.get("openTime", r.get("open_time", 0)))).get("close", 0.0))
        atr5_idx = CORE_FEATURES.index("atr5")
        atr5_val = max(float(feat[atr5_idx]) if np.isfinite(feat[atr5_idx]) else 0.5, 0.20)

        intra_s5_bars: List[Dict[str, Any]] = []
        if dt > 5 and micro_candles:
            intra_s5_bars = sorted(
                (m for m in micro_candles if int(m.get("openTime", m.get("open_time", 0))) >= last_close_boundary),
                key=lambda row: int(row.get("openTime", row.get("open_time", 0))),
            )

        intra_disp_bps: Optional[float] = None
        if macro_context:
            raw_m = macro_context.get("MacroContext") or macro_context.get("macro_context") or macro_context
            if isinstance(raw_m, dict):
                intra_disp_bps = _extract_macro_field(raw_m, "LiveDisplacementBps", "live_displacement_bps")

        if intra_disp_bps is None and intra_s5_bars and last_close > 0:
            s5_latest_c = float(intra_s5_bars[-1].get("close", last_close))
            if s5_latest_c > 0:
                intra_disp_bps = (s5_latest_c - last_close) / last_close * 10000.0

        intra_z = 0.0
        intra_s5_cpos_centered = 0.0
        if intra_disp_bps is not None and math.isfinite(intra_disp_bps):
            intra_z = float(np.clip(intra_disp_bps / atr5_val, -3.0, 3.0))
        if intra_s5_bars:
            m_last = intra_s5_bars[-1]
            m_h = float(m_last.get("high", 0.0))
            m_l = float(m_last.get("low", 0.0))
            m_c = float(m_last.get("close", 0.0))
            m_rng = m_h - m_l
            if m_rng > 1e-12:
                intra_s5_cpos_centered = float(np.clip(((m_c - m_l) / m_rng - 0.5) * 2.0, -1.0, 1.0))

        if not (weekend_otc or rollover_otc) and (abs(intra_z) >= 0.25 or abs(intra_s5_cpos_centered) >= 0.40):
            # Antisymmetric intra-bar pullback / late-chase refinement (deadzone suppresses boundary tick jitter)
            eff_z = math.copysign(max(0.0, abs(intra_z) - 0.25), intra_z) if abs(intra_z) >= 0.25 else 0.0
            intra_adj = float(np.clip(-0.0035 * eff_z - 0.0015 * intra_s5_cpos_centered, -0.010, 0.010))
            p_raw_up = float(np.clip(p_raw_up + intra_adj, 0.01, 0.99))

        # Calibrate directional strength monotonically via OOF isotonic curve.
        # Prefer pair-specific shrunk OOF curve for Clean FX when present; fall back cleanly to global.
        raw_dir_strength = max(p_raw_up, 1.0 - p_raw_up)
        is_explicit_otc = "OTC" in str(symbol or "").upper()
        if not is_explicit_otc and isinstance(macro_context, dict):
            raw_mc = macro_context.get("MacroContext") or macro_context.get("macro_context") or macro_context
            if isinstance(raw_mc, dict):
                mc_otc = raw_mc.get("IsOtc", raw_mc.get("is_otc"))
                if mc_otc is True or str(mc_otc).strip().lower() == "true":
                    is_explicit_otc = True
        asset_base = canonical_asset_base(symbol)
        pair_iso_x_key = f"{canon}_{asset_base}_iso_x"
        pair_iso_y_key = f"{canon}_{asset_base}_iso_y"
        if (not is_explicit_otc) and asset_base and pair_iso_x_key in self.arrays and pair_iso_y_key in self.arrays:
            iso_x = self.arrays[pair_iso_x_key]
            iso_y = self.arrays[pair_iso_y_key]
            calibrator_scope = f"pair:{asset_base}"
        else:
            iso_x = self.arrays[f"{canon}_iso_x"]
            iso_y = self.arrays[f"{canon}_iso_y"]
            calibrator_scope = "global"
        fx_cal_conf = float(np.interp(raw_dir_strength, iso_x, iso_y))

        # Select honest regime calibrator: clean FX vs synthetic/rollover OTC (do not force OTC curve on FX momentum jumps)
        cal_conf = fx_cal_conf
        if (weekend_otc or rollover_otc or is_explicit_otc) and f"{canon}_iso_otc_x" in self.arrays:
            otc_x = self.arrays[f"{canon}_iso_otc_x"]
            otc_y = self.arrays[f"{canon}_iso_otc_y"]
            cal_conf = float(np.interp(raw_dir_strength, otc_x, otc_y))
            calibrator_scope = "otc_rollover"

        # Soft tie-risk dampener when broker stream approaches dead/flat regime (>40% tie prob)
        tie_cap = float(iv_meta.get("tie_dampen_threshold", 0.40))
        if p_tie > tie_cap:
            shrink = max(0.25, 1.0 - (p_tie - tie_cap) * 2.0)
            fx_cal_conf = 0.50 + (fx_cal_conf - 0.50) * shrink
            cal_conf = 0.50 + (cal_conf - 0.50) * shrink

        # Preserve uncapped FX directional estimate for telemetry / experiments
        uncapped_conf = float(np.clip(fx_cal_conf, 0.50, 0.80))
        raw_uncapped_prob = uncapped_conf if p_raw_up >= 0.50 else (1.0 - uncapped_conf)

        if weekend_otc or is_explicit_otc:
            cal_conf = min(cal_conf, 0.52)

        cal_conf = float(np.clip(cal_conf, 0.50, 0.80))

        # Check tie_rate20 hard dead guard (e.g. >= 75% zero-return bars in last 20)
        # or honest OOF quality gate hold (model remains telemetry-active while failing closed to NEUTRAL).
        # On active non-flat markets (including weekend/rollover OTC where cal_conf is tightly capped),
        # preserve directional BUY/PUT tilt instead of forcing NEUTRAL / 50%.
        gate_passed = bool(iv_meta.get("gate_pass", True))
        tie_rate20_idx = CORE_FEATURES.index("tie_rate20")
        tie_rate20_val = float(feat[tie_rate20_idx]) if np.isfinite(feat[tie_rate20_idx]) else 0.0
        base_signed_raw = 0.50
        meta_calibrated = False
        meta_info: Dict[str, Any] = {}
        if (not gate_passed) or tie_rate20_val >= 0.75:
            direction = "NEUTRAL"
            cal_conf = 0.50
            signed_raw = 0.50
        else:
            if abs(p_raw_up - 0.50) >= 1e-6:
                is_buy = p_raw_up >= 0.50
            else:
                r0_val = float(feat[CORE_FEATURES.index("r0")]) if np.isfinite(feat[CORE_FEATURES.index("r0")]) else 0.0
                r3_val = float(feat[CORE_FEATURES.index("sum_r3")]) if np.isfinite(feat[CORE_FEATURES.index("sum_r3")]) else 0.0
                tie_mom = r0_val if abs(r0_val) > 1e-12 else r3_val
                is_buy = tie_mom >= 0.0

            cal_conf = max(0.51, cal_conf)
            if weekend_otc or is_explicit_otc:
                cal_conf = min(cal_conf, 0.52)

            base_cal_conf = float(cal_conf)
            base_signed_raw = base_cal_conf if is_buy else (1.0 - base_cal_conf)
            shadow_chall_dir: Optional[str] = None
            shadow_chall_prob: Optional[float] = None
            shadow_chall_model: Optional[str] = None

            # Confidence 2.0: smooth OOS-validated second-stage meta-calibration on live Clean FX
            if not (weekend_otc or rollover_otc or is_explicit_otc):
                meta_cal = MetaCalibrator.get_instance()
                if meta_cal.is_active_for(canon):
                    m_dir, m_conf, m_applied, m_info = meta_cal.calibrate_directional(
                        canon,
                        base_cal_conf,
                        "BUY" if is_buy else "PUT",
                        symbol,
                        macro_context,
                        raw_p_up=raw_uncapped_prob,
                        expert_agreement=expert_agreement,
                    )
                    if m_applied:
                        is_buy = m_dir == "BUY"
                        cal_conf = max(0.50, min(0.80, float(m_conf)))
                        meta_calibrated = True
                        meta_info = m_info
                        calibrator_scope = f"{calibrator_scope}+{m_info.get('meta_model', 'meta_v1')}"

                # Rule 7 Parallel Live Shadow Exam: evaluate Challenger alongside Champion (<0.1ms, zero user impact)
                try:
                    chall_cal = MetaCalibrator.get_challenger_instance()
                    if chall_cal.is_active_for(canon):
                        c_dir, c_conf, c_applied, c_info = chall_cal.calibrate_directional(
                            canon,
                            base_cal_conf,
                            "BUY" if (p_raw_up >= 0.50) else "PUT",
                            symbol,
                            macro_context,
                            raw_p_up=raw_uncapped_prob,
                            expert_agreement=expert_agreement,
                        )
                        if c_applied:
                            shadow_chall_dir = c_dir
                            shadow_chall_prob = round(float(max(0.50, min(0.80, c_conf))), 4)
                            shadow_chall_model = str(c_info.get("meta_model", "challenger"))
                except Exception:
                    pass

                # Triangular Cross Parity Engine for JPY crosses (GBPJPY/EURJPY/AUDJPY) on s5/s10/s15:
                # 3-day OOS verified (Mon-Wed Dec 14-16): USD-trained base model had 48-54% WR at >=60%
                # on JPY crosses, while fading live triangular parity deviation (|dev| >= 0.30 bps)
                # achieved 58.3-68.8% WR every single day.
                clean_sym = str(symbol or "").upper().replace("/", "").replace("_PO", "").replace("_OTC", "")
                if clean_sym in ("GBPJPY", "EURJPY", "AUDJPY") and canon in ("s5", "s10", "s15"):
                    tri_raw = None
                    if isinstance(macro_context, dict):
                        tri_raw = macro_context.get("TriangularDevBps")
                        if tri_raw is None:
                            tri_raw = macro_context.get("triangular_dev_bps")
                    try:
                        tri_dev = float(tri_raw) if tri_raw is not None else 0.0
                        if not math.isfinite(tri_dev):
                            tri_dev = 0.0
                    except (TypeError, ValueError):
                        tri_dev = 0.0

                    if abs(tri_dev) >= 0.30:
                        is_buy = tri_dev < 0.0
                        cal_conf = min(0.66, 0.585 + max(0.0, abs(tri_dev) - 0.30) * 0.12)
                        calibrator_scope = f"{calibrator_scope}+tri_parity"
                    else:
                        # No triangular edge: honestly shrink overconfident USD-only prediction
                        cal_conf = 0.50 + 0.35 * (cal_conf - 0.50)
                        calibrator_scope = f"{calibrator_scope}+jpy_cross_shrink"

                # Leak Guards (3-day forensic audit on 18,673 leader signals >=60%):
                # 1) BUY into channel ceiling (ppos >= 0.85) dropped to 50.00% (-17.59pp);
                #    PUT into channel floor (ppos <= 0.15) dropped to 61.86% (-5.73pp).
                # 2) Ensemble disagreement (expert_agreement < 1.0) dropped to 59.79% (-7.81pp).
                ppos_raw = None
                if isinstance(macro_context, dict):
                    ppos_raw = macro_context.get("PricePositionPct")
                    if ppos_raw is None:
                        ppos_raw = macro_context.get("price_position_pct")
                try:
                    ppos_val = float(ppos_raw) if ppos_raw is not None else 0.5
                    if not math.isfinite(ppos_val):
                        ppos_val = 0.5
                except (TypeError, ValueError):
                    ppos_val = 0.5

                if is_buy and ppos_val >= 0.85:
                    cal_conf = min(cal_conf, 0.56)
                    calibrator_scope = f"{calibrator_scope}+ceil_buy_guard"
                elif (not is_buy) and ppos_val <= 0.15:
                    cal_conf = 0.50 + 0.72 * (cal_conf - 0.50)
                    calibrator_scope = f"{calibrator_scope}+floor_put_guard"

                if expert_agreement < 0.99:
                    cal_conf = 0.50 + 0.65 * (cal_conf - 0.50)
                    calibrator_scope = f"{calibrator_scope}+exp_split_guard"

            if is_buy:
                direction = "BUY"
                signed_raw = cal_conf
            else:
                direction = "PUT"
                signed_raw = 1.0 - cal_conf

        # Top standardized feature attributions (interpretable driver summary)
        meds = self.arrays[f"{canon}_lr_meds"]
        mean = self.arrays[f"{canon}_lr_mean"]
        scale = self.arrays[f"{canon}_lr_scale"]
        x_imp = np.where(np.isfinite(x_lr), x_lr, meds)
        z_vals = (x_imp - mean) / np.maximum(scale, 1e-9)
        top_idx = np.argsort(np.abs(z_vals))[::-1][:3]
        top_features = [f"{lr_names[int(i)]}:{z_vals[int(i)]:+.2f}" for i in top_idx]
        micro_start = len(ALL_FEATURES) - len(MICRO_FEATURES)
        if INTERVAL_SECONDS[canon] > 5 and np.isfinite(feat[micro_start]):
            top_features.append(f"micro_last_r:{feat[micro_start]:+.2f}")
        sg_idx = ALL_FEATURES.index("sg_vel_z")
        if np.isfinite(feat[sg_idx]):
            top_features.append(f"sg_vel_z:{feat[sg_idx]:+.2f}")
        if abs(intra_z) > 0.02 or intra_s5_bars:
            top_features.append(f"intra_z:{intra_z:+.2f}(n5={len(intra_s5_bars)})")
        res5_idx = ALL_FEATURES.index("resid_5s")
        if np.isfinite(feat[res5_idx]):
            top_features.append(f"resid_5s:{feat[res5_idx]:+.2f}")
        basket_idx = ALL_FEATURES.index("resid_1m")
        basket_active = bool(np.isfinite(feat[basket_idx]) or np.isfinite(feat[res5_idx]))
        if np.isfinite(feat[basket_idx]):
            top_features.append(f"usd_resid_1m:{feat[basket_idx]:+.2f}")
        if weekend_otc:
            top_features.insert(0, "weekend_prng_otc:1.00")
        elif rollover_otc:
            top_features.insert(0, "rollover_otc:1.00")
        elif jump_guarded:
            top_features.insert(0, f"jump_guarded:{jump_max5_val:.1f}")
        if meta_calibrated and meta_info.get("meta_top_driver"):
            top_features.append(f"meta:{meta_info['meta_top_driver']}")
        if not gate_passed:
            top_features.insert(0, "oof_gate_hold:1.00")

        details = {
            "accuracy": iv_meta.get("oof_accuracy"),
            "auc": iv_meta.get("oof_auc"),
            "n_train": iv_meta.get("n_train"),
            "gate_pass": gate_passed,
            "p_tie": round(float(p_tie), 4),
            "weekend_otc": weekend_otc,
            "rollover_otc": rollover_otc,
            "jump_guarded": jump_guarded,
            "basket_active": basket_active,
            "nn_active": has_nn,
            "hyb_active": has_hyb,
            "cnn_eye_active": bool(p_cnn is not None and w_cnn > 0.0),
            "cnn_eye_prob": round(float(p_cnn), 4) if p_cnn is not None else None,
            "moe_active": has_moe,
            "moe_gamma": round(float(moe_gamma), 4),
            "expert_std": round(float(expert_std), 5),
            "expert_agreement": round(float(expert_agreement), 4),
            "meta_calibrated": meta_calibrated,
            "base_ml_prob": round(float(base_signed_raw), 4),
            "meta_delta_pp": meta_info.get("meta_delta_pp"),
            "calibrator": calibrator_scope,
            "raw_uncapped_prob": round(float(raw_uncapped_prob), 4),
            "shadow_challenger_dir": shadow_chall_dir if (not (not gate_passed or tie_rate20_val >= 0.75)) else None,
            "shadow_challenger_prob": shadow_chall_prob if (not (not gate_passed or tie_rate20_val >= 0.75)) else None,
            "shadow_challenger_model": shadow_chall_model if (not (not gate_passed or tie_rate20_val >= 0.75)) else None,
            "top_features": top_features,
        }
        return (direction, float(cal_conf), MODEL_VERSION, 1, float(signed_raw), details)
