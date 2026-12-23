import json
import os
import sys

import numpy as np
import pandas as pd
import pytest

ML_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ML_DIR not in sys.path:
    sys.path.insert(0, ML_DIR)

import evaluate_shadow_exam as ese


def test_unit_pnl_and_max_drawdown():
    wins = np.array([1, 0, 0, 1])
    payouts = np.array([85.0, 85.0, 80.0, 90.0])
    pnl = ese.compute_unit_pnl(wins, payouts)
    assert np.allclose(pnl, [0.85, -1.0, -1.0, 0.90])
    # Equity: 0.85 -> -0.15 -> -1.15 -> -0.25; peak 0.85 -> trough -1.15 => DD = 2.0
    assert ese.compute_max_drawdown(pnl) == pytest.approx(2.0, abs=1e-9)


def test_direction_disagreement_and_click_delay_flip():
    df_raw = pd.DataFrame(
        [
            {
                "id": "t1",
                "created_at": "2026-12-21T10:00:00Z",
                "asset": "EUR/USD",
                "timeframe": "s15",
                "direction": "BUY",
                "probability": 68.0,  # percent scale
                "entry_price": 1.1000,
                "exit_price": 1.0990,  # price went down -> BUY lost, PUT won
                "was_win": False,
                "ml_prob": 0.68,
                "payout": 85.0,
                "shadow_challenger_dir": "PUT",
                "shadow_challenger_prob": 0.67,
                "click_delay_json": json.dumps({"fix_1s": 0, "roll_2s": 0}),
            },
            {
                "id": "t2",
                "created_at": "2026-12-21T11:00:00Z",
                "asset": "GBPJPY_PO",
                "timeframe": "s5",
                "direction": "SHADOW_PUT",
                "probability": 0.66,  # 0..1 scale
                "entry_price": 195.00,
                "exit_price": 194.90,  # price went down -> PUT won
                "was_win": True,
                "ml_prob": 0.34,
                "payout": 0.82,  # fraction scale
                "shadow_challenger_dir": "PUT",
                "shadow_challenger_prob": 0.66,
                "click_delay_json": {"fix_1s": 1, "roll_2s": 1},
            },
        ]
    )

    df = ese.prepare_dataframe(df_raw)
    assert df.loc[0, "asset_norm"] == "EURUSD"
    assert bool(df.loc[0, "is_core7"]) is True
    assert df.loc[0, "champ_prod_conf"] == pytest.approx(0.68)
    assert df.loc[0, "champ_prod_win"] == 0
    assert df.loc[0, "chall_win"] == 1  # PUT won when price fell
    assert df.loc[0, "cd_champ_prod_roll_2s"] == 0
    assert df.loc[0, "cd_chall_roll_2s"] == 1  # flipped for opposite dir

    assert df.loc[1, "asset_norm"] == "GBPJPY"
    assert bool(df.loc[1, "is_jpy_cross"]) is True
    assert bool(df.loc[1, "is_core7"]) is False
    assert df.loc[1, "payout_pct"] == pytest.approx(82.0)
    assert df.loc[1, "champ_prod_dir"] == "PUT"
    assert df.loc[1, "champ_ml_dir"] == "PUT"
    assert df.loc[1, "champ_ml_conf"] == pytest.approx(0.66)
    assert df.loc[1, "chall_win"] == 1
    assert df.loc[1, "cd_chall_roll_2s"] == 1


def test_cli_end_to_end_csv_and_json_out(tmp_path):
    rng = np.random.default_rng(7)
    rows = []
    days = ["2026-12-21", "2026-12-22", "2026-12-23"]
    for i in range(60):
        day = days[i % 3]
        asset = "EURUSD" if i % 5 != 0 else "GBPJPY"
        win = bool(i % 3 != 0)  # 66.7% WR
        rows.append(
            {
                "id": f"id_{i}",
                "created_at": f"{day}T12:{i % 60:02d}:00Z",
                "asset": asset,
                "timeframe": "s15" if i % 2 == 0 else "s30",
                "direction": "BUY",
                "probability": 66.0,
                "entry_price": 1.1000,
                "exit_price": 1.1005 if win else 1.0995,
                "was_win": win,
                "ml_prob": 0.66,
                "payout": 84.0,
                "shadow_challenger_dir": "BUY",
                "shadow_challenger_prob": 0.67,
                "click_delay_json": json.dumps(
                    {
                        "fix_1s": int(win),
                        "roll_1s": int(win),
                        "roll_2s": int(win and rng.random() > 0.05),
                        "roll_3s": int(win and rng.random() > 0.10),
                    }
                ),
            }
        )

    csv_path = tmp_path / "exam.csv"
    json_path = tmp_path / "report.json"
    pd.DataFrame(rows).to_csv(csv_path, index=False)

    rc = ese.main(
        [
            "--csv",
            str(csv_path),
            "--json-out",
            str(json_path),
            "--bootstrap",
            "200",
        ]
    )
    assert rc == 0
    assert json_path.is_file()
    report = json.loads(json_path.read_text(encoding="utf-8"))
    assert report["counts"]["scored_tradable_all_fx"] == 60
    assert report["counts"]["scored_tradable_core7"] == 48
    assert report["counts"]["scored_tradable_jpy_crosses"] == 12
    assert len(report["day_breakdown"]) == 3
    ch_65 = report["core7"]["thresholds"]["0.65"]["models"]["Shadow Chall"]
    assert ch_65["n"] == 48
    assert ch_65["ev_pct"] > 0.0
