"""Unit tests for Confidence 2.0 MetaCalibrator and SubminuteQuantPredictor integration."""

import math
import os
import sys

import numpy as np
import pytest

ML_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ML_DIR not in sys.path:
    sys.path.insert(0, ML_DIR)

from models.meta_calibrator import DEFAULT_META_CAL_PATH, MetaCalibrator, build_live_meta_feature_map
from models.subminute_quant_predictor import SubminuteQuantPredictor


def _make_macro_ctx(
    purity: float = -0.35,
    ret15: float = -0.30,
    ret5: float = -0.50,
    accel: float = 0.60,
    ticks5: int = 10,
    age_ms: float = 250.0,
    dxy5: float = -0.40,
    price_pos: float = 0.35,
    adx: float = 22.0,
    entropy: float = 0.65,
    hour_utc: int = 10,
    ta_score: float = -0.10,
):
    return {
        "SubsecTicks5s": ticks5,
        "SubsecLastTickAgeMs": age_ms,
        "SubsecDirPurity5s": purity,
        "SubsecRet1_5sBps": ret15,
        "SubsecRet5sBps": ret5,
        "SubsecAccel1_5s": accel,
        "DxyMomentum5sBps": dxy5,
        "PricePositionPct": price_pos,
        "Adx": adx,
        "PriceEntropy": entropy,
        "HourUtc": hour_utc,
        "Ta": {"Score": ta_score},
    }


def _make_synthetic_candles(n: int = 140, step_sec: int = 5, start_ts: int = 1796200000):
    # start_ts = 2026-12-02 ~08:26 UTC (clean weekday FX)
    rng = np.random.default_rng(42)
    prices = 1.1000 + np.cumsum(rng.normal(0.0, 0.00012, size=n))
    candles = []
    for i in range(n):
        o = float(prices[i])
        c = float(prices[i] + rng.normal(0.0, 0.00006))
        h = max(o, c) + abs(float(rng.normal(0.0, 0.00004)))
        l = min(o, c) - abs(float(rng.normal(0.0, 0.00004)))
        candles.append(
            {
                "openTime": start_ts + i * step_sec,
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": 12.0,
            }
        )
    return candles


def test_meta_calibrator_artifact_loaded_and_valid():
    assert os.path.exists(DEFAULT_META_CAL_PATH), "meta_calibrator_v1.json must exist"
    MetaCalibrator.reset_instance()
    cal = MetaCalibrator.get_instance()
    for tf in ("s5", "s10", "s15", "s30"):
        assert cal.is_active_for(tf), f"Expected MetaCalibrator active for {tf}"
    # 1min stale pre-upgrade meta override is intentionally gated off so upgraded subminute_quant_v7 base runs cleanly
    assert not cal.is_active_for("1min"), "Expected stale 1min meta override gated off pending unbiased v4 retrain"


def test_meta_calibrator_exact_buy_put_antisymmetry():
    cal = MetaCalibrator.get_instance()
    for tf in ("s5", "s10", "s15", "s30"):
        ctx_buy = _make_macro_ctx(purity=-0.40, ret15=-0.25, ret5=-0.50, dxy5=-0.45, price_pos=0.30, ta_score=-0.20)
        ctx_put = _make_macro_ctx(purity=+0.40, ret15=+0.25, ret5=+0.50, dxy5=+0.45, price_pos=0.70, ta_score=+0.20)
        p_buy, ok_b, _ = cal.calibrate(tf, 0.65, "BUY", "EURUSD", ctx_buy)
        p_put, ok_p, _ = cal.calibrate(tf, 0.65, "PUT", "EURUSD", ctx_put)
        assert ok_b and ok_p
        assert abs(p_buy - p_put) < 1e-12, f"Antisymmetry broken on {tf}: BUY={p_buy} vs PUT={p_put}"


def test_meta_calibrator_penalizes_late_chase_vs_pullback():
    cal = MetaCalibrator.get_instance()
    for tf in ("s5", "s10"):
        pullback_ctx = _make_macro_ctx(purity=-0.45, ret15=-0.35, ret5=-0.60, dxy5=-0.40)
        chase_ctx = _make_macro_ctx(purity=+0.45, ret15=+0.35, ret5=+0.60, dxy5=+0.40)
        p_pull, ok1, _ = cal.calibrate(tf, 0.65, "BUY", "EURUSD", pullback_ctx)
        p_chase, ok2, _ = cal.calibrate(tf, 0.65, "BUY", "EURUSD", chase_ctx)
        assert ok1 and ok2
        assert p_pull > p_chase + 0.04, f"Expected pullback ({p_pull:.4f}) >> chase ({p_chase:.4f}) on {tf}"


