"""
Confidence 2.0 — Pure-NumPy Live Execution Meta-Calibrator
==========================================================
Smooth, regularized, strictly causal second-stage probability calibrator trained
on live Pocket Option FX outcomes (`trade_outcomes`, clean weekday FX only).

Why it exists:
- Base OHLC models (`SubminuteQuantPredictor`) see closed 5s..1m bars + static isotonic curves.
- Live fills are strongly governed by subsecond tick microstructure at decision time
  (late-chase vs micro-pullback), 5s USD basket confirmation, intraday session/regime,
  and local price position.
- Instead of uncalibrated hard-coded C# penalties (`-3%`, `cap 52%`), this module maps
  `(base_ml_conf, live_macro_context)` smoothly into calibrated `P(WIN | phase, micro_timing)`
  using a compact, interpretable L2-regularized piecewise-logit model in pure NumPy.

Runtime properties:
- Zero scikit-learn / pickle dependency (JSON weights + pure NumPy/math).
- Sub-0.05 ms latency per call.
- Strict fail-safe: only activates for intervals with `gate_pass=True`, Clean FX only
  (never OTC/rollover), and requires live subsecond telemetry (`SubsecTicks5s >= 1`
  and `0 <= SubsecLastTickAgeMs <= 2000`) so offline/unit tests remain untouched.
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

# Canonical feature vocabulary shared identically between training and live serving.
META_CAL_ALL_FEATURES: List[str] = [
    "logit_ml_conf",
    "subsec_purity_pos",       # max(0, purity_aligned) -> late chase penalty
    "subsec_purity_neg",       # min(0, purity_aligned) -> micro pullback boost
    "subsec_purity_abs",
    "subsec_ret_1_5s_pos",     # max(0, ret_1_5s_aligned) -> immediate chase
    "subsec_ret_1_5s_neg",     # min(0, ret_1_5s_aligned) -> immediate dip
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

# Compact 7-feature core subset (ideal for lower-sample or noisier horizons like s15).
META_CAL_CORE_FEATURES: List[str] = [
    "logit_ml_conf",
    "subsec_purity_pos",
    "subsec_purity_neg",
    "subsec_ret_1_5s_pos",
    "subsec_ret_1_5s_neg",
    "subsec_ret_5s_aligned",
    "dxy_5s_aligned",
]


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


def build_live_meta_feature_map(
    base_ml_conf: float,
    direction: str,
    symbol: str,
    macro_context: Optional[Dict[str, Any]],
) -> Optional[Dict[str, float]]:
    """
    Extracts strictly causal meta-calibration features from `macro_context`.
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
    ta_score = _extract_ta_score(raw)

    pur_al = (purity_5s if purity_5s is not None else 0.0) * dir_sign
    ret15_al = min(max(ret_1_5s if ret_1_5s is not None else 0.0, -10.0), 10.0) * dir_sign
    ret5_al = min(max(ret_5s if ret_5s is not None else 0.0, -15.0), 15.0) * dir_sign
    dxy5_al = min(max(dxy_5s if dxy_5s is not None else 0.0, -10.0), 10.0) * usd_sign * dir_sign
    ppos_al = ((price_pos if price_pos is not None else 0.5) - 0.5) * dir_sign

    hr_val = float(hour_utc) if hour_utc is not None else 12.0
    hr_rad = 2.0 * math.pi * hr_val / 24.0
    hr_int = int(round(hr_val)) % 24
    # Matches TradeOutcomeTracker.ComputeSession: LONDON = 07:00..12:59 UTC
    is_london = 1.0 if (7 <= hr_int < 13) else 0.0

    feats: Dict[str, float] = {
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
        "price_entropy": min(max(entropy, 0.0), 3.0) if entropy is not None else float("nan"),
        "hr_sin": math.sin(hr_rad),
        "hr_cos": math.cos(hr_rad),
        "is_london_sess": is_london,
        "ta_aligned": min(max(ta_score if ta_score is not None else 0.0, -1.0), 1.0) * dir_sign,
    }
    return feats


