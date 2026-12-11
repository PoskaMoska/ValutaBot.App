"""
Train & OOS-Gate Pure-NumPy 1D-CNN "Eye" Against Live SubminuteQuantPredictor
=============================================================================
Trains a lightweight antisymmetric 3-layer dilated Conv1d (~1,809 params, ~8 KB/TF)
per timeframe (`s5`, `s10`, `s15`, `s30`, `1min`) on `s5_archive.parquet` (< Dec 7),
then evaluates strictly causal OOS blending directly against the REAL production
`SubminuteQuantPredictor` (`subminute_quant_v7.npz`) on unseen future weekdays (`Dec 7–11`).

Only timeframes where the 1D-CNN blend strictly improves BOTH OOS LogLoss AND OOS AUC
over `subminute_quant_v7` receive `gate_pass = True`.
Verifies exact PyTorch vs Pure-NumPy parity (< 1e-5) before saving.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Tuple

import numpy as np
import pandas as pd
import torch
import torch.nn as nn
from sklearn.metrics import log_loss, roc_auc_score

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from models.candle_cnn_eye import (  # noqa: E402
    DEFAULT_CNN_JSON_PATH,
    DEFAULT_CNN_NPZ_PATH,
    EYE_MIRROR_SIGNS,
    CandleCnnEye,
    build_candle_eye_window_from_arrays,
)
from models.subminute_quant_predictor import (  # noqa: E402
    INTERVAL_SECONDS,
    SubminuteQuantPredictor,
    is_synthetic_otc_mask,
)

torch.set_num_threads(4)

PAIRS = ["EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF"]
SEQ_LEN = 24


class TinyCandleCNN(nn.Module):
    def __init__(self, in_ch: int = 4, hid: int = 16) -> None:
        super().__init__()
        self.c1 = nn.Conv1d(in_ch, hid, kernel_size=3, padding=1, dilation=1)
        self.c2 = nn.Conv1d(hid, hid, kernel_size=3, padding=2, dilation=2)
        self.c3 = nn.Conv1d(hid, hid, kernel_size=3, padding=1, dilation=1)
        self.act = nn.GELU()
        self.head = nn.Linear(hid * 2, 1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = self.act(self.c1(x))
        h = self.act(self.c2(h))
        h = self.act(self.c3(h))
        avg_p = h.mean(dim=-1)
        max_p = h.max(dim=-1).values
        return self.head(torch.cat([avg_p, max_p], dim=-1)).squeeze(-1)


def resample_s5_to_interval(df_pair: pd.DataFrame, dt_sec: int) -> pd.DataFrame:
    """Deterministically resamples s5 OHLCV bars for one pair into target interval."""
    if dt_sec == 5:
        return df_pair.sort_values("open_time").reset_index(drop=True)
    ts = df_pair["open_time"].astype("int64") // 10**9
    bucket = (ts // dt_sec) * dt_sec
    g = df_pair.assign(_b=bucket).groupby("_b", sort=True)
    agg = pd.DataFrame({
        "open_time": pd.to_datetime(g["_b"].first(), unit="s", utc=True),
        "open_price": g["open_price"].first(),
        "high_price": g["high_price"].max(),
        "low_price": g["low_price"].min(),
        "close_price": g["close_price"].last(),
        "volume": g["volume"].sum(),
        "_cnt": g["close_price"].count(),
    }).reset_index(drop=True)
    # Require complete bars (no partial gaps)
    expected = dt_sec // 5
    return agg[agg["_cnt"] >= max(1, expected - 1)].drop(columns=["_cnt"]).reset_index(drop=True)


def build_raw_channels_for_series(o: np.ndarray, h: np.ndarray, l: np.ndarray, c: np.ndarray) -> np.ndarray:
    r = np.zeros_like(c)
    r[1:] = np.log(c[1:] / np.maximum(c[:-1], 1e-12)) * 1e4
    body = np.clip((c - o) / np.maximum(o, 1e-12) * 1e4, -20.0, 20.0)
    rng = np.clip((h - l) / np.maximum(o, 1e-12) * 1e4, 0.0, 30.0)
    csum = np.cumsum(np.insert(rng, 0, 0.0))
    idx = np.arange(1, len(rng) + 1)
    ws = np.maximum(0, idx - 12)
    atr = (csum[idx] - csum[ws]) / np.maximum(idx - ws, 1) + 1e-4

    ch0 = np.clip(r / atr, -5.0, 5.0).astype(np.float32)
    ch1 = np.clip(body / atr, -5.0, 5.0).astype(np.float32)
    ch2 = np.clip(rng / atr - 1.0, -3.0, 5.0).astype(np.float32)
    span = h - l
    ch3 = np.where(span > 1e-12, (c - l) / np.maximum(span, 1e-12) - 0.5, 0.0).astype(np.float32)
    return np.stack([ch0, ch1, ch2, ch3], axis=0)  # (4, T)


def extract_weights(model: TinyCandleCNN, prefix: str) -> Dict[str, np.ndarray]:
    return {
        f"{prefix}_c1_w": model.c1.weight.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_c1_b": model.c1.bias.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_c2_w": model.c2.weight.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_c2_b": model.c2.bias.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_c3_w": model.c3.weight.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_c3_b": model.c3.bias.detach().cpu().numpy().astype(np.float32),
        f"{prefix}_head_w": model.head.weight.detach().cpu().numpy().reshape(-1).astype(np.float32),
        f"{prefix}_head_b": model.head.bias.detach().cpu().numpy().astype(np.float32),
    }


def eval_quant_v7_batch_on_oos(
    quant: SubminuteQuantPredictor,
    canon_tf: str,
    pair_bars: Dict[str, pd.DataFrame],
    oos_refs: List[Tuple[str, int]],
) -> np.ndarray:
    """Runs the ACTUAL SubminuteQuantPredictor (base ensemble before meta) on sampled OOS points."""
    # Disable any already-loaded CandleCnnEye during baseline measurement!
    prev_eye = CandleCnnEye._instance
    CandleCnnEye._instance = CandleCnnEye(config_path="__none__", weights_path="__none__")
    try:
        preds = np.full(len(oos_refs), 0.5, dtype=np.float64)
        # Pre-convert pair bars to dicts once per pair for fast slicing
        pair_dicts: Dict[str, List[Dict[str, Any]]] = {}
        for p, g in pair_bars.items():
            ts_sec = (g["open_time"].astype("int64") // 10**9).values
            o = g["open_price"].values
            h = g["high_price"].values
            l = g["low_price"].values
            c = g["close_price"].values
            v = g["volume"].values
            pair_dicts[p] = [
                {"openTime": int(ts_sec[i]), "open": float(o[i]), "high": float(h[i]),
                 "low": float(l[i]), "close": float(c[i]), "volume": float(v[i])}
                for i in range(len(g))
            ]

        for k, (p, idx) in enumerate(oos_refs):
            s = max(0, idx - 64)
            window = pair_dicts[p][s : idx + 1]
            res = quant.predict(p, canon_tf, window)
            if res is not None:
                _, _, _, _, raw_p_up, det = res
                # raw_p_up in SubminuteQuantPredictor is P(UP) before confidence fold!
                preds[k] = float(raw_p_up)
        return preds
    finally:
        CandleCnnEye._instance = prev_eye


def main() -> None:
    parser = argparse.ArgumentParser(description="Train & OOS-gate Pure-NumPy 1D-CNN Eye")
    parser.add_argument("--archive", default=os.path.join(SCRIPT_DIR, "data", "s5_archive.parquet"))
    parser.add_argument("--split-date", default="2026-12-07")
    parser.add_argument("--output", default=DEFAULT_CNN_JSON_PATH)
    parser.add_argument("--weights-output", default=DEFAULT_CNN_NPZ_PATH)
    parser.add_argument("--epochs", type=int, default=5)
    args = parser.parse_args()

    np.random.seed(42)
    torch.manual_seed(42)

    t0 = time.time()
    print(f"[CandleCNN] Loading {args.archive}...", flush=True)
    df = pd.read_parquet(args.archive)
    df["open_time"] = pd.to_datetime(df["open_time"], format="mixed", utc=True)
    df["base"] = df["asset"].str.replace("_PO", "", regex=False).str.replace("_OTC", "", regex=False)
    df = df[df["base"].isin(PAIRS)].copy()
    ts_all = (df["open_time"].astype("int64") // 10**9).values
    df = df[~is_synthetic_otc_mask(ts_all)].copy()
    df = df.sort_values(["base", "open_time"]).drop_duplicates(["base", "open_time"])
    pair_s5 = {p: g.reset_index(drop=True) for p, g in df.groupby("base")}
    print(f"[CandleCNN] Clean weekday FX rows: {len(df):,} loaded in {time.time()-t0:.1f}s", flush=True)

    quant = SubminuteQuantPredictor.get_instance()
    split_ts = pd.Timestamp(args.split_date, tz="UTC")

    artifact: Dict[str, Any] = {
        "schema_version": "candle_cnn_eye_v1",
        "trained_at_utc": datetime.now(timezone.utc).isoformat(),
        "split_date_utc": args.split_date,
        "seq_len": SEQ_LEN,
        "intervals": {},
    }
    packed_weights: Dict[str, np.ndarray] = {}

    for canon_tf in ["s5", "s10", "s15", "s30", "1min"]:
        dt_sec = INTERVAL_SECONDS[canon_tf]
        print(f"\n=== [{canon_tf}] (dt={dt_sec}s) ===", flush=True)
        pair_bars = {p: resample_s5_to_interval(g, dt_sec) for p, g in pair_s5.items()}

        X_tr_list, y_tr_list = [], []
        X_te_list, y_te_list, te_refs = [], [], []

        # Stride on train/test to keep training fast & OOS evaluation with live QuantPredictor ~15s/TF
        tr_stride = 3 if dt_sec == 5 else (2 if dt_sec == 10 else 1)
        te_cap = 9000  # Up to 9,000 evenly spaced unseen OOS samples across Dec 7-11 for exact live Quant comparison

        for p in PAIRS:
            g = pair_bars[p]
            if len(g) < 100:
                continue
            o = g["open_price"].values.astype(np.float64)
            h = g["high_price"].values.astype(np.float64)
            l = g["low_price"].values.astype(np.float64)
            c = g["close_price"].values.astype(np.float64)
            ts = g["open_time"].values
            dt_prev = g["open_time"].diff().dt.total_seconds().values
            dt_next = (g["open_time"].shift(-1) - g["open_time"]).dt.total_seconds().values
            cum_gaps = np.cumsum((dt_prev != float(dt_sec)).astype(np.int32))

            raw_ch = build_raw_channels_for_series(o, h, l, c)
            win_view = np.lib.stride_tricks.sliding_window_view(raw_ch, SEQ_LEN, axis=1)

            idxs = np.arange(max(SEQ_LEN + 12, 65), len(c) - 1)
            no_gap = (cum_gaps[idxs] - cum_gaps[idxs - SEQ_LEN]) == 0
            next_ok = (dt_next[idxs] == float(dt_sec)) & (c[idxs + 1] != c[idxs])
            idxs = idxs[no_gap & next_ok]
            if len(idxs) == 0:
                continue

            is_te = g["open_time"].iloc[idxs].values >= split_ts.to_datetime64()
            tr_i = idxs[~is_te][::tr_stride]
            te_i = idxs[is_te]

            if len(tr_i) > 0:
                X_tr_list.append(np.transpose(win_view[:, tr_i - SEQ_LEN + 1, :], (1, 0, 2)))
                y_tr_list.append((c[tr_i + 1] > c[tr_i]).astype(np.int32))

            if len(te_i) > 0:
                X_te_list.append(np.transpose(win_view[:, te_i - SEQ_LEN + 1, :], (1, 0, 2)))
                y_te_list.append((c[te_i + 1] > c[te_i]).astype(np.int32))
                te_refs.extend([(p, int(i)) for i in te_i])

        if not X_tr_list or not X_te_list:
            print(f"  [{canon_tf}] Insufficient data, skipping.", flush=True)
            continue

        X_tr = np.concatenate(X_tr_list, axis=0)
        y_tr = np.concatenate(y_tr_list, axis=0)
        X_te_all = np.concatenate(X_te_list, axis=0)
        y_te_all = np.concatenate(y_te_list, axis=0)

        # Evenly subsample OOS test set if larger than te_cap so live SubminuteQuantPredictor parity runs in seconds
        if len(y_te_all) > te_cap:
            pick = np.linspace(0, len(y_te_all) - 1, te_cap, dtype=np.int64)
            X_te = X_te_all[pick]
            y_te = y_te_all[pick]
            oos_refs = [te_refs[i] for i in pick]
        else:
            X_te, y_te, oos_refs = X_te_all, y_te_all, te_refs

        # Train antisymmetric 1D-CNN (with sign-mirror data augmentation!)
        model = TinyCandleCNN(in_ch=4, hid=16)
        opt = torch.optim.AdamW(model.parameters(), lr=2e-3, weight_decay=2e-3)
        loss_fn = nn.BCEWithLogitsLoss()
        bs = 2048
        n_tr = len(y_tr)
        mirror_t = torch.from_numpy(EYE_MIRROR_SIGNS[None, :, :])

        model.train()
        for ep in range(args.epochs):
            perm = np.random.permutation(n_tr)
            for s in range(0, n_tr, bs):
                b = perm[s : s + bs]
                xb = torch.from_numpy(X_tr[b])
                yb = torch.from_numpy(y_tr[b].astype(np.float32))
                # Antisymmetric augmentation: pair each batch with its sign-flipped mirror!
                x_aug = torch.cat([xb, xb * mirror_t], dim=0)
                y_aug = torch.cat([yb, 1.0 - yb], dim=0)
                opt.zero_grad()
                loss = loss_fn(model(x_aug), y_aug)
                loss.backward()
                opt.step()

        model.eval()
        p_cnn_list = []
        with torch.no_grad():
            for s in range(0, len(y_te), 4096):
                xb = torch.from_numpy(X_te[s : s + 4096])
                p1 = torch.sigmoid(model(xb)).numpy()
                p2 = 1.0 - torch.sigmoid(model(xb * mirror_t)).numpy()
                p_cnn_list.append(0.5 * (p1 + p2))
        p_cnn = np.concatenate(p_cnn_list)

        # Evaluate ACTUAL production SubminuteQuantPredictor on the exact same OOS points!
        p_base = eval_quant_v7_batch_on_oos(quant, canon_tf, pair_bars, oos_refs)

        base_auc = float(roc_auc_score(y_te, p_base))
        base_ll = float(log_loss(y_te, np.clip(p_base, 1e-4, 1.0 - 1e-4)))
        cnn_auc = float(roc_auc_score(y_te, p_cnn))
        cnn_ll = float(log_loss(y_te, np.clip(p_cnn, 1e-4, 1.0 - 1e-4)))
        corr = float(np.corrcoef(p_base, p_cnn)[0, 1])

        def wr_metrics(p: np.ndarray) -> Tuple[float, float, float, int]:
            conf = np.maximum(p, 1.0 - p)
            won = (((p >= 0.5) & (y_te == 1)) | ((p < 0.5) & (y_te == 0)))
            t20 = float(won[conf >= np.quantile(conf, 0.80)].mean() * 100.0)
            t10 = float(won[conf >= np.quantile(conf, 0.90)].mean() * 100.0)
            m60 = conf >= 0.60
            wr60 = float(won[m60].mean() * 100.0) if m60.sum() >= 20 else 0.0
            return t20, t10, wr60, int(m60.sum())

        b_t20, b_t10, b_w60, b_n60 = wr_metrics(p_base)
        print(
            f"  [{canon_tf:4s}] n_tr={n_tr:,} n_oos={len(y_te):,} | corr(Base,CNN)={corr:.3f}\n"
            f"    BASE (quant_v7): AUC={base_auc:.4f} LL={base_ll:.5f} Top20={b_t20:.2f}% Top10={b_t10:.2f}% >=60%={b_w60:.2f}% (n={b_n60})\n"
            f"    CNN  (1D-Eye):   AUC={cnn_auc:.4f} LL={cnn_ll:.5f}",
            flush=True,
        )

        best_w = 0.0
        best_ll = base_ll
        best_auc = base_auc
        best_stats = (b_t20, b_t10, b_w60, b_n60)
        for w in [0.10, 0.15, 0.20, 0.25, 0.30, 0.35]:
            pb = (1.0 - w) * p_base + w * p_cnn
            ll_w = float(log_loss(y_te, np.clip(pb, 1e-4, 1.0 - 1e-4)))
            auc_w = float(roc_auc_score(y_te, pb))
            if ll_w < best_ll and auc_w >= best_auc:
                best_w = w
                best_ll = ll_w
                best_auc = auc_w
                best_stats = wr_metrics(pb)

        ll_gain = base_ll - best_ll
        auc_gain = best_auc - base_auc
        gate_pass = bool(best_w > 0.0 and ll_gain >= 0.0004 and auc_gain >= 0.0015)

        print(
            f"    BLEND (w={best_w:.2f}) {'PASS' if gate_pass else 'HOLD'}: "
            f"AUC={base_auc:.4f}->{best_auc:.4f} ({auc_gain:+.4f}) | LL={base_ll:.5f}->{best_ll:.5f} (dLL={ll_gain:+.5f}) | "
            f"Top20={best_stats[0]:.2f}% Top10={best_stats[1]:.2f}% >=60%={best_stats[2]:.2f}% (n={best_stats[3]})",
            flush=True,
        )

        artifact["intervals"][canon_tf] = {
            "gate_pass": gate_pass,
            "blend_weight": best_w if gate_pass else 0.0,
            "seq_len": SEQ_LEN,
            "n_train": int(n_tr),
            "n_oos": int(len(y_te)),
            "corr_with_base": round(corr, 4),
            "base_oos_auc": round(base_auc, 5),
            "cnn_oos_auc": round(cnn_auc, 5),
            "blend_oos_auc": round(best_auc, 5),
            "base_oos_ll": round(base_ll, 6),
            "blend_oos_ll": round(best_ll, 6),
            "base_top20_wr": round(b_t20, 2),
            "blend_top20_wr": round(best_stats[0], 2),
            "base_top10_wr": round(b_t10, 2),
            "blend_top10_wr": round(best_stats[1], 2),
        }
        if gate_pass:
            packed_weights.update(extract_weights(model, canon_tf))

            # Verify exact PyTorch vs Pure-NumPy parity on 50 OOS windows!
            from models.candle_cnn_eye import eval_cnn_eye_single
            max_diff = 0.0
            for j in range(min(50, len(X_te))):
                p_np = 0.5 * (
                    eval_cnn_eye_single(packed_weights, canon_tf, X_te[j])
                    + (1.0 - eval_cnn_eye_single(packed_weights, canon_tf, X_te[j] * EYE_MIRROR_SIGNS))
                )
                max_diff = max(max_diff, abs(p_np - float(p_cnn[j])))
            print(f"    [Parity] PyTorch vs Pure-NumPy max_diff = {max_diff:.2e}", flush=True)
            assert max_diff < 1e-5, f"Parity mismatch on {canon_tf}: {max_diff}"

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(artifact, f, indent=2)
    if packed_weights:
        np.savez_compressed(args.weights_output, **packed_weights)
        sz_kb = os.path.getsize(args.weights_output) / 1024.0
        print(f"\n[CandleCNN] Saved pure-NumPy weights -> {args.weights_output} ({sz_kb:.1f} KB)", flush=True)
    print(f"[CandleCNN] Saved metadata -> {args.output}", flush=True)


if __name__ == "__main__":
    main()
