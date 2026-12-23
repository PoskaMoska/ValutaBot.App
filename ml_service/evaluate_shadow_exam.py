"""
Evaluate 3-Day Live Shadow Challenger vs Champion Exam + Click-Delay Curve
==========================================================================
Read-only evaluation script against PostgreSQL `trade_outcomes` (or a saved CSV snapshot).

Metrics (per AGENTS.md quant discipline):
- Blind live OOS Payout-weighted EV on tradable trades (payout >= 80%)
- Champion Prod (`probability`, `direction`) vs Champion ML (`ml_prob`) vs Shadow Challenger (`shadow_challenger_prob`, `shadow_challenger_dir`)
- Core-7 clean FX (excluding JPY crosses GBPJPY/EURJPY/AUDJPY) + separate All-FX / JPY-cross view
- Day-by-day stability (UTC date), per-timeframe, per-asset, and agreement/disagreement matrix
- Bootstrap 95% CIs for EV, WR, and Challenger - Champion EV delta
- Calibration: ECE, Brier score, Log-Loss, reliability buckets
- Coverage, Cumulative PnL (units), Max Drawdown (units), RoMaD
- Click-delay decay curve (+0s, +1s, +2s, +3s, +5s) for both `fix_*` and `roll_*`

Usage (Windows PowerShell 5.1):
    $env:DATABASE_URL="postgresql://..."
    py ml_service/evaluate_shadow_exam.py --since 2026-12-20T21:00:00Z
    py ml_service/evaluate_shadow_exam.py --since 2026-12-20T21:00:00Z --save-csv exam_snapshot.csv --json-out exam_report.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

JPY_CROSSES = frozenset({"GBPJPY", "EURJPY", "AUDJPY"})

DEFAULT_SINCE_UTC = "2026-12-20T21:00:00Z"
DEFAULT_THRESHOLDS = (0.60, 0.62, 0.65, 0.68, 0.70)
DELAY_LAGS = (1, 2, 3, 5)

EVAL_SQL = """
SELECT
    id,
    created_at,
    verified_at,
    asset,
    timeframe,
    direction,
    probability,
    entry_price,
    exit_price,
    pnl_bps,
    was_win,
    ml_prob,
    ml_model_version,
    payout,
    is_otc,
    session,
    hour_utc,
    (ml_telemetry->>'shadow_challenger_dir') AS shadow_challenger_dir,
    (ml_telemetry->>'shadow_challenger_prob')::float AS shadow_challenger_prob,
    (ml_telemetry->>'base_ml_prob')::float AS base_ml_prob,
    (ml_telemetry->>'meta_calibrated')::boolean AS meta_calibrated,
    (ml_telemetry->'click_delay') AS click_delay_json
FROM trade_outcomes
WHERE created_at >= %(since)s
  AND (%(until)s IS NULL OR created_at <= %(until)s)
  AND is_otc = false
  AND was_win IS NOT NULL
  AND direction IN ('BUY', 'PUT', 'SHADOW_BUY', 'SHADOW_PUT')
