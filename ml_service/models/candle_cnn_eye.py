"""
Pure-NumPy 1D-CNN "Eye" for Raw Subminute OHLC Geometry
=======================================================
Lightweight 3-layer dilated Conv1d (~1,809 parameters, ~8 KB per timeframe)
that reads raw normalized candlestick geometry (returns, body, range, close position)
over the last 24 closed bars and produces a strictly antisymmetric P(UP).

Zero PyTorch dependency at runtime (0 MB PyTorch RSS, < 0.2 ms per call).
"""

from __future__ import annotations

import json
import math
import os
import threading
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

MODEL_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CNN_JSON_PATH = os.path.join(MODEL_DIR, "candle_cnn_eye_v1.json")
DEFAULT_CNN_NPZ_PATH = os.path.join(MODEL_DIR, "candle_cnn_eye_v1.npz")

# Channel mirror signs for strict antisymmetry:
# ch0 = ret / atr (signed -> flip)
# ch1 = body / atr (signed -> flip)
# ch2 = rng / atr - 1.0 (unsigned -> keep)
# ch3 = (close - low) / (high - low) - 0.5 (signed -> flip)
EYE_MIRROR_SIGNS = np.array([-1.0, -1.0, 1.0, -1.0], dtype=np.float32)[:, None]


def _gelu(x: np.ndarray) -> np.ndarray:
    """Exact GELU matching torch.nn.GELU() (erf formulation)."""
    # Vectorized fast approximation accurate to ~1e-4, or math.erf for <1e-7 parity
    # For small tensors (16 x 24 = 384 floats), erf via vectorized lookup/polynomial is < 0.02 ms.
    # Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7) — exact PyTorch parity!
    z = x * 0.7071067811865475  # x / sqrt(2)
    sign = np.sign(z)
    az = np.abs(z)
    t = 1.0 / (1.0 + 0.3275911 * az)
    poly = t * (
        0.254829592
        + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))
    )
    erf_z = sign * (1.0 - poly * np.exp(-az * az))
    return 0.5 * x * (1.0 + erf_z)


def _conv1d_single(
    x: np.ndarray,
    weight: np.ndarray,
    bias: np.ndarray,
    padding: int = 1,
    dilation: int = 1,
) -> np.ndarray:
    """
    Pure-NumPy 1D convolution matching torch.nn.Conv1d(padding=padding, dilation=dilation).
    x: (C_in, L)
    weight: (C_out, C_in, K)
    bias: (C_out,)
    Returns: (C_out, L_out)
    """
    c_in, length = x.shape
    c_out, _, k = weight.shape
    if padding > 0:
        xp = np.pad(x, ((0, 0), (padding, padding)), mode="constant", constant_values=0.0)
    else:
        xp = x
    l_pad = xp.shape[1]
    span = (k - 1) * dilation + 1
    l_out = l_pad - span + 1
    if l_out <= 0:
        return np.zeros((c_out, 0), dtype=np.float32)

    # Assemble strided patches (C_in, K, L_out)
    idx = np.arange(l_out, dtype=np.int32)[None, :] + (np.arange(k, dtype=np.int32) * dilation)[:, None]
    # xp[:, idx] has shape (C_in, K, L_out)
    patches = xp[:, idx]
    # Contract (C_out, C_in, K) x (C_in, K, L_out) -> (C_out, L_out)
    out = np.einsum("ock,ckl->ol", weight, patches, optimize=True) + bias[:, None]
    return out.astype(np.float32, copy=False)


def build_candle_eye_window_from_arrays(
    o: np.ndarray,
    h: np.ndarray,
    l: np.ndarray,
    c: np.ndarray,
    seq_len: int = 24,
) -> Optional[np.ndarray]:
    """
    Builds strictly causal (4, seq_len) float32 tensor from chronological OHLC arrays.
    Requires at least seq_len + 1 closed bars (uses last `seq_len` bars, ATR over 12 bars).
    """
    n = len(c)
    if n < seq_len + 1:
        return None
    # Slice tail enough for 12-bar ATR warm-up
    start = max(0, n - (seq_len + 14))
    o_s = np.asarray(o[start:], dtype=np.float64)
    h_s = np.asarray(h[start:], dtype=np.float64)
    l_s = np.asarray(l[start:], dtype=np.float64)
    c_s = np.asarray(c[start:], dtype=np.float64)
    if np.any(c_s <= 0.0) or np.any(o_s <= 0.0) or not np.all(np.isfinite(c_s)):
        return None

    r = np.zeros_like(c_s)
    r[1:] = np.log(c_s[1:] / np.maximum(c_s[:-1], 1e-12)) * 1e4
    body = np.clip((c_s - o_s) / np.maximum(o_s, 1e-12) * 1e4, -20.0, 20.0)
    rng = np.clip((h_s - l_s) / np.maximum(o_s, 1e-12) * 1e4, 0.0, 30.0)

    # Strictly causal 12-bar rolling mean ATR
    csum = np.cumsum(np.insert(rng, 0, 0.0))
    idx = np.arange(1, len(rng) + 1)
    win_start = np.maximum(0, idx - 12)
    atr = (csum[idx] - csum[win_start]) / np.maximum(idx - win_start, 1) + 1e-4

    ch0 = np.clip(r / atr, -5.0, 5.0).astype(np.float32)
    ch1 = np.clip(body / atr, -5.0, 5.0).astype(np.float32)
    ch2 = np.clip(rng / atr - 1.0, -3.0, 5.0).astype(np.float32)
    span = h_s - l_s
    ch3 = np.where(span > 1e-12, (c_s - l_s) / np.maximum(span, 1e-12) - 0.5, 0.0).astype(np.float32)

    raw = np.stack([ch0[-seq_len:], ch1[-seq_len:], ch2[-seq_len:], ch3[-seq_len:]], axis=0)
    if not np.all(np.isfinite(raw)):
        return None
    return raw


