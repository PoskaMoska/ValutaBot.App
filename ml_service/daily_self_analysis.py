"""
Daily Read-Only FX Self-Analysis Journal (PostgreSQL + Markdown Export)
=======================================================================
Runs once per weekday evening (21:05 UTC) or on demand.
- Persists 1 structured row per UTC date into PostgreSQL `daily_self_analysis`
  (survives Railway ephemeral redeploys, zero Telegram spam, zero auto-edits to prod).
- Exports the last N days into a clean Markdown journal (`--export-md daily_journal.md`)
  for weekly multi-day pattern review.

Usage:
    $env:DATABASE_URL="postgresql://..."
    py ml_service/daily_self_analysis.py --date 2026-12-23
    py ml_service/daily_self_analysis.py --export-md daily_journal.md --days 7
"""

from __future__ import annotations

import argparse
import json
import math
import os
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
from sklearn.tree import DecisionTreeClassifier

JPY_CROSSES = frozenset({"GBPJPY", "EURJPY", "AUDJPY"})
ROLL2S_TARGET_ROWS = 80_000

CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS daily_self_analysis (
    trade_date DATE PRIMARY KEY,
    created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    summary_md TEXT NOT NULL,
    metrics_json JSONB NOT NULL
);
"""

DAY_OUTCOMES_SQL = """
SELECT
    created_at,
    asset,
    timeframe,
    direction,
    probability,
    ml_prob,
    was_win,
    payout,
    adx_at_signal,
    price_entropy,
    price_position_pct,
    hour_utc,
    (ml_telemetry->>'subsec_ticks_5s')::float AS subsec_ticks_5s,
    (ml_telemetry->>'subsec_purity_5s')::float AS subsec_purity_5s,
    (ml_telemetry->'click_delay'->>'roll_2s')::float AS roll_2s,
    (ml_telemetry->'click_delay'->>'roll_3s')::float AS roll_3s
FROM trade_outcomes
WHERE created_at >= %(start_utc)s
  AND created_at < %(end_utc)s
  AND is_otc = false
  AND was_win IS NOT NULL
  AND ml_prob IS NOT NULL
  AND direction IN ('BUY', 'PUT', 'SHADOW_BUY', 'SHADOW_PUT')
ORDER BY created_at ASC
"""

PAPER_DAY_SQL = """
SELECT
    account_mode,
    COUNT(*) FILTER (WHERE result IS NOT NULL) AS total,
    COUNT(*) FILTER (WHERE result = 'WIN') AS wins,
    COUNT(*) FILTER (WHERE result = 'LOSS') AS losses,
    COALESCE(SUM(pnl_usd) FILTER (WHERE result IS NOT NULL), 0.0) AS pnl_usd
FROM paper_trades
WHERE created_at::timestamptz >= %(start_utc)s
  AND created_at::timestamptz < %(end_utc)s
GROUP BY account_mode
"""

CLICK_DELAY_PROGRESS_SQL = """
SELECT COUNT(*)
FROM trade_outcomes
WHERE is_otc = false
  AND was_win IS NOT NULL
  AND (ml_telemetry->'click_delay'->>'roll_2s') IS NOT NULL
  AND UPPER(REPLACE(REPLACE(asset, '/', ''), '_PO', '')) NOT IN ('GBPJPY', 'EURJPY', 'AUDJPY')