ORDER BY created_at ASC
"""


def normalize_asset(asset: Any) -> str:
    s = str(asset or "").upper().strip()
    for suf in ("_OTC", "_PO", " OTC"):
        if s.endswith(suf):
            s = s[: -len(suf)]
    return s.replace("/", "").replace("-", "").replace(" ", "")


def normalize_direction(direction: Any) -> Optional[str]:
    d = str(direction or "").upper().strip()
    if d in ("BUY", "CALL", "SHADOW_BUY"):
        return "BUY"
    if d in ("PUT", "SELL", "SHADOW_PUT"):
        return "PUT"
    return None


def normalize_prob_01(val: Any) -> float:
    if val is None or (isinstance(val, float) and not math.isfinite(val)):
        return float("nan")
    try:
        x = float(val)
    except (TypeError, ValueError):
        return float("nan")
    if not math.isfinite(x):
        return float("nan")
    if x > 1.5:
        x /= 100.0
    return float(max(0.0, min(1.0, x)))


def normalize_payout_pct(val: Any) -> float:
    if val is None or (isinstance(val, float) and not math.isfinite(val)):
        return float("nan")
    try:
        x = float(val)
    except (TypeError, ValueError):
        return float("nan")
    if not math.isfinite(x) or x <= 0.0:
        return float("nan")
    if x <= 1.5:
        x *= 100.0
    return float(x)


def parse_click_delay(val: Any) -> Dict[str, int]:
    if val is None or (isinstance(val, float) and math.isnan(val)):
        return {}
    if isinstance(val, dict):
        raw = val
    elif isinstance(val, str) and val.strip():
        try:
            raw = json.loads(val)
        except json.JSONDecodeError:
            return {}
    else:
        return {}
    out: Dict[str, int] = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if v is not None:
                try:
                    out[str(k)] = int(v)
                except (TypeError, ValueError):
                    pass
    return out


def compute_unit_pnl(wins: np.ndarray, payouts_pct: np.ndarray) -> np.ndarray:
    """Binary option per-trade PnL for 1.0 unit stake: +payout/100 on win, -1.0 on loss."""
    w = wins.astype(float)
    p = payouts_pct.astype(float) / 100.0
    return np.where(w >= 0.5, p, -1.0)


def compute_max_drawdown(pnl: np.ndarray) -> float:
    if len(pnl) == 0:
        return 0.0
    equity = np.cumsum(pnl)
    peak = np.maximum.accumulate(np.concatenate(([0.0], equity)))[1:]
    dd = peak - equity
    return float(np.max(dd)) if len(dd) > 0 else 0.0


def compute_ece(probs: np.ndarray, wins: np.ndarray, n_bins: int = 6) -> float:
    """Expected Calibration Error on confidence range [0.50, 0.80] (or full [0, 1])."""
    mask = np.isfinite(probs) & np.isfinite(wins)
    p = probs[mask]
    y = wins[mask]
    if len(p) == 0:
        return float("nan")
    edges = np.linspace(0.50, 0.80, n_bins + 1)
    edges[-1] = 1.01
    edges[0] = 0.0
    ece = 0.0
    n = len(p)
    for i in range(n_bins):
        in_bin = (p >= edges[i]) & (p < edges[i + 1])
        cnt = int(np.sum(in_bin))
        if cnt > 0:
            ece += (cnt / n) * abs(float(np.mean(y[in_bin])) - float(np.mean(p[in_bin])))
    return float(ece)


def compute_brier_and_logloss(probs: np.ndarray, wins: np.ndarray) -> Tuple[float, float]:
    mask = np.isfinite(probs) & np.isfinite(wins)
    p = np.clip(probs[mask], 1e-6, 1.0 - 1e-6)
    y = wins[mask].astype(float)
    if len(p) == 0:
        return float("nan"), float("nan")
    brier = float(np.mean((p - y) ** 2))
    ll = float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p)))
    return brier, ll


def bootstrap_mean_ci(
    values: np.ndarray,
    n_boot: int = 2000,
    seed: int = 42,
    alpha: float = 0.05,
) -> Tuple[float, float]:
    arr = values[np.isfinite(values)]
    n = len(arr)
    if n < 2 or n_boot <= 0:
        m = float(np.mean(arr)) if n == 1 else float("nan")
        return m, m
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, n, size=(n_boot, n))
    means = np.mean(arr[idx], axis=1)
    lo = float(np.quantile(means, alpha / 2.0))
    hi = float(np.quantile(means, 1.0 - alpha / 2.0))
    return lo, hi


def bootstrap_diff_ev(
    pnl_a: np.ndarray,
    pnl_b: np.ndarray,
    n_boot: int = 2000,
    seed: int = 42,
    alpha: float = 0.05,
) -> Dict[str, float]:
    """Independent bootstrap for difference in mean EV: EV(A) - EV(B)."""
    a = pnl_a[np.isfinite(pnl_a)]
    b = pnl_b[np.isfinite(pnl_b)]
    if len(a) < 2 or len(b) < 2 or n_boot <= 0:
        return {
            "delta_ev": float("nan"),
            "ci_lo": float("nan"),
            "ci_hi": float("nan"),
            "p_a_gt_b": float("nan"),
        }
    rng = np.random.default_rng(seed)
    ma = np.mean(a[rng.integers(0, len(a), size=(n_boot, len(a)))], axis=1)
    mb = np.mean(b[rng.integers(0, len(b), size=(n_boot, len(b)))], axis=1)
    diff = ma - mb
    return {
        "delta_ev": float(np.mean(a) - np.mean(b)),
        "ci_lo": float(np.quantile(diff, alpha / 2.0)),
        "ci_hi": float(np.quantile(diff, 1.0 - alpha / 2.0)),
        "p_a_gt_b": float(np.mean(diff > 0.0)),
    }


def prepare_dataframe(df_raw: pd.DataFrame) -> pd.DataFrame:
    """Normalize columns and derive aligned Champion Prod, Champion ML, and Challenger outcomes."""
    df = df_raw.copy()
    if len(df) == 0:
        return df

    df["created_at"] = pd.to_datetime(df["created_at"], utc=True)
    df["utc_date"] = df["created_at"].dt.strftime("%Y-%m-%d")
    df["asset_norm"] = df["asset"].map(normalize_asset)
    df["is_jpy_cross"] = df["asset_norm"].isin(JPY_CROSSES)
    df["is_core7"] = ~df["is_jpy_cross"]
    df["timeframe"] = df["timeframe"].astype(str).str.lower().str.strip()

    df["payout_pct"] = df["payout"].map(normalize_payout_pct)
    df["was_win_int"] = df["was_win"].astype(bool).astype(int)

    # Champion Prod (final Confluence/UI signal)
    df["champ_prod_dir"] = df["direction"].map(normalize_direction)
    df["champ_prod_conf"] = df["probability"].map(normalize_prob_01)
    df["champ_prod_win"] = df["was_win_int"]

    # Price-based tie/direction resolution
    entry_p = pd.to_numeric(df.get("entry_price"), errors="coerce")
    exit_p = pd.to_numeric(df.get("exit_price"), errors="coerce")
    valid_px = entry_p.notna() & exit_p.notna() & (entry_p > 0) & (exit_p > 0)
    is_tie = valid_px & ((exit_p - entry_p).abs() < 1e-12)
    df["is_price_tie"] = is_tie

    def _resolve_win_for_dir(target_dir_series: pd.Series) -> pd.Series:
        same_dir = target_dir_series == df["champ_prod_dir"]
        # When direction matches Champion Prod, preserve recorded was_win directly
        # When direction differs, compute from exit vs entry price if available, else flip was_win
        buy_win_px = (exit_p > entry_p).astype(int)
        put_win_px = (exit_p < entry_p).astype(int)
        px_win = np.where(target_dir_series == "BUY", buy_win_px, put_win_px)
        opp_win = np.where(valid_px & (~is_tie), px_win, 1 - df["was_win_int"].values)
        res = np.where(same_dir, df["was_win_int"].values, opp_win)
        res = np.where(target_dir_series.isna(), np.nan, res)
        return pd.Series(res, index=df.index, dtype=float)

    # Champion ML (signed P(BUY) -> direction & confidence)
    ml_p = pd.to_numeric(df.get("ml_prob"), errors="coerce")
    df["champ_ml_dir"] = np.where(ml_p.notna(), np.where(ml_p >= 0.5, "BUY", "PUT"), None)
    df["champ_ml_conf"] = np.where(ml_p.notna(), np.maximum(ml_p, 1.0 - ml_p), np.nan)
    df["champ_ml_win"] = _resolve_win_for_dir(df["champ_ml_dir"])

    # Shadow Challenger
    df["chall_dir"] = df["shadow_challenger_dir"].map(normalize_direction)
    df["chall_conf"] = pd.to_numeric(df.get("shadow_challenger_prob"), errors="coerce")
    df["chall_win"] = _resolve_win_for_dir(df["chall_dir"])
    df["has_chall"] = df["chall_dir"].notna() & df["chall_conf"].notna()

    # Click-delay columns (aligned to Champion Prod, Champion ML, and Challenger)
    cd_dicts = [parse_click_delay(v) for v in df.get("click_delay_json", [None] * len(df))]
    df["has_click_delay"] = [len(d) > 0 for d in cd_dicts]

    for mode in ("fix", "roll"):
        for lag in DELAY_LAGS:
            key = f"{mode}_{lag}s"
            raw_vals = np.array([d.get(key, np.nan) for d in cd_dicts], dtype=float)
            df[f"cd_champ_prod_{key}"] = raw_vals

            same_ml = (df["champ_ml_dir"] == df["champ_prod_dir"]).values
            df[f"cd_champ_ml_{key}"] = np.where(
                np.isnan(raw_vals) | df["champ_ml_dir"].isna().values,
                np.nan,
                np.where(same_ml, raw_vals, 1.0 - raw_vals),
            )

            same_ch = (df["chall_dir"] == df["champ_prod_dir"]).values
            df[f"cd_chall_{key}"] = np.where(
                np.isnan(raw_vals) | (~df["has_chall"].values),
                np.nan,
                np.where(same_ch, raw_vals, 1.0 - raw_vals),
            )

    return df


def summarize_model_slice(
    df: pd.DataFrame,
    conf_col: str,
    win_col: str,
    threshold: float,
    total_universe_n: int,
    n_boot: int = 2000,
    seed: int = 42,
) -> Dict[str, Any]:
    sub = df[df[conf_col].notna() & df[win_col].notna() & (df[conf_col] >= threshold)]
    n = len(sub)
    if n == 0:
        return {
            "n": 0,
            "coverage_pct": 0.0,
            "wr_pct": float("nan"),
            "avg_payout_pct": float("nan"),
            "breakeven_wr_pct": float("nan"),
            "ev_pct": float("nan"),
            "ev_ci_lo_pct": float("nan"),
            "ev_ci_hi_pct": float("nan"),
            "total_pnl": 0.0,
            "max_dd": 0.0,
            "romad": 0.0,
            "ece": float("nan"),
            "brier": float("nan"),
            "logloss": float("nan"),
            "pnl_array": np.array([], dtype=float),
        }

    wins = sub[win_col].to_numpy(dtype=float)
    payouts = sub["payout_pct"].to_numpy(dtype=float)
    probs = sub[conf_col].to_numpy(dtype=float)
    pnl = compute_unit_pnl(wins, payouts)

    wr = float(np.mean(wins))
    avg_pay = float(np.mean(payouts))
    be_wr = 1.0 / (1.0 + avg_pay / 100.0)
    ev = float(np.mean(pnl))
    ev_lo, ev_hi = bootstrap_mean_ci(pnl, n_boot=n_boot, seed=seed)
    total_pnl = float(np.sum(pnl))
    max_dd = compute_max_drawdown(pnl)
    romad = total_pnl / max(1.0, max_dd)
    ece = compute_ece(probs, wins)
    brier, ll = compute_brier_and_logloss(probs, wins)

    return {
        "n": int(n),
        "coverage_pct": (100.0 * n / total_universe_n) if total_universe_n > 0 else 0.0,
        "wr_pct": 100.0 * wr,
        "avg_payout_pct": avg_pay,
        "breakeven_wr_pct": 100.0 * be_wr,
        "ev_pct": 100.0 * ev,
        "ev_ci_lo_pct": 100.0 * ev_lo,
        "ev_ci_hi_pct": 100.0 * ev_hi,
        "total_pnl": total_pnl,
        "max_dd": max_dd,
        "romad": romad,
        "ece": ece,
        "brier": brier,
        "logloss": ll,
        "pnl_array": pnl,
    }


def build_click_delay_table(
    df: pd.DataFrame,
    model_prefix: str,
    conf_col: str,
    win_col: str,
    threshold: float,
) -> List[Dict[str, Any]]:
    sub = df[df[conf_col].notna() & df[win_col].notna() & (df[conf_col] >= threshold)]
    rows: List[Dict[str, Any]] = []
    if len(sub) == 0:
        return rows

    base_wins = sub[win_col].to_numpy(dtype=float)
    base_pay = sub["payout_pct"].to_numpy(dtype=float)
    base_pnl = compute_unit_pnl(base_wins, base_pay)
    base_ev = 100.0 * float(np.mean(base_pnl))

    rows.append(
        {
            "lag": "+0s (base)",
            "n": int(len(sub)),
            "wr_pct": 100.0 * float(np.mean(base_wins)),
            "ev_pct": base_ev,
            "delta_ev_pp": 0.0,
        }
    )

    for mode in ("fix", "roll"):
        for lag in DELAY_LAGS:
            col = f"cd_{model_prefix}_{mode}_{lag}s"
            valid = sub[sub[col].notna()]
            if len(valid) == 0:
                continue
            w = valid[col].to_numpy(dtype=float)
            p = valid["payout_pct"].to_numpy(dtype=float)
            pnl = compute_unit_pnl(w, p)
            ev = 100.0 * float(np.mean(pnl))
            # Compare against +0s on the EXACT same subset that has click_delay telemetry
            w0 = valid[win_col].to_numpy(dtype=float)
            ev0_same = 100.0 * float(np.mean(compute_unit_pnl(w0, p)))
            rows.append(
                {
                    "lag": f"{mode} +{lag}s",
                    "n": int(len(valid)),
                    "wr_pct": 100.0 * float(np.mean(w)),
                    "ev_pct": ev,
                    "delta_ev_pp": ev - ev0_same,
                }
            )
    return rows


def load_env_file(path: str) -> None:
    if not path or not os.path.isfile(path):
        return
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


def fetch_outcomes_from_db(since_utc: str, until_utc: Optional[str]) -> pd.DataFrame:
    db_url = os.getenv("DATABASE_URL")
    if not db_url:
        raise RuntimeError(
            "DATABASE_URL is not set. Set $env:DATABASE_URL or pass --csv <snapshot.csv>."
        )
    import psycopg2

    with psycopg2.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(EVAL_SQL, {"since": since_utc, "until": until_utc})
            cols = [desc[0] for desc in cur.description]
            rows = cur.fetchall()
    return pd.DataFrame(rows, columns=cols)


def fmt_num(v: float, fmt: str = ".2f", suffix: str = "") -> str:
    if v is None or (isinstance(v, float) and not math.isfinite(v)):
        return "n/a"
    return f"{v:{fmt}}{suffix}"


def print_threshold_table(
    title: str,
    df: pd.DataFrame,
    thresholds: Sequence[float],
    n_boot: int,
    seed: int,
) -> Dict[str, Any]:
    print(f"\n{'=' * 96}")
    print(title)
    print(f"{'=' * 96}")
    total_n = len(df)
    if total_n == 0:
        print("No rows in slice.")
        return {}

    models = [
        ("Champion Prod", "champ_prod_conf", "champ_prod_win"),
        ("Champion ML", "champ_ml_conf", "champ_ml_win"),
        ("Shadow Chall", "chall_conf", "chall_win"),
    ]

    summary_out: Dict[str, Any] = {"universe_n": total_n, "thresholds": {}}

    for thr in thresholds:
        print(f"\n--- Threshold >= {thr * 100:.0f}% ---")
        header = (
            f"{'Model':<15} {'N':>6} {'Cov%':>6} {'WR%':>7} {'Pay%':>6} "
            f"{'EV%':>8} {'95% CI (EV%)':>17} {'PnL':>8} {'MaxDD':>7} {'ECE':>6} {'LL':>7}"
        )
        print(header)
        print("-" * len(header))

        res_by_model: Dict[str, Dict[str, Any]] = {}
        for label, c_col, w_col in models:
            st = summarize_model_slice(df, c_col, w_col, thr, total_n, n_boot=n_boot, seed=seed)
            res_by_model[label] = st
            ci_str = f"[{fmt_num(st['ev_ci_lo_pct'], '+.2f')}, {fmt_num(st['ev_ci_hi_pct'], '+.2f')}]"
            print(
                f"{label:<15} {st['n']:>6d} {fmt_num(st['coverage_pct'], '.1f'):>6} "
                f"{fmt_num(st['wr_pct'], '.2f'):>7} {fmt_num(st['avg_payout_pct'], '.1f'):>6} "
                f"{fmt_num(st['ev_pct'], '+.2f'):>8} {ci_str:>17} "
                f"{fmt_num(st['total_pnl'], '+.2f'):>8} {fmt_num(st['max_dd'], '.2f'):>7} "
                f"{fmt_num(st['ece'], '.4f'):>6} {fmt_num(st['logloss'], '.4f'):>7}"
            )

        # Bootstrap deltas: Challenger vs Champion Prod & vs Champion ML
        d_prod = bootstrap_diff_ev(
            res_by_model["Shadow Chall"]["pnl_array"],
            res_by_model["Champion Prod"]["pnl_array"],
            n_boot=n_boot,
            seed=seed,
        )
        d_ml = bootstrap_diff_ev(
            res_by_model["Shadow Chall"]["pnl_array"],
            res_by_model["Champion ML"]["pnl_array"],
            n_boot=n_boot,
            seed=seed + 1,
        )
        print(
            f"  Delta EV (Chall - Champ Prod): {fmt_num(d_prod['delta_ev'] * 100, '+.2f', 'pp')} "
            f"95% CI [{fmt_num(d_prod['ci_lo'] * 100, '+.2f')}, {fmt_num(d_prod['ci_hi'] * 100, '+.2f')}] | "
            f"P(Chall > Prod) = {fmt_num(d_prod['p_a_gt_b'] * 100, '.1f', '%')}"
        )
        print(
            f"  Delta EV (Chall - Champ ML)  : {fmt_num(d_ml['delta_ev'] * 100, '+.2f', 'pp')} "
            f"95% CI [{fmt_num(d_ml['ci_lo'] * 100, '+.2f')}, {fmt_num(d_ml['ci_hi'] * 100, '+.2f')}] | "
            f"P(Chall > ML)   = {fmt_num(d_ml['p_a_gt_b'] * 100, '.1f', '%')}"
        )

        # Strip non-serializable numpy arrays for JSON output
        summary_out["thresholds"][f"{thr:.2f}"] = {
            "models": {
                k: {mk: mv for mk, mv in v.items() if mk != "pnl_array"}
                for k, v in res_by_model.items()
            },
            "delta_vs_prod": d_prod,
            "delta_vs_ml": d_ml,
        }

    return summary_out


def print_day_breakdown(df: pd.DataFrame, threshold: float = 0.65) -> List[Dict[str, Any]]:
    print(f"\n{'=' * 96}")
    print(f"DAY-BY-DAY STABILITY (Core-7 Tradable, Threshold >= {threshold * 100:.0f}%)")
    print(f"{'=' * 96}")
    header = (
        f"{'UTC Date':<12} | {'Prod N':>6} {'Prod WR':>8} {'Prod EV':>8} {'Prod PnL':>9} | "
        f"{'ML N':>6} {'ML EV':>8} | {'Ch N':>6} {'Ch WR':>8} {'Ch EV':>8} {'Ch PnL':>9}"
    )
    print(header)
    print("-" * len(header))

    out: List[Dict[str, Any]] = []
    for day, g in df.groupby("utc_date", sort=True):
        sp = summarize_model_slice(g, "champ_prod_conf", "champ_prod_win", threshold, len(g), n_boot=0)
        sm = summarize_model_slice(g, "champ_ml_conf", "champ_ml_win", threshold, len(g), n_boot=0)
        sc = summarize_model_slice(g, "chall_conf", "chall_win", threshold, len(g), n_boot=0)
        print(
            f"{day:<12} | {sp['n']:>6d} {fmt_num(sp['wr_pct'], '.2f', '%'):>8} "
            f"{fmt_num(sp['ev_pct'], '+.2f', '%'):>8} {fmt_num(sp['total_pnl'], '+.2f'):>9} | "
            f"{sm['n']:>6d} {fmt_num(sm['ev_pct'], '+.2f', '%'):>8} | "
            f"{sc['n']:>6d} {fmt_num(sc['wr_pct'], '.2f', '%'):>8} "
            f"{fmt_num(sc['ev_pct'], '+.2f', '%'):>8} {fmt_num(sc['total_pnl'], '+.2f'):>9}"
        )
        out.append(
            {
                "utc_date": day,
                "prod_n": sp["n"],
                "prod_ev_pct": sp["ev_pct"],
                "prod_pnl": sp["total_pnl"],
                "ml_n": sm["n"],
                "ml_ev_pct": sm["ev_pct"],
                "chall_n": sc["n"],
                "chall_wr_pct": sc["wr_pct"],
                "chall_ev_pct": sc["ev_pct"],
                "chall_pnl": sc["total_pnl"],
            }
        )
    return out


def print_group_breakdown(df: pd.DataFrame, group_col: str, title: str, threshold: float = 0.65) -> None:
    print(f"\n{'=' * 96}")
    print(f"{title} (Threshold >= {threshold * 100:.0f}%)")
    print(f"{'=' * 96}")
    header = (
        f"{group_col.upper():<12} | {'Prod N':>6} {'Prod EV':>8} {'Prod PnL':>9} | "
        f"{'ML N':>6} {'ML EV':>8} | {'Ch N':>6} {'Ch WR':>8} {'Ch EV':>8} {'Ch PnL':>9}"
    )
    print(header)
    print("-" * len(header))
    for key, g in df.groupby(group_col, sort=True):
        sp = summarize_model_slice(g, "champ_prod_conf", "champ_prod_win", threshold, len(g), n_boot=0)
        sm = summarize_model_slice(g, "champ_ml_conf", "champ_ml_win", threshold, len(g), n_boot=0)
        sc = summarize_model_slice(g, "chall_conf", "chall_win", threshold, len(g), n_boot=0)
        if sp["n"] == 0 and sm["n"] == 0 and sc["n"] == 0:
            continue
        print(
            f"{str(key):<12} | {sp['n']:>6d} {fmt_num(sp['ev_pct'], '+.2f', '%'):>8} {fmt_num(sp['total_pnl'], '+.2f'):>9} | "
            f"{sm['n']:>6d} {fmt_num(sm['ev_pct'], '+.2f', '%'):>8} | "
            f"{sc['n']:>6d} {fmt_num(sc['wr_pct'], '.2f', '%'):>8} "
            f"{fmt_num(sc['ev_pct'], '+.2f', '%'):>8} {fmt_num(sc['total_pnl'], '+.2f'):>9}"
        )


def print_disagreement_matrix(df: pd.DataFrame, threshold: float = 0.65) -> None:
    print(f"\n{'=' * 96}")
    print(f"AGREEMENT / DISAGREEMENT MATRIX (Core-7 Tradable, Threshold >= {threshold * 100:.0f}%)")
    print(f"{'=' * 96}")
    p_hi = df["champ_prod_conf"] >= threshold
    c_hi = df["chall_conf"] >= threshold
    same_dir = df["champ_prod_dir"] == df["chall_dir"]

    slices = [
        ("Both >=T & Same Dir", df[p_hi & c_hi & same_dir], "chall_win"),
        ("Both >=T & Opp Dir (Chall side)", df[p_hi & c_hi & (~same_dir)], "chall_win"),
        ("Both >=T & Opp Dir (Prod side)", df[p_hi & c_hi & (~same_dir)], "champ_prod_win"),
        ("Only Challenger >=T (Prod <T)", df[(~p_hi) & c_hi], "chall_win"),
        ("Only Champion Prod >=T (Ch <T)", df[p_hi & (~c_hi)], "champ_prod_win"),
    ]
    print(f"{'Bucket':<34} {'N':>6} {'WR%':>8} {'EV%':>8} {'PnL':>9}")
    print("-" * 70)
    for label, sub, w_col in slices:
        if len(sub) == 0:
            print(f"{label:<34} {0:>6d} {'n/a':>8} {'n/a':>8} {'+0.00':>9}")
            continue
        w = sub[w_col].to_numpy(dtype=float)
        p = sub["payout_pct"].to_numpy(dtype=float)
        pnl = compute_unit_pnl(w, p)
        print(
            f"{label:<34} {len(sub):>6d} {100.0 * np.mean(w):>7.2f}% "
            f"{100.0 * np.mean(pnl):>+7.2f}% {np.sum(pnl):>+9.2f}"
        )


def print_calibration_buckets(df: pd.DataFrame) -> None:
    print(f"\n{'=' * 96}")
    print("CALIBRATION RELIABILITY BUCKETS (Core-7 Tradable)")
    print(f"{'=' * 96}")
    bins = [(0.50, 0.55), (0.55, 0.60), (0.60, 0.65), (0.65, 0.70), (0.70, 1.01)]
    for label, c_col, w_col in [
        ("Champion Prod", "champ_prod_conf", "champ_prod_win"),
        ("Champion ML", "champ_ml_conf", "champ_ml_win"),
        ("Shadow Chall", "chall_conf", "chall_win"),
    ]:
        print(f"\n  [{label}]")
        print(f"  {'Conf Bin':<12} {'N':>6} {'Pred%':>7} {'Actual%':>8} {'Gap(pp)':>8} {'EV%':>8}")
        for lo, hi in bins:
            sub = df[(df[c_col] >= lo) & (df[c_col] < hi) & df[w_col].notna()]
            if len(sub) == 0:
                continue
            pred = 100.0 * float(sub[c_col].mean())
            act = 100.0 * float(sub[w_col].mean())
            ev = 100.0 * float(
                np.mean(compute_unit_pnl(sub[w_col].to_numpy(float), sub["payout_pct"].to_numpy(float)))
            )
            hi_lbl = f"{hi * 100:.0f}%" if hi <= 1.0 else "100%"
            print(
                f"  [{lo * 100:2.0f}%-{hi_lbl:<4}) {len(sub):>6d} {pred:>6.2f}% "
                f"{act:>7.2f}% {act - pred:>+7.2f} {ev:>+7.2f}%"
            )


def print_click_delay_report(df: pd.DataFrame, threshold: float = 0.65) -> Dict[str, Any]:
    print(f"\n{'=' * 96}")
    print(f"CLICK-DELAY DECAY CURVE (Core-7 Tradable, Threshold >= {threshold * 100:.0f}%)")
    print(f"{'=' * 96}")
    out: Dict[str, Any] = {}
    for label, prefix, c_col, w_col in [
        ("Champion Prod", "champ_prod", "champ_prod_conf", "champ_prod_win"),
        ("Champion ML", "champ_ml", "champ_ml_conf", "champ_ml_win"),
        ("Shadow Chall", "chall", "chall_conf", "chall_win"),
    ]:
        rows = build_click_delay_table(df, prefix, c_col, w_col, threshold)
        out[label] = rows
        print(f"\n  [{label}]")
        print(f"  {'Lag':<14} {'N':>6} {'WR%':>8} {'EV%':>8} {'vs +0s (same N)':>16}")
        for r in rows:
            print(
                f"  {r['lag']:<14} {r['n']:>6d} {r['wr_pct']:>7.2f}% "
                f"{r['ev_pct']:>+7.2f}% {r['delta_ev_pp']:>+14.2f}pp"
            )

    # Breakdown by timeframe for rolling +2s and +3s on Challenger
    print(f"\n  [Shadow Chall — Rolling Delay by Timeframe (>= {threshold * 100:.0f}%)]")
    print(f"  {'TF':<8} {'N(+0s)':>7} {'EV +0s':>8} {'EV roll+2s':>11} {'EV roll+3s':>11} {'EV roll+5s':>11}")
    for tf, g in df.groupby("timeframe", sort=True):
        sub = g[g["chall_conf"].notna() & (g["chall_conf"] >= threshold)]
        if len(sub) == 0:
            continue
        ev0 = 100.0 * float(np.mean(compute_unit_pnl(sub["chall_win"].to_numpy(float), sub["payout_pct"].to_numpy(float))))
        vals = []
        for lag in (2, 3, 5):
            col = f"cd_chall_roll_{lag}s"
            v = sub[sub[col].notna()]
            if len(v) == 0:
                vals.append("n/a")
            else:
                ev_l = 100.0 * float(np.mean(compute_unit_pnl(v[col].to_numpy(float), v["payout_pct"].to_numpy(float))))
                vals.append(f"{ev_l:+.2f}%({len(v)})")
        print(f"  {tf:<8} {len(sub):>7d} {ev0:>+7.2f}% {vals[0]:>11} {vals[1]:>11} {vals[2]:>11}")

    return out


def print_verdict(
    core7_summary: Dict[str, Any],
    day_rows: List[Dict[str, Any]],
    cd_report: Dict[str, Any],
    primary_thr: str = "0.65",
) -> None:
    print(f"\n{'=' * 96}")
    print(f"PROMOTION CHECKLIST (Primary Gate: Core-7, Payout >= 80%, Threshold >= {float(primary_thr) * 100:.0f}%)")
    print(f"{'=' * 96}")
    block = core7_summary.get("thresholds", {}).get(primary_thr)
    if not block:
        print("Insufficient data for verdict.")
        return

    ch = block["models"]["Shadow Chall"]
    pr = block["models"]["Champion Prod"]
    ml = block["models"]["Champion ML"]
    d_prod = block["delta_vs_prod"]
    d_ml = block["delta_vs_ml"]

    checks: List[Tuple[str, bool, str]] = []
    checks.append(
        (
            "Sample size (N >= 150)",
            ch["n"] >= 150,
            f"Challenger N={ch['n']}, Prod N={pr['n']}",
        )
    )
    checks.append(
        (
            "Positive EV on tradable payout",
            math.isfinite(ch["ev_pct"]) and ch["ev_pct"] > 0.0,
            f"Challenger EV={fmt_num(ch['ev_pct'], '+.2f', '%')} (95% CI [{fmt_num(ch['ev_ci_lo_pct'], '+.2f')}, {fmt_num(ch['ev_ci_hi_pct'], '+.2f')}])",
        )
    )
    checks.append(
        (
            "Beats Champion Prod EV",
            math.isfinite(d_prod["delta_ev"]) and d_prod["delta_ev"] > 0.0 and d_prod["p_a_gt_b"] >= 0.80,
            f"Delta={fmt_num(d_prod['delta_ev'] * 100, '+.2f', 'pp')}, P(Chall>Prod)={fmt_num(d_prod['p_a_gt_b'] * 100, '.1f', '%')}",
        )
    )
    checks.append(
        (
            "Beats Champion ML EV",
            math.isfinite(d_ml["delta_ev"]) and d_ml["delta_ev"] > 0.0,
            f"Delta={fmt_num(d_ml['delta_ev'] * 100, '+.2f', 'pp')}, P(Chall>ML)={fmt_num(d_ml['p_a_gt_b'] * 100, '.1f', '%')}",
        )
    )

    pos_days = sum(1 for r in day_rows if r["chall_n"] >= 10 and math.isfinite(r["chall_ev_pct"]) and r["chall_ev_pct"] > 0.0)
    active_days = sum(1 for r in day_rows if r["chall_n"] >= 10)
    checks.append(
        (
            "Day-by-day stability",
            active_days >= 2 and pos_days >= max(2, math.ceil(active_days * 0.66)),
            f"{pos_days}/{active_days} active days with positive Challenger EV",
        )
    )

    ece_ok = math.isfinite(ch["ece"]) and (ch["ece"] <= 0.04 or (math.isfinite(pr["ece"]) and ch["ece"] <= pr["ece"]))
    checks.append(
        (
            "Calibration (ECE <= 0.04 or <= Prod)",
            ece_ok,
            f"Chall ECE={fmt_num(ch['ece'], '.4f')} vs Prod ECE={fmt_num(pr['ece'], '.4f')}",
        )
    )

    ch_cd = {r["lag"]: r for r in cd_report.get("Shadow Chall", [])}
    roll2 = ch_cd.get("roll +2s")
    if roll2:
        checks.append(
            (
                "Survives realistic +2s rolling click delay",
                roll2["ev_pct"] > 0.0,
                f"roll +2s EV={roll2['ev_pct']:+.2f}% (N={roll2['n']}, {roll2['delta_ev_pp']:+.2f}pp vs +0s)",
            )
        )
    else:
        checks.append(("Survives realistic +2s rolling click delay", False, "No roll +2s telemetry yet"))

    passed = 0
    for name, ok, detail in checks:
        mark = "PASS" if ok else "FAIL"
        if ok:
            passed += 1
        print(f"  [{mark}] {name:<42} | {detail}")

    print(f"\nScore: {passed}/{len(checks)} checks passed.")
    if passed == len(checks):
        print("VERDICT: READY TO PROMOTE Shadow Challenger on Core-7.")
    elif passed >= len(checks) - 1 and ch["n"] < 150:
        print("VERDICT: PROMISING, BUT SAMPLE SIZE IS THIN — consider extending exam before promotion.")
    else:
        print("VERDICT: HOLD — do NOT promote Challenger blindly; inspect failing checks above.")


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Evaluate 3-day Shadow Challenger vs Champion & Click-Delay telemetry.")
    p.add_argument("--since", default=DEFAULT_SINCE_UTC, help=f"Start UTC ISO timestamp (default: {DEFAULT_SINCE_UTC})")
    p.add_argument("--until", default=None, help="Optional end UTC ISO timestamp")
    p.add_argument("--min-payout", type=float, default=80.0, help="Tradable payout cutoff in percent (default: 80.0)")
    p.add_argument(
        "--thresholds",
        default=",".join(f"{t:.2f}" for t in DEFAULT_THRESHOLDS),
        help="Comma-separated confidence thresholds (default: 0.60,0.62,0.65,0.68,0.70)",
    )
    p.add_argument("--primary-threshold", type=float, default=0.65, help="Primary threshold for breakdowns (default: 0.65)")
    p.add_argument("--bootstrap", type=int, default=2000, help="Bootstrap iterations (default: 2000)")
    p.add_argument("--seed", type=int, default=42, help="Random seed for bootstrap")
    p.add_argument("--csv", default=None, help="Read snapshot from local CSV instead of querying PostgreSQL")
    p.add_argument("--save-csv", default=None, help="Save fetched raw rows to local CSV for offline replay")
    p.add_argument("--json-out", default=None, help="Write structured evaluation summary to JSON")
    p.add_argument("--env-file", default=None, help="Optional .env file to load DATABASE_URL from")
    return p.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    if args.env_file:
        load_env_file(args.env_file)

    thresholds = tuple(float(x.strip()) for x in args.thresholds.split(",") if x.strip())

    if args.csv:
        df_raw = pd.read_csv(args.csv)
    else:
        df_raw = fetch_outcomes_from_db(args.since, args.until)
        if args.save_csv:
            df_raw.to_csv(args.save_csv, index=False)
            print(f"Saved {len(df_raw)} raw rows to {args.save_csv}")

    if len(df_raw) == 0:
        print(f"No clean FX rows found since {args.since}.")
        return 0

    df = prepare_dataframe(df_raw)
    t_min = df["created_at"].min()
    t_max = df["created_at"].max()
    hours_span = (t_max - t_min).total_seconds() / 3600.0 if pd.notna(t_min) and pd.notna(t_max) else 0.0

    print("=" * 96)
    print("VALUTABOT SHADOW CHALLENGER EXAM REPORT")
    print("=" * 96)
    print(f"Window UTC         : {t_min} -> {t_max} ({hours_span:.1f}h)")
    print(f"Total clean FX rows: {len(df):,} | with Shadow Challenger: {int(df['has_chall'].sum()):,} "
          f"| with Click-Delay: {int(df['has_click_delay'].sum()):,} | price ties: {int(df['is_price_tie'].sum()):,}")

    # Filter to rows that actually have Shadow Challenger scored + valid tradable payout
    df_scored = df[df["has_chall"] & df["payout_pct"].notna()].copy()
    df_tradable = df_scored[df_scored["payout_pct"] >= args.min_payout].copy()
    df_core7_trad = df_tradable[df_tradable["is_core7"]].copy()
    df_jpy_trad = df_tradable[df_tradable["is_jpy_cross"]].copy()

    print(
        f"Scored & Payout>={args.min_payout:.0f}%: All FX={len(df_tradable):,} "
        f"| Core-7={len(df_core7_trad):,} | JPY Crosses={len(df_jpy_trad):,}"
    )

    core7_summary = print_threshold_table(
        f"1. PRIMARY: CORE-7 CLEAN FX (Tradable Payout >= {args.min_payout:.0f}%, excl. GBPJPY/EURJPY/AUDJPY)",
        df_core7_trad,
        thresholds,
        n_boot=args.bootstrap,
        seed=args.seed,
    )

    all_fx_summary = print_threshold_table(
        f"2. ALL CLEAN FX (Tradable Payout >= {args.min_payout:.0f}%, incl. JPY Crosses)",
        df_tradable,
        (args.primary_threshold,),
        n_boot=args.bootstrap,
        seed=args.seed,
    )

    day_rows = print_day_breakdown(df_core7_trad, threshold=args.primary_threshold)
    print_group_breakdown(df_core7_trad, "timeframe", "PER-TIMEFRAME BREAKDOWN (Core-7 Tradable)", args.primary_threshold)
    print_group_breakdown(df_tradable, "asset_norm", "PER-ASSET BREAKDOWN (All FX Tradable)", args.primary_threshold)
    print_disagreement_matrix(df_core7_trad, threshold=args.primary_threshold)
    print_calibration_buckets(df_core7_trad)
    cd_report = print_click_delay_report(df_core7_trad, threshold=args.primary_threshold)

    print_verdict(
        core7_summary,
        day_rows,
        cd_report,
        primary_thr=f"{args.primary_threshold:.2f}",
    )

    if args.json_out:
        payload = {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "window_min_utc": str(t_min),
            "window_max_utc": str(t_max),
            "hours_span": hours_span,
            "min_payout": args.min_payout,
            "counts": {
                "total_clean_fx": int(len(df)),
                "scored_tradable_all_fx": int(len(df_tradable)),
                "scored_tradable_core7": int(len(df_core7_trad)),
                "scored_tradable_jpy_crosses": int(len(df_jpy_trad)),
                "with_click_delay": int(df["has_click_delay"].sum()),
            },
            "core7": core7_summary,
            "all_fx": all_fx_summary,
            "day_breakdown": day_rows,
            "click_delay": cd_report,
        }
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, default=str)
        print(f"\nSaved JSON report to {args.json_out}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
