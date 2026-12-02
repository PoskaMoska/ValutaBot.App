"""
Incremental Exporter for Parallel Weekday & Weekend OTC s5 Candles -> Local Parquet Archive
===========================================================================================
Archives `weekend_otc_candles (interval='s5')` — including both weekend `*_PO` and 24/7 parallel
`*_OTC` streams with `crowd_sentiment` — into a compressed local Parquet file
(`ml_service/data/otc_archive.parquet`) before the 30-day hot Postgres retention trims older rows.

Usage:
    set DATABASE_URL=postgresql://...
    py ml_service/export_otc_archive.py
"""

from __future__ import annotations

import argparse
import os
import sys
from datetime import timedelta, timezone
from typing import Optional

import pandas as pd
import psycopg2

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ARCHIVE_PATH = os.path.join(SCRIPT_DIR, "data", "otc_archive.parquet")

OTC_COLUMNS = [
    "asset",
    "open_time",
    "open_price",
    "high_price",
    "low_price",
    "close_price",
    "volume",
    "crowd_sentiment",
]


def normalize_otc_frame(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return pd.DataFrame(columns=OTC_COLUMNS)

    out = df.copy()
    for col in OTC_COLUMNS:
        if col not in out.columns:
            out[col] = 50.0 if col == "crowd_sentiment" else (0.0 if col == "volume" else "")
    out = out[OTC_COLUMNS]
    out["asset"] = out["asset"].astype(str).str.strip()
    out["open_time"] = out["open_time"].astype(str).str.strip()
    for col in ("open_price", "high_price", "low_price", "close_price", "volume", "crowd_sentiment"):
        out[col] = pd.to_numeric(out[col], errors="coerce").astype("float64")
    out["crowd_sentiment"] = out["crowd_sentiment"].fillna(50.0)
    out = out.dropna(subset=["open_price", "high_price", "low_price", "close_price"])
    out = out[(out["asset"] != "") & (out["open_time"] != "")]
    return out


def _parse_iso_utc(series: pd.Series) -> pd.Series:
    try:
        return pd.to_datetime(series, format="ISO8601", utc=True, errors="coerce")
    except ValueError:
        return pd.to_datetime(series, utc=True, errors="coerce")


def merge_otc_frames(existing_df: Optional[pd.DataFrame], fresh_df: Optional[pd.DataFrame]) -> pd.DataFrame:
    parts = [
        df for df in (normalize_otc_frame(existing_df), normalize_otc_frame(fresh_df))
        if not df.empty
    ]
    if not parts:
        return pd.DataFrame(columns=OTC_COLUMNS)

    merged = pd.concat(parts, ignore_index=True)
    merged["_ts_key"] = _parse_iso_utc(merged["open_time"])
    merged = merged.dropna(subset=["_ts_key"])
    merged = merged.drop_duplicates(subset=["asset", "_ts_key"], keep="last")
    merged = merged.sort_values(["asset", "_ts_key"], kind="mergesort").drop(columns=["_ts_key"]).reset_index(drop=True)
    return merged


def _compute_incremental_cutoff(existing_df: pd.DataFrame, overlap_minutes: int) -> Optional[str]:
    if existing_df.empty:
        return None
    ts_max = _parse_iso_utc(existing_df["open_time"]).max()
    if pd.isna(ts_max):
        return None
    cutoff = ts_max.to_pydatetime().astimezone(timezone.utc) - timedelta(minutes=max(1, overlap_minutes))
    return cutoff.strftime("%Y-%m-%dT%H:%M:%S+00:00")


def export_otc_archive(
    db_url: str,
    out_path: str = DEFAULT_ARCHIVE_PATH,
    overlap_minutes: int = 5,
    compression: str = "zstd",
) -> pd.DataFrame:
    if not db_url:
        raise ValueError("DATABASE_URL / --db-url is required.")

    existing_df = pd.read_parquet(out_path) if os.path.exists(out_path) else pd.DataFrame(columns=OTC_COLUMNS)
    existing_norm = normalize_otc_frame(existing_df)
    since_iso = _compute_incremental_cutoff(existing_norm, overlap_minutes)

    conn = psycopg2.connect(db_url, options="-c default_transaction_read_only=on", connect_timeout=20)
    try:
        cur = conn.cursor()
        if since_iso:
            sql = """
                SELECT asset, open_time, open_price, high_price, low_price, close_price, volume,
                       COALESCE(crowd_sentiment, 50.0) AS crowd_sentiment
                FROM weekend_otc_candles
                WHERE interval = 's5' AND open_time >= %s::timestamptz
                ORDER BY asset, open_time ASC
            """
            cur.execute(sql, (since_iso,))
        else:
            sql = """
                SELECT asset, open_time, open_price, high_price, low_price, close_price, volume,
                       COALESCE(crowd_sentiment, 50.0) AS crowd_sentiment
                FROM weekend_otc_candles
                WHERE interval = 's5'
                ORDER BY asset, open_time ASC
            """
            cur.execute(sql)
        rows = cur.fetchall()
        cols = [d[0] for d in cur.description] if cur.description else OTC_COLUMNS
        fresh_df = pd.DataFrame(rows, columns=cols)
    finally:
        conn.close()

    merged = merge_otc_frames(existing_norm, fresh_df)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_path = f"{out_path}.tmp.parquet"
    merged.to_parquet(tmp_path, index=False, compression=compression)
    os.replace(tmp_path, out_path)

    size_mb = os.path.getsize(out_path) / (1024.0 * 1024.0)
    min_t = merged["open_time"].min() if not merged.empty else "-"
    max_t = merged["open_time"].max() if not merged.empty else "-"
    mode = f"incremental >= {since_iso}" if since_iso else "full"
    print(
        f"[export_otc_archive] Mode={mode} | fetched={len(fresh_df):,} | total={len(merged):,} | "
        f"span={min_t} .. {max_t} | size={size_mb:.2f} MB -> {out_path}",
        flush=True,
    )
    return merged


def main() -> None:
    parser = argparse.ArgumentParser(description="Export & incrementally update local OTC s5 Parquet archive.")
    parser.add_argument("--db-url", default=os.environ.get("DATABASE_URL", ""), help="PostgreSQL DSN")
    parser.add_argument("--out", default=DEFAULT_ARCHIVE_PATH, help="Output Parquet path")
    parser.add_argument("--overlap-minutes", type=int, default=5, help="Overlap minutes for idempotent upserts")
    args = parser.parse_args()

    try:
        export_otc_archive(args.db_url, out_path=args.out, overlap_minutes=args.overlap_minutes)
    except Exception as exc:
        print(f"[export_otc_archive] Error: {exc}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