def test_meta_calibrator_failsafe_on_missing_or_stale_subsec():
    cal = MetaCalibrator.get_instance()
    # Missing macro_context -> no-op
    p0, ok0, _ = cal.calibrate("s5", 0.64, "BUY", "EURUSD", None)
    assert not ok0 and p0 == 0.64
    # Stale ticks (> 2000 ms) -> no-op
    p1, ok1, _ = cal.calibrate("s5", 0.64, "BUY", "EURUSD", _make_macro_ctx(age_ms=3500.0))
    assert not ok1 and p1 == 0.64
    # Zero ticks -> no-op
    p2, ok2, _ = cal.calibrate("s5", 0.64, "BUY", "EURUSD", _make_macro_ctx(ticks5=0))
    assert not ok2 and p2 == 0.64


def test_predictor_integration_telemetry_and_otc_bypass():
    pred = SubminuteQuantPredictor.get_instance()
    if not pred.is_available_for("s5"):
        pytest.skip("SubminuteQuantPredictor s5 bundle not loaded")

    candles = _make_synthetic_candles(140, step_sec=5, start_ts=1796200000)

    # 1. Without macro_context: meta_calibrated must be False, epistemic fields present
    res_no_ctx = pred.predict("EURUSD", "s5", candles)
    assert res_no_ctx is not None
    _, conf_base, _, _, raw_base, det_base = res_no_ctx
    assert det_base["meta_calibrated"] is False
    assert 0.0 <= det_base["expert_std"] <= 0.5
    assert 0.0 <= det_base["expert_agreement"] <= 1.0
    expected_raw = det_base["base_ml_prob"]
    if det_base["expert_agreement"] < 0.99:
        expected_raw = 0.50 + 0.65 * (expected_raw - 0.50)
    assert math.isclose(expected_raw, raw_base, abs_tol=1e-4)

    # 2. With live macro_context on clean FX: meta_calibrated must be True, base_ml_prob preserved
    res_live = pred.predict("EURUSD", "s5", candles, macro_context=_make_macro_ctx())
    assert res_live is not None
    _, conf_live, _, _, _, det_live = res_live
    assert det_live["meta_calibrated"] is True
    assert 0.50 <= conf_live <= 0.80
    assert abs(det_live["base_ml_prob"] - det_base["base_ml_prob"]) < 0.02

    # 3. Explicit OTC symbol must NEVER trigger FX MetaCalibrator
    res_otc = pred.predict("EURUSD_OTC", "s5", candles, macro_context=_make_macro_ctx())
    assert res_otc is not None
    _, _, _, _, _, det_otc = res_otc
    assert det_otc["meta_calibrated"] is False

    # 4. MacroContext IsOtc=True (e.g. 20:45-20:59 UTC broker OTC switch) must NEVER trigger FX MetaCalibrator
    otc_ctx = dict(_make_macro_ctx())
    otc_ctx["IsOtc"] = True
    res_mc_otc = pred.predict("EURUSD", "s5", candles, macro_context=otc_ctx)
    assert res_mc_otc is not None
    _, _, _, _, _, det_mc_otc = res_mc_otc
    assert det_mc_otc["meta_calibrated"] is False