"""


def _norm_asset(a: Any) -> str:
    return str(a or "").upper().replace("/", "").replace("_PO", "").replace("_OTC", "").strip()


def _unit_pnl(wins: np.ndarray, payouts: np.ndarray) -> np.ndarray:
    return np.where(wins >= 0.5, payouts / 100.0, -1.0)


def _max_dd(pnl: np.ndarray) -> float:
    if len(pnl) == 0:
        return 0.0
    eq = np.cumsum(pnl)
    pk = np.maximum.accumulate(np.concatenate(([0.0], eq)))[1:]
    return float(np.max(pk - eq))


def _ece(probs: np.ndarray, wins: np.ndarray) -> float:
    if len(probs) == 0:
        return float("nan")
    edges = np.linspace(0.50, 0.80, 7)
    edges[-1] = 1.01
    edges[0] = 0.0
    ece = 0.0
    n = len(probs)
    for i in range(6):
        m = (probs >= edges[i]) & (probs < edges[i + 1])
        cnt = int(np.sum(m))
        if cnt > 0:
            ece += (cnt / n) * abs(float(np.mean(wins[m])) - float(np.mean(probs[m])))
    return float(ece)


def extract_loss_clusters(df_hi: pd.DataFrame, max_clusters: int = 3) -> List[Dict[str, Any]]:
    """Finds shallow interpretable failure clusters (depth <= 2) on >= 65% Core-7 trades."""
    feat_cols = [
        "adx_at_signal",
        "price_entropy",
        "price_position_pct",
        "hour_utc",
        "subsec_ticks_5s",
        "subsec_purity_5s",
    ]
    avail = [c for c in feat_cols if c in df_hi.columns]
    if len(df_hi) < 40 or not avail:
        return []

    X = df_hi[avail].apply(pd.to_numeric, errors="coerce")
    X = X.fillna(X.median(numeric_only=True)).fillna(0.0)
    y_loss = (1 - df_hi["win_i"].to_numpy(dtype=int))
    if len(np.unique(y_loss)) < 2:
        return []

    min_leaf = max(12, int(len(df_hi) * 0.06))
    clf = DecisionTreeClassifier(max_depth=2, min_samples_leaf=min_leaf, random_state=42)
    clf.fit(X, y_loss)

    tree = clf.tree_
    clusters: List[Dict[str, Any]] = []

    def walk(node: int, conds: List[str]) -> None:
        if tree.feature[node] == -2:
            n_leaf = int(tree.n_node_samples[node])
            vals = tree.value[node][0]
            loss_rate = float(vals[1] / max(1e-9, vals.sum()))
            if n_leaf >= min_leaf and loss_rate >= 0.40:
                clusters.append(
                    {
                        "rule": " AND ".join(conds) if conds else "ALL",
                        "n": n_leaf,
                        "wr_pct": round((1.0 - loss_rate) * 100.0, 2),
                        "loss_pct": round(loss_rate * 100.0, 2),
                    }
                )
            return
        fname = avail[int(tree.feature[node])]
        thr = float(tree.threshold[node])
        walk(int(tree.children_left[node]), conds + [f"{fname} <= {thr:.2f}"])
        walk(int(tree.children_right[node]), conds + [f"{fname} > {thr:.2f}"])

    walk(0, [])
    clusters.sort(key=lambda c: (-c["loss_pct"], -c["n"]))
    return clusters[:max_clusters]


def build_daily_report(
    trade_date_str: str,
    df_raw: pd.DataFrame,
    paper_rows: Optional[List[Dict[str, Any]]] = None,
    click_delay_total: int = 0,
) -> Tuple[str, Dict[str, Any]]:
    """Pure computation: builds Markdown summary + structured metrics dict for a single UTC day."""
    paper_rows = paper_rows or []
    if df_raw.empty:
        md = f"## {trade_date_str} (UTC)\n\n- Нет чистых FX-сделок за этот день (выходной или нет данных).\n"
        return md, {"trade_date": trade_date_str, "total_clean_fx": 0}

    df = df_raw.copy()
    df["asset_n"] = df["asset"].map(_norm_asset)
    df["is_core7"] = ~df["asset_n"].isin(JPY_CROSSES)
    df["win_i"] = df["was_win"].astype(bool).astype(int)
    df["pay"] = pd.to_numeric(df["payout"], errors="coerce")
    df["prob_01"] = pd.to_numeric(df["probability"], errors="coerce") / 100.0
    df["ml_p"] = pd.to_numeric(df["ml_prob"], errors="coerce")
    df["ml_conf"] = np.maximum(df["ml_p"], 1.0 - df["ml_p"])
    df["pnl"] = _unit_pnl(df["win_i"].to_numpy(float), df["pay"].fillna(82.0).to_numpy(float))

    c7 = df[df["is_core7"] & (df["pay"] >= 80.0)].copy()
    hi = c7[c7["prob_01"] >= 0.65].copy()
    missed = c7[(c7["prob_01"] >= 0.60) & (c7["prob_01"] < 0.65)].copy()

    def _ev_col(sub: pd.DataFrame, col: str) -> Tuple[int, float, float]:
        v = sub[sub[col].notna()]
        if len(v) == 0:
            return 0, float("nan"), float("nan")
        w = v[col].to_numpy(float)
        p = v["pay"].to_numpy(float)
        return int(len(v)), float(np.mean(w) * 100.0), float(np.mean(_unit_pnl(w, p)) * 100.0)

    n_hi = int(len(hi))
    wr_hi = float(hi["win_i"].mean() * 100.0) if n_hi else float("nan")
    ev_hi = float(hi["pnl"].mean() * 100.0) if n_hi else float("nan")
    pnl_hi = float(hi["pnl"].sum()) if n_hi else 0.0
    dd_hi = _max_dd(hi["pnl"].to_numpy(float)) if n_hi else 0.0
    ece_hi = _ece(hi["prob_01"].to_numpy(float), hi["win_i"].to_numpy(float)) if n_hi else float("nan")

    n_r2, wr_r2, ev_r2 = _ev_col(hi, "roll_2s")
    n_r3, wr_r3, ev_r3 = _ev_col(hi, "roll_3s")

    n_miss = int(len(missed))
    ev_miss = float(missed["pnl"].mean() * 100.0) if n_miss else float("nan")
    _, _, ev_miss_r2 = _ev_col(missed, "roll_2s")

    # Confidence Coverage, Sharpness & Calibration (tracks whether ML gets genuinely more confident over time)
    n_c7 = int(len(c7))
    p_all = np.clip(c7["prob_01"].to_numpy(float), 1e-6, 1.0 - 1e-6) if n_c7 else np.array([], dtype=float)
    y_all = c7["win_i"].to_numpy(float) if n_c7 else np.array([], dtype=float)
    cov_60 = (100.0 * float(np.mean(p_all >= 0.60))) if n_c7 else 0.0
    cov_65 = (100.0 * float(np.mean(p_all >= 0.65))) if n_c7 else 0.0
    cov_70 = (100.0 * float(np.mean(p_all >= 0.70))) if n_c7 else 0.0
    mean_conf = (100.0 * float(np.mean(p_all))) if n_c7 else float("nan")
    std_conf = (100.0 * float(np.std(p_all))) if n_c7 else float("nan")
    brier_all = float(np.mean((p_all - y_all) ** 2)) if n_c7 else float("nan")
    ll_all = float(-np.mean(y_all * np.log(p_all) + (1.0 - y_all) * np.log(1.0 - p_all))) if n_c7 else float("nan")

    conf_buckets = []
    for lo, hi_b, lbl in [(0.60, 0.65, "60-64%"), (0.65, 0.70, "65-69%"), (0.70, 1.01, "70%+")]:
        bsub = c7[(c7["prob_01"] >= lo) & (c7["prob_01"] < hi_b)]
        if len(bsub) == 0:
            continue
        b_pred = float(bsub["prob_01"].mean() * 100.0)
        b_wr = float(bsub["win_i"].mean() * 100.0)
        b_ev = float(bsub["pnl"].mean() * 100.0)
        _, _, b_r2 = _ev_col(bsub, "roll_2s")
        conf_buckets.append({
            "bucket": lbl,
            "n": int(len(bsub)),
            "share_pct": round(100.0 * len(bsub) / max(1, n_c7), 1),
            "pred_pct": round(b_pred, 2),
            "wr_pct": round(b_wr, 2),
            "gap_pp": round(b_wr - b_pred, 2),
            "ev_pct": round(b_ev, 2),
            "roll2s_ev_pct": round(b_r2, 2) if math.isfinite(b_r2) else None,
        })

    # Per-asset and per-TF breakdowns
    asset_stats = []
    for a, g in hi.groupby("asset_n", sort=True):
        if len(g) < 5:
            continue
        _, _, ar2 = _ev_col(g, "roll_2s")
        asset_stats.append({
            "asset": a,
            "n": int(len(g)),
            "wr_pct": round(float(g["win_i"].mean() * 100.0), 2),
            "ev_pct": round(float(g["pnl"].mean() * 100.0), 2),
            "roll2s_ev_pct": round(ar2, 2) if math.isfinite(ar2) else None,
        })
    asset_stats.sort(key=lambda x: -x["ev_pct"])

    tf_stats = []
    for tf, g in hi.groupby("timeframe", sort=True):
        _, _, tr2 = _ev_col(g, "roll_2s")
        tf_stats.append({
            "timeframe": str(tf),
            "n": int(len(g)),
            "wr_pct": round(float(g["win_i"].mean() * 100.0), 2),
            "ev_pct": round(float(g["pnl"].mean() * 100.0), 2),
            "roll2s_ev_pct": round(tr2, 2) if math.isfinite(tr2) else None,
        })

    clusters = extract_loss_clusters(hi)
    progress_pct = min(100.0, 100.0 * click_delay_total / ROLL2S_TARGET_ROWS) if click_delay_total > 0 else 0.0

    def _f(v: Optional[float], spec: str = "+.2f", suf: str = "%") -> str:
        if v is None or (isinstance(v, float) and not math.isfinite(v)):
            return "n/a"
        return f"{v:{spec}}{suf}"

    lines = [
        f"## {trade_date_str} (UTC)",
        "",
        "### 1. Core-7 FX (Tradable `payout >= 80%`, `>= 65%`)",
        f"- **Сделок**: `{n_hi}` | **WR**: `{_f(wr_hi, '.2f')}` | **EV +0s**: `{_f(ev_hi)}` | **PnL**: `{pnl_hi:+.2f}` | **MaxDD**: `{dd_hi:.2f}` | **ECE**: `{_f(ece_hi, '.4f', '')}`",
        f"- **Реальный клик**: `roll +2s` = `{_f(ev_r2)}` (WR `{_f(wr_r2, '.2f')}`, N=`{n_r2}`) | `roll +3s` = `{_f(ev_r3)}` (N=`{n_r3}`)",
        f"- **Упущенные входы (`60–64%`)**: N=`{n_miss}` | EV +0s = `{_f(ev_miss)}` | `roll +2s` = `{_f(ev_miss_r2)}`",
        "",
        "### 1b. Уверенность и покрытие нейросети (Sharpness / Coverage на Core-7)",
        f"- **Покрытие (`N={n_c7}`)**: `>=60%` = `{cov_60:.1f}%` (`{int(np.sum(p_all >= 0.60))}`) | `>=65%` = `{cov_65:.1f}%` (`{int(np.sum(p_all >= 0.65))}`) | `>=70%` = `{cov_70:.1f}%` (`{int(np.sum(p_all >= 0.70))}`)",
        f"- **Резкость и точность**: Mean Conf `{_f(mean_conf, '.2f')}` (Std `{_f(std_conf, '.2f', 'pp')}`) | Brier `{_f(brier_all, '.4f', '')}` | Log-Loss `{_f(ll_all, '.4f', '')}`",
    ]
    for b in conf_buckets:
        lines.append(
            f"  - `{b['bucket']}`: N=`{b['n']}` ({b['share_pct']:.1f}%) | Pred `{b['pred_pct']:.1f}%` vs Fact WR `{b['wr_pct']:.1f}%` (`{b['gap_pp']:+.1f}pp`) | EV `{b['ev_pct']:+.1f}%` | `roll+2s` `{_f(b['roll2s_ev_pct'])}`"
        )

    if paper_rows:
        lines.append("")
        lines.append("### 2. Симулятор (Paper Trading за день)")
        for pr in paper_rows:
            dec = int(pr["wins"]) + int(pr["losses"])
            pwr = (100.0 * int(pr["wins"]) / dec) if dec > 0 else 0.0
            lines.append(
                f"- **{pr['account_mode']}**: `{pr['total']}` сд. (`{pr['wins']}✅/{pr['losses']}❌`, WR `{pwr:.1f}%`) | PnL: `${float(pr['pnl_usd']):+.2f}`"
            )

    if tf_stats:
        lines.append("")
        lines.append("### 3. По таймфреймам (`>= 65%`)")
        for t in tf_stats:
            lines.append(
                f"- `{t['timeframe']}`: N=`{t['n']}` | WR `{t['wr_pct']:.2f}%` | EV +0s `{t['ev_pct']:+.2f}%` | `roll +2s` `{_f(t['roll2s_ev_pct'])}`"
            )

    if asset_stats:
        lines.append("")
        lines.append("### 4. Что сработало отлично vs где просели (пары, N >= 5)")
        best = asset_stats[:3]
        worst = list(reversed(asset_stats[-2:])) if len(asset_stats) >= 2 else []
        lines.append(
            "- **Лучшие**: "
            + ", ".join(f"`{a['asset']}` ({a['ev_pct']:+.1f}% EV, r2s {_f(a['roll2s_ev_pct'])}, N={a['n']})" for a in best)
        )
        if worst:
            lines.append(
                "- **Худшие**: "
                + ", ".join(f"`{a['asset']}` ({a['ev_pct']:+.1f}% EV, r2s {_f(a['roll2s_ev_pct'])}, N={a['n']})" for a in worst)
            )

    if clusters:
        lines.append("")
        lines.append("### 5. Кластеры убытков дня (DecisionTree, только для накопления гипотез)")
        for c in clusters:
            lines.append(f"- `{c['rule']}` → WR `{c['wr_pct']:.1f}%` (убытков `{c['loss_pct']:.1f}%`, N=`{c['n']}`)")

    lines.append("")
    lines.append(
        f"### 6. Прогресс к обучению `MetaCalibrator --target roll_2s`: `{click_delay_total:,} / {ROLL2S_TARGET_ROWS:,}` ({progress_pct:.1f}%)"
    )
    lines.append("")

    metrics = {
        "trade_date": trade_date_str,
        "total_clean_fx": int(len(df)),
        "core7_tradable_n": int(len(c7)),
        "hi65_n": n_hi,
        "hi65_wr_pct": round(wr_hi, 2) if math.isfinite(wr_hi) else None,
        "hi65_ev_pct": round(ev_hi, 2) if math.isfinite(ev_hi) else None,
        "hi65_pnl": round(pnl_hi, 2),
        "hi65_max_dd": round(dd_hi, 2),
        "hi65_ece": round(ece_hi, 4) if math.isfinite(ece_hi) else None,
        "roll2s_n": n_r2,
        "roll2s_ev_pct": round(ev_r2, 2) if math.isfinite(ev_r2) else None,
        "roll3s_n": n_r3,
        "roll3s_ev_pct": round(ev_r3, 2) if math.isfinite(ev_r3) else None,
        "missed_60_64_n": n_miss,
        "missed_60_64_ev_pct": round(ev_miss, 2) if math.isfinite(ev_miss) else None,
        "confidence_coverage": {
            "cov_60_pct": round(cov_60, 2),
            "cov_65_pct": round(cov_65, 2),
            "cov_70_pct": round(cov_70, 2),
            "mean_conf_pct": round(mean_conf, 2) if math.isfinite(mean_conf) else None,
            "std_conf_pp": round(std_conf, 2) if math.isfinite(std_conf) else None,
            "brier": round(brier_all, 5) if math.isfinite(brier_all) else None,
            "logloss": round(ll_all, 5) if math.isfinite(ll_all) else None,
            "buckets": conf_buckets,
        },
        "assets": asset_stats,
        "timeframes": tf_stats,
        "loss_clusters": clusters,
        "paper": paper_rows,
        "click_delay_total": int(click_delay_total),
    }
    return "\n".join(lines), metrics


def run_and_store_daily_analysis(db_url: str, target_date: Optional[date] = None) -> Tuple[str, Dict[str, Any]]:
    import psycopg2

    d = target_date or datetime.now(timezone.utc).date()
    start_utc = datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=timezone.utc)
    end_utc = start_utc + timedelta(days=1)

    with psycopg2.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(CREATE_TABLE_SQL)
            cur.execute(DAY_OUTCOMES_SQL, {"start_utc": start_utc, "end_utc": end_utc})
            cols = [desc[0] for desc in cur.description]
            df_raw = pd.DataFrame(cur.fetchall(), columns=cols)

            paper_rows: List[Dict[str, Any]] = []
            try:
                cur.execute(PAPER_DAY_SQL, {"start_utc": start_utc, "end_utc": end_utc})
                for r in cur.fetchall():
                    paper_rows.append({
                        "account_mode": str(r[0]),
                        "total": int(r[1]),
                        "wins": int(r[2]),
                        "losses": int(r[3]),
                        "pnl_usd": float(r[4]),
                    })
            except Exception:
                conn.rollback()

            cur.execute(CLICK_DELAY_PROGRESS_SQL)
            cd_total = int(cur.fetchone()[0] or 0)

            md, metrics = build_daily_report(d.isoformat(), df_raw, paper_rows, cd_total)

            cur.execute(
                """
                INSERT INTO daily_self_analysis (trade_date, created_at_utc, summary_md, metrics_json)
                VALUES (%s, NOW(), %s, %s::jsonb)
                ON CONFLICT (trade_date) DO UPDATE
                SET created_at_utc = NOW(),
                    summary_md = EXCLUDED.summary_md,
                    metrics_json = EXCLUDED.metrics_json;
                """,
                (d.isoformat(), md, json.dumps(metrics)),
            )
        conn.commit()
    return md, metrics


def export_journal_markdown(db_url: str, out_path: str, days: int = 7) -> int:
    import psycopg2

    with psycopg2.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute(CREATE_TABLE_SQL)
            cur.execute(
                """
                SELECT trade_date, summary_md
                FROM daily_self_analysis
                ORDER BY trade_date DESC
                LIMIT %s;
                """,
                (max(1, int(days)),),
            )
            rows = cur.fetchall()

    header = [
        "# ValutaBot — Weekly Self-Analysis Journal",
        f"_Exported UTC: {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')} (last {len(rows)} trading days)_",
        "",
        "> Read-only daily diagnostics. Review recurring multi-day patterns weekly; never auto-tune on 1 day of noise.",
        "",
        "---",
        "",
    ]
    body = "\n---\n\n".join(str(r[1]).strip() for r in rows)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(header) + body + "\n")
    return len(rows)


def main() -> int:
    p = argparse.ArgumentParser(description="Daily read-only FX self-analysis journal (PostgreSQL + Markdown export).")
    p.add_argument("--date", default=None, help="UTC date YYYY-MM-DD (default: today UTC)")
    p.add_argument("--export-md", default=None, help="Export last N days from PostgreSQL into a Markdown journal file")
    p.add_argument("--days", type=int, default=7, help="Number of days to export with --export-md (default: 7)")
    args = p.parse_args()

    db_url = os.getenv("DATABASE_URL")
    if not db_url:
        raise RuntimeError("DATABASE_URL is not set.")

    if args.export_md:
        n = export_journal_markdown(db_url, args.export_md, days=args.days)
        print(f"Exported {n} daily reports -> {args.export_md}")
        return 0

    target = date.fromisoformat(args.date) if args.date else datetime.now(timezone.utc).date()
    md, _ = run_and_store_daily_analysis(db_url, target)
    print(md)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