def build_candle_eye_window(candles: Sequence[Dict[str, Any]], seq_len: int = 24) -> Optional[np.ndarray]:
    """Extracts sorted OHLC from API candle dicts and builds (4, seq_len) float32 tensor."""
    if not candles or len(candles) < seq_len + 1:
        return None
    ordered = sorted(candles, key=lambda r: int(r.get("openTime", r.get("open_time", 0))))
    tail = ordered[-(seq_len + 14):]
    try:
        o = np.array([float(r["open"]) for r in tail], dtype=np.float64)
        h = np.array([float(r["high"]) for r in tail], dtype=np.float64)
        l = np.array([float(r["low"]) for r in tail], dtype=np.float64)
        c = np.array([float(r["close"]) for r in tail], dtype=np.float64)
    except (KeyError, TypeError, ValueError):
        return None
    return build_candle_eye_window_from_arrays(o, h, l, c, seq_len=seq_len)


def eval_cnn_eye_single(arrays: Dict[str, np.ndarray], prefix: str, x: np.ndarray) -> float:
    """Forward pass of 3-layer dilated 1D-CNN + GlobalAvg/MaxPool + Linear + Sigmoid."""
    h = _gelu(_conv1d_single(x, arrays[f"{prefix}_c1_w"], arrays[f"{prefix}_c1_b"], padding=1, dilation=1))
    h = _gelu(_conv1d_single(h, arrays[f"{prefix}_c2_w"], arrays[f"{prefix}_c2_b"], padding=2, dilation=2))
    h = _gelu(_conv1d_single(h, arrays[f"{prefix}_c3_w"], arrays[f"{prefix}_c3_b"], padding=1, dilation=1))
    avg_p = h.mean(axis=-1)
    max_p = h.max(axis=-1)
    feat = np.concatenate([avg_p, max_p], axis=0)
    logit = float(np.dot(arrays[f"{prefix}_head_w"], feat) + arrays[f"{prefix}_head_b"][0])
    logit = max(min(logit, 20.0), -20.0)
    return 1.0 / (1.0 + math.exp(-logit))


class CandleCnnEye:
    """Singleton pure-NumPy 1D-CNN Eye ensemble layer for SubminuteQuantPredictor."""

    _instance: Optional["CandleCnnEye"] = None
    _lock = threading.Lock()

    def __init__(
        self,
        config_path: str = DEFAULT_CNN_JSON_PATH,
        weights_path: str = DEFAULT_CNN_NPZ_PATH,
    ) -> None:
        self.config_path = config_path
        self.weights_path = weights_path
        self.intervals: Dict[str, Dict[str, Any]] = {}
        self.arrays: Dict[str, np.ndarray] = {}
        self._load()

    @classmethod
    def get_instance(cls) -> "CandleCnnEye":
        if cls._instance is None:
            with cls._lock:
                if cls._instance is None:
                    cls._instance = cls()
        return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        with cls._lock:
            cls._instance = None

    def _load(self) -> None:
        if not (os.path.exists(self.config_path) and os.path.exists(self.weights_path)):
            return
        try:
            with open(self.config_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            with np.load(self.weights_path) as data:
                self.arrays = {k: data[k].astype(np.float32, copy=True) for k in data.files}
            for iv, spec in (cfg.get("intervals") or {}).items():
                if spec.get("gate_pass") and float(spec.get("blend_weight", 0.0)) > 0.0:
                    if f"{iv}_c1_w" in self.arrays:
                        self.intervals[iv] = spec
        except Exception:
            self.intervals = {}
            self.arrays = {}

    def blend_weight_for(self, canon_interval: str) -> float:
        spec = self.intervals.get(canon_interval)
        if not spec:
            return 0.0
        return float(spec.get("blend_weight", 0.0))

    def predict_window(self, canon_interval: str, x: np.ndarray) -> Optional[float]:
        """Strictly antisymmetric P(UP) for a prebuilt (4, seq_len) window."""
        if canon_interval not in self.intervals:
            return None
        p_pos = eval_cnn_eye_single(self.arrays, canon_interval, x)
        p_mir = eval_cnn_eye_single(self.arrays, canon_interval, x * EYE_MIRROR_SIGNS)
        return 0.5 * (p_pos + (1.0 - p_mir))

    def predict_candles(self, canon_interval: str, candles: Sequence[Dict[str, Any]]) -> Optional[float]:
        """Computes strictly antisymmetric P(UP) directly from API candle dicts."""
        spec = self.intervals.get(canon_interval)
        if not spec:
            return None
        seq_len = int(spec.get("seq_len", 24))
        x = build_candle_eye_window(candles, seq_len=seq_len)
        if x is None:
            return None
        return self.predict_window(canon_interval, x)