def test_directional_meta_calibrator_exact_mirror_invariance():
    MetaCalibrator.reset_instance()
    cal = MetaCalibrator.get_instance()
    for tf in ("s5", "s10", "s15", "s30", "1min"):
        if not cal.is_active_for(tf) or cal.intervals.get(tf, {}).get("mode") != "directional":
            continue
        for sym, hr, adx, agree in [("EURUSD", 2, 18.0, 1.0), ("USDJPY", 14, 42.0, 0.6)]:
            ctx_pos = _make_macro_ctx(
                purity=+0.60, ret15=+0.45, ret5=+0.90, dxy5=+0.30,
                price_pos=0.75, ta_score=+0.35, hour_utc=hr, adx=adx,
            )
            ctx_pos["SavGolVelocityBps"] = +0.25
            ctx_neg = _make_macro_ctx(
                purity=-0.60, ret15=-0.45, ret5=-0.90, dxy5=-0.30,
                price_pos=0.25, ta_score=-0.35, hour_utc=hr, adx=adx,
            )
            ctx_neg["SavGolVelocityBps"] = -0.25

            d1, c1, ok1, info1 = cal.calibrate_directional(
                tf, 0.56, "BUY", sym, ctx_pos, raw_p_up=0.56, expert_agreement=agree
            )
            d2, c2, ok2, info2 = cal.calibrate_directional(
                tf, 0.56, "PUT", sym, ctx_neg, raw_p_up=0.44, expert_agreement=agree
            )
            assert ok1 and ok2
            assert d1 != d2, f"Expected exact mirror direction flip on {tf}/{sym}: {d1} vs {d2}"
            assert abs(c1 - c2) < 1e-12, f"Expected identical mirror confidence on {tf}/{sym}: {c1} vs {c2}"
            assert info1.get("meta_mode") == "directional" and info2.get("meta_mode") == "directional"


def test_meta_calibrator_v4_payout_sensor_and_1m_failsafe():
    from models.meta_calibrator import build_live_directional_meta_feature_map, build_live_meta_feature_map

    MetaCalibrator.reset_instance()
    cal = MetaCalibrator.get_instance()
    # 1. 1min stale meta override must fail-safe cleanly without inflating Asian breakout confidence
    ctx = _make_macro_ctx(purity=+0.75, ret15=+0.60, ret5=+0.80, dxy5=+0.20, hour_utc=2, adx=43.0)
    ctx["SavGolVelocityBps"] = +0.30
    ctx["Payout"] = 68.0
    _, conf, applied, _ = cal.calibrate_directional("1min", 0.54, "PUT", "EURUSD", ctx, raw_p_up=0.46, expert_agreement=0.8)
    assert not applied
    assert conf == 0.54

    # 2. v4 broker payout implied-volatility sensor populates cleanly with exact odd symmetry
    fm_conf = build_live_meta_feature_map(0.62, "BUY", "EURUSD", ctx)
    assert fm_conf is not None
    assert fm_conf["is_high_payout"] == 0.0
    assert math.isclose(fm_conf["payout_norm"], (68.0 - 80.0) / 15.0, abs_tol=1e-9)

    ctx_neg = _make_macro_ctx(purity=-0.75, ret15=-0.60, ret5=-0.80, dxy5=-0.20, hour_utc=2, adx=43.0)
    ctx_neg["SavGolVelocityBps"] = -0.30
    ctx_neg["Payout"] = 68.0
    fm_pos = build_live_directional_meta_feature_map(0.58, "EURUSD", ctx)
    fm_neg = build_live_directional_meta_feature_map(0.42, "EURUSD", ctx_neg)
    assert fm_pos is not None and fm_neg is not None
    assert math.isclose(fm_pos["t_pur_lowpay"], -fm_neg["t_pur_lowpay"], abs_tol=1e-12)
    assert math.isclose(fm_pos["t_r15_lowpay"], -fm_neg["t_r15_lowpay"], abs_tol=1e-12)
    assert fm_pos["payout_norm"] == fm_neg["payout_norm"]

    # 3. Verified v4 digital-mind sensors (BB squeeze, tick flood, :55 minute end, :00/:59 hour boundary, episodic cold streak)
    ctx_sensors = _make_macro_ctx(ticks5=18, purity=+0.50, ret15=+0.40, ret5=+0.50, dxy5=+0.20, hour_utc=10, adx=22.0)
    ctx_sensors.update({
        "MinuteUtc": 59,
        "SecondUtc": 56,
        "BbSqueeze": True,
        "RecentPairWr": 0.20,
        "RecentPairLosses": 3,
    })
    sm_conf = build_live_meta_feature_map(0.64, "BUY", "EURUSD", ctx_sensors)
    sm_dir = build_live_directional_meta_feature_map(0.64, "EURUSD", ctx_sensors)
    assert sm_conf is not None and sm_dir is not None
    for sm in (sm_conf, sm_dir):
        assert sm["bb_squeeze"] == 1.0
        assert sm["is_tick_flood"] == 1.0
        assert sm["is_min_end_55"] == 1.0
        assert sm["is_hour_boundary"] == 1.0
        assert sm["is_cold_streak"] == 1.0
        assert math.isclose(sm["pair_recent_wr_c"], 0.20 - 0.65, abs_tol=1e-9)
