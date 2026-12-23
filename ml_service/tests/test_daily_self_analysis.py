import os
import sys

import numpy as np
import pandas as pd

ML_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ML_DIR not in sys.path:
    sys.path.insert(0, ML_DIR)

import daily_self_analysis as dsa


def test_build_daily_report_metrics_and_clusters():
    rows = []
    for i in range(60):
        # High entropy (> 1.2) loses, low entropy wins -> tree should detect cluster
        high_ent = i < 20
        win = not high_ent
        rows.append(
            {
                "created_at": f"2026-12-23T{10 + (i % 8):02d}:{i % 60:02d}:00Z",
                "asset": "EURUSD" if i % 2 == 0 else "AUDUSD",
                "timeframe": "s15" if i % 3 == 0 else "s5",
                "direction": "BUY",
                "probability": 68.0 if i < 50 else 62.0,
                "ml_prob": 0.68 if i < 50 else 0.62,
                "was_win": win,
                "payout": 84.0,
                "adx_at_signal": 35.0 if high_ent else 18.0,
                "price_entropy": 1.35 if high_ent else 0.65,
                "price_position_pct": 0.50,
                "hour_utc": 10 + (i % 8),
                "subsec_ticks_5s": 10.0,
                "subsec_purity_5s": 0.6,
                "roll_2s": 1.0 if win else 0.0,
                "roll_3s": 1.0 if win else 0.0,
            }
        )

    df = pd.DataFrame(rows)
    paper = [{"account_mode": "HUMAN_SIM", "total": 12, "wins": 8, "losses": 4, "pnl_usd": 2.72}]
    md, metrics = dsa.build_daily_report("2026-12-23", df, paper_rows=paper, click_delay_total=36_000)

    assert metrics["hi65_n"] == 50
    assert metrics["missed_60_64_n"] == 10
    assert metrics["roll2s_n"] == 50
    assert metrics["confidence_coverage"]["cov_60_pct"] == 100.0
    assert metrics["confidence_coverage"]["cov_65_pct"] > 80.0
    assert len(metrics["confidence_coverage"]["buckets"]) >= 2
    assert len(metrics["loss_clusters"]) >= 1
    assert "HUMAN_SIM" in md
    assert "Sharpness / Coverage" in md
    assert "36,000 / 80,000" in md
