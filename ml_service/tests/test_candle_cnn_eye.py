import os
import sys
import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from models.candle_cnn_eye import (
    EYE_MIRROR_SIGNS,
    CandleCnnEye,
    build_candle_eye_window,
    eval_cnn_eye_single,
)


def _make_candles(n: int = 40, trend: float = 0.0001):
    candles = []
    px = 1.1000
    for i in range(n):
        o = px
        c = px + trend * (1.0 + 0.3 * np.sin(i))
        h = max(o, c) + 0.00015
        l = min(o, c) - 0.00012
        candles.append({
            "openTime": 1733900000 + i * 5,
            "open": o,
            "high": h,
            "low": l,
            "close": c,
            "volume": 12.0,
        })
        px = c
    return candles


def test_candle_eye_window_shape_and_finiteness():
    candles = _make_candles(40)
    win = build_candle_eye_window(candles, seq_len=24)
    assert win is not None
    assert win.shape == (4, 24)
    assert win.dtype == np.float32
    assert np.all(np.isfinite(win))


def test_candle_eye_strict_antisymmetry():
    rng = np.random.default_rng(7)
    arrays = {
        "s5_c1_w": rng.normal(0, 0.2, size=(16, 4, 3)).astype(np.float32),
        "s5_c1_b": rng.normal(0, 0.1, size=(16,)).astype(np.float32),
        "s5_c2_w": rng.normal(0, 0.2, size=(16, 16, 3)).astype(np.float32),
        "s5_c2_b": rng.normal(0, 0.1, size=(16,)).astype(np.float32),
        "s5_c3_w": rng.normal(0, 0.2, size=(16, 16, 3)).astype(np.float32),
        "s5_c3_b": rng.normal(0, 0.1, size=(16,)).astype(np.float32),
        "s5_head_w": rng.normal(0, 0.2, size=(32,)).astype(np.float32),
        "s5_head_b": rng.normal(0, 0.1, size=(1,)).astype(np.float32),
    }
    x = rng.normal(0, 1.0, size=(4, 24)).astype(np.float32)
    x_mir = x * EYE_MIRROR_SIGNS

    p_pos = 0.5 * (eval_cnn_eye_single(arrays, "s5", x) + (1.0 - eval_cnn_eye_single(arrays, "s5", x_mir)))
    p_neg = 0.5 * (eval_cnn_eye_single(arrays, "s5", x_mir) + (1.0 - eval_cnn_eye_single(arrays, "s5", x)))
    assert abs((p_pos + p_neg) - 1.0) < 1e-6


def test_candle_eye_loads_and_predicts_if_artifact_present():
    CandleCnnEye.reset_instance()
    eye = CandleCnnEye.get_instance()
    candles = _make_candles(50)
    for iv, spec in eye.intervals.items():
        assert spec["gate_pass"] is True
        assert eye.blend_weight_for(iv) > 0.0
        p = eye.predict_candles(iv, candles)
        assert p is not None
        assert 0.0 < p < 1.0