class MetaCalibrator:
    """Thread-safe pure-NumPy second-stage confidence calibrator."""

    _instance: Optional["MetaCalibrator"] = None
    _lock = threading.Lock()

    def __init__(self, config_path: str = DEFAULT_META_CAL_PATH):
        self.config_path = config_path
        self.meta: Dict[str, Any] = {}
        self.intervals: Dict[str, Dict[str, Any]] = {}
        self._load()

    @classmethod
    def get_instance(cls) -> "MetaCalibrator":
        with cls._lock:
            if cls._instance is None:
                cls._instance = cls()
            return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        with cls._lock:
            cls._instance = None

    def _load(self) -> None:
        if not os.path.exists(self.config_path):
            return
        try:
            with open(self.config_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.meta = data
            raw_ivs = data.get("intervals") or {}
            for iv, spec in raw_ivs.items():
                if not spec.get("gate_pass"):
                    continue
                feats = spec.get("features") or []
                coef = np.asarray(spec.get("coef") or [], dtype=np.float64)
                meds = np.asarray(spec.get("medians") or [], dtype=np.float64)
                mean = np.asarray(spec.get("mean") or [], dtype=np.float64)
                scale = np.asarray(spec.get("scale") or [], dtype=np.float64)
                if not feats or not (len(feats) == len(coef) == len(meds) == len(mean) == len(scale)):
                    continue
                self.intervals[iv] = {
                    "features": list(feats),
                    "coef": coef,
                    "intercept": float(spec.get("intercept", 0.0)),
                    "medians": meds,
                    "mean": mean,
                    "scale": np.maximum(scale, 1e-6),
                    "blend_weight": float(np.clip(spec.get("blend_weight", 1.0), 0.0, 1.0)),
                    "min_prob": float(spec.get("min_prob", 0.50)),
                    "max_prob": float(spec.get("max_prob", 0.78)),
                    "model_name": str(spec.get("model_name", "meta_lr_v1")),
                }
        except Exception as exc:
            print(f"[MetaCalibrator] Load warning: {exc}")
            self.intervals.clear()

    def is_active_for(self, interval: Optional[str]) -> bool:
        return bool(interval) and interval in self.intervals

    def calibrate(
        self,
        interval: str,
        base_ml_conf: float,
        direction: str,
        symbol: str,
        macro_context: Optional[Dict[str, Any]],
    ) -> Tuple[float, bool, Dict[str, Any]]:
        """
        Returns `(calibrated_conf, was_applied, telemetry_info)`.
        Strictly preserves direction; adjusts confidence smoothly in `[min_prob, max_prob]`.
        """
        spec = self.intervals.get(interval)
        if spec is None:
            return (float(base_ml_conf), False, {})

        feat_map = build_live_meta_feature_map(base_ml_conf, direction, symbol, macro_context)
        if feat_map is None:
            return (float(base_ml_conf), False, {})

        feats: Sequence[str] = spec["features"]
        x = np.empty(len(feats), dtype=np.float64)
        for i, name in enumerate(feats):
            v = feat_map.get(name, float("nan"))
            x[i] = v if math.isfinite(v) else spec["medians"][i]

        z = np.clip((x - spec["mean"]) / spec["scale"], -5.0, 5.0)
        logit_val = float(np.dot(z, spec["coef"]) + spec["intercept"])
        p_meta = _sigmoid_scalar(logit_val)

        # Blend with base calibrated confidence (configurable per-TF shrinkage)
        w = spec["blend_weight"]
        p_out = w * p_meta + (1.0 - w) * float(base_ml_conf)

        # Keep calibrated confidence honest: never invert direction, clamp to validated bounds
        p_out = float(min(max(p_out, spec["min_prob"]), spec["max_prob"]))

        # Attribute top signed shift contributor (excluding base logit_ml_conf)
        contribs = z * spec["coef"]
        top_shift = None
        best_abs = 0.0
        for i, name in enumerate(feats):
            if name == "logit_ml_conf":
                continue
            if abs(contribs[i]) > best_abs:
                best_abs = abs(contribs[i])
                top_shift = f"{name}:{contribs[i]:+.2f}"

        info = {
            "meta_model": spec["model_name"],
            "meta_raw_prob": round(float(p_meta), 4),
            "meta_delta_pp": round((p_out - float(base_ml_conf)) * 100.0, 2),
            "meta_top_driver": top_shift,
        }
        return (p_out, True, info)
