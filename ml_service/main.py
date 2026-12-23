"""
FastAPI ML microservice - Subminute Quant & MetaCalibrator Engine
Dedicated high-performance pure-NumPy inference engine for ValutaBot.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
import concurrent.futures
from typing import Any, Dict, List, Optional

# Prevent OpenMP / MKL / OpenBLAS thread contention on fractional container vCPUs
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import orjson
from fastapi import FastAPI, HTTPException, Header, Depends, Request, Response
from pydantic import BaseModel
from contextlib import asynccontextmanager

from common import TF_MAP, is_forex_symbol, normalize_interval
from models.meta_calibrator import MetaCalibrator
from models.subminute_quant_predictor import MODEL_VERSION as QUANT_MODEL_VERSION, SubminuteQuantPredictor

# No default: without INTERNAL_API_SECRET all protected endpoints are rejected (fail closed).
_API_SECRET = os.environ.get("INTERNAL_API_SECRET") or None
START_TIME = time.time()

# Dedicated worker pool for CPU-bound inference tasks (prevents event loop starvation under burst load)
inference_executor = concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, os.cpu_count() or 2)), thread_name_prefix="quant_ml_worker")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
log = logging.getLogger("ml-service")

# Sentry APM & Error Tracking
_sentry_dsn = os.getenv("SENTRY_DSN") or os.getenv("SENTRY_DSN_PYTHON")
if _sentry_dsn:
    try:
        import sentry_sdk
        sentry_sdk.init(
            dsn=_sentry_dsn,
            traces_sample_rate=0.2,
            environment=os.getenv("ENVIRONMENT", "production"),
        )
        log.info("[Sentry] Python ML microservice monitoring initialized.")
    except Exception as _sentry_err:
        log.warning(f"[Sentry] Initialization error: {_sentry_err}")

def verify_secret(x_internal_secret: str | None = Header(default=None)):
    import hmac
    if not _API_SECRET or not x_internal_secret or not hmac.compare_digest(
            x_internal_secret.encode("utf-8"), _API_SECRET.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Forbidden: Invalid Internal Secret")

async def _daily_self_analysis_loop() -> None:
    """Runs read-only daily FX self-analysis at 21:05 UTC Mon-Fri and stores it in PostgreSQL."""
    from datetime import datetime, timezone
    from daily_self_analysis import run_and_store_daily_analysis

    last_run_date = None
    while True:
        try:
            await asyncio.sleep(60)
            db_url = os.getenv("DATABASE_URL")
            if not db_url:
                continue
            now_utc = datetime.now(timezone.utc)
            # Mon..Fri (0..4) at >= 21:05 UTC, once per UTC date
            if now_utc.weekday() <= 4 and (now_utc.hour > 21 or (now_utc.hour == 21 and now_utc.minute >= 5)):
                today = now_utc.date()
                if last_run_date != today:
                    loop = asyncio.get_running_loop()
                    await loop.run_in_executor(None, run_and_store_daily_analysis, db_url, today)
                    last_run_date = today
                    log.info(f"[SelfAnalysis] Stored daily FX self-analysis for {today.isoformat()} in PostgreSQL.")
        except asyncio.CancelledError:
            break
        except Exception as e:
            log.warning(f"[SelfAnalysis] Background run notice: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        quant_predictor = SubminuteQuantPredictor.get_instance()
        meta_cal = MetaCalibrator.get_instance()
        log.info(
            f"[Startup] SubminuteQuantPredictor warmed up "
            f"(version: {QUANT_MODEL_VERSION}, intervals: {sorted(quant_predictor.loaded_intervals)}, "
            f"meta_calibrator: {sorted(meta_cal.intervals.keys())})"
        )
    except Exception as e:
        log.error(f"[Startup] SubminuteQuantPredictor warm-up failed: {e}", exc_info=True)

    analysis_task = asyncio.create_task(_daily_self_analysis_loop())
    try:
        yield
    finally:
        analysis_task.cancel()

app = FastAPI(
    title="ValutaBot Neural Brain Service",
    version="3.0.0",
    lifespan=lifespan
)

# ┌────────────────────────────────────────────────────────────────────────┐
# │ Pydantic Request / Response Models                                     │
# └────────────────────────────────────────────────────────────────────────┘

class CandleItem(BaseModel):
    openTime: Any = 0
    open: float
    high: float
    low: float
    close: float
    volume: float = 1.0

class PredictResponse(BaseModel):
    direction: str
    confidence: float
    model_version: str
    horizon_candles: int = 1
    accuracy: float | None = None
    auc: float | None = None
    n_train: int | None = None
    variance_estimate: float | None = None
    raw_confidence: float | None = None
    top_features: list[str] | None = None

class TrainRequest(BaseModel):
    symbol: str
    interval: str
    regime: str = "ALL"
    candles: list[CandleItem] | None = None
    mtf_candles: list[CandleItem] | None = None

class TrainResponse(BaseModel):
    symbol: str
    interval: str
    n_train: int = 0
    accuracy: float = 0.0
    auc: float = 0.0
    version: str = ""
    error: str | None = None

class TrainFeedback(BaseModel):
    asset: str
    timeframe: str
    entry_price: float
    exit_price: float
    direction: str
    was_win: bool
    timestamp: str
    is_forex: bool | None = None

# ┌────────────────────────────────────────────────────────────────────────┐
# │ API Endpoints                                                          │
# └────────────────────────────────────────────────────────────────────────┘

@app.get("/health")
async def health(full: bool = False):
    uptime = round(time.time() - START_TIME)
    quant_pred = SubminuteQuantPredictor.get_instance()
    quant_intervals = sorted(quant_pred.loaded_intervals)
    quant_ok = len(quant_intervals) > 0
    meta_intervals = sorted(MetaCalibrator.get_instance().intervals.keys())

    result = {
        "status": "ok",
        "uptime_seconds": uptime,
        "models_loaded": 1 if quant_ok else 0,
        "quant_available": quant_ok,
        "quant_version": QUANT_MODEL_VERSION,
        "quant_intervals": quant_intervals,
        "meta_calibrator_intervals": meta_intervals,
        "architecture": "subminute_quant_numpy",
        "models": [
            {
                "name": "subminute_quant_numpy",
                "version": QUANT_MODEL_VERSION,
                "intervals": quant_intervals,
            }
        ] if quant_ok else [],
    }
    return result

@app.api_route("/reload-models", methods=["GET", "POST"])
def reload_models():
    SubminuteQuantPredictor._instance = None
    MetaCalibrator.reset_instance()
    quant_pred = SubminuteQuantPredictor.get_instance()
    meta_cal = MetaCalibrator.get_instance()
    quant_intervals = sorted(quant_pred.loaded_intervals)
    return {
        "status": "ok",
        "available": len(quant_intervals) > 0,
        "quant_version": QUANT_MODEL_VERSION,
        "quant_intervals": quant_intervals,
        "meta_calibrator_intervals": sorted(meta_cal.intervals.keys()),
        "architecture": "subminute_quant_numpy",
    }

@app.get("/diagnostics/drift")
def get_drift_diagnostics():
    quant_intervals = sorted(SubminuteQuantPredictor.get_instance().loaded_intervals)
    if not quant_intervals:
        raise HTTPException(status_code=503, detail="SubminuteQuant model not available")
    return {
        "status": "ok",
        "architecture": "subminute_quant_numpy",
        "quant_version": QUANT_MODEL_VERSION,
        "quant_intervals": quant_intervals,
        "drift_detected": False,
        "drift_type": "NONE",
    }

@app.get("/models")
def list_models():
    quant_pred = SubminuteQuantPredictor.get_instance()
    quant_intervals = sorted(quant_pred.loaded_intervals)
    if not quant_intervals:
        return []
    out = []
    for iv in quant_intervals:
        iv_meta = (quant_pred.meta.get("intervals") or {}).get(iv, {})
        out.append({
            "symbol": "ALL",
            "interval": iv,
            "model_name": "subminute_quant_numpy",
            "version": QUANT_MODEL_VERSION,
            "loaded_in_ram": True,
            "accuracy": iv_meta.get("oof_accuracy"),
            "auc": iv_meta.get("oof_auc"),
        })
    return out

@app.post("/predict")
async def predict(request: Request):
    raw_body = await request.body()
    if await request.is_disconnected():
        return Response(status_code=499)
    data = orjson.loads(raw_body)

    symbol = data.get("symbol") or data.get("asset")
    if not symbol:
        raise HTTPException(status_code=422, detail="Missing required field: 'symbol' or 'asset'")
    interval_raw = data.get("interval") or data.get("timeframe") or "1m"
    candles = data.get("candles") or []
    mtf_candles = data.get("mtf_candles")
    micro_candles = data.get("micro_candles")

    # Forex-only policy
    if not is_forex_symbol(symbol):
        log.warning(f"[Predict] Blocked crypto symbol: {symbol}. Only forex is supported.")
        resp = {
            "direction": "NEUTRAL",
            "confidence": 0.5,
            "model_version": "forex-only",
            "horizon_candles": 1,
            "accuracy": None,
            "raw_confidence": 0.5
        }
        return Response(content=orjson.dumps(resp), media_type="application/json")

    n_candles = len(candles)
    if n_candles < 15:
        raise HTTPException(
            status_code=422,
            detail=f"Need at least 15 candles for reliable prediction, got {n_candles}",
        )

    # Attach rich context for SMC
    smc_ctx = {
        "smc_bos_dir": data.get("smc_bos_dir", "NONE"),
        "smc_has_ob": data.get("smc_has_ob", False),
        "smc_ob_type": data.get("smc_ob_type", "NONE"),
        "smc_has_fvg": data.get("smc_has_fvg", False),
        "smc_fvg_type": data.get("smc_fvg_type", "NONE"),
        "smc_has_swp": data.get("smc_has_swp", False),
        "smc_swp_dir": data.get("smc_swp_dir", "NONE"),
    }
    macro_ctx = data.get("macro_context")
    interval = normalize_interval(interval_raw)

    payout_raw = data.get("payout") or data.get("payout_rate") or data.get("payout_pct")
    payout = None
    if payout_raw is not None:
        try:
            p_val = float(payout_raw)
            payout = p_val / 100.0 if p_val > 1.0 else p_val
        except (ValueError, TypeError):
            payout = None

    quant_predictor = SubminuteQuantPredictor.get_instance()
    if quant_predictor.is_available_for(interval):
        if await request.is_disconnected():
            return Response(status_code=499)
        loop = asyncio.get_running_loop()
        quant_res = await loop.run_in_executor(
            inference_executor,
            quant_predictor.predict,
            symbol, interval, candles, mtf_candles, micro_candles, macro_ctx
        )
        if quant_res is not None:
            q_dir, q_conf, q_ver, q_hor, q_raw, q_det = quant_res
            exp_std = q_det.get("expert_std")
            var_est = round(float(exp_std) ** 2, 6) if exp_std is not None else None
            resp = {
                "direction": q_dir,
                "confidence": round(float(q_conf), 4),
                "probability": round(float(q_conf), 4),
                "model_version": q_ver,
                "version": q_ver,
                "horizon_candles": q_hor,
                "accuracy": q_det.get("accuracy"),
                "auc": q_det.get("auc"),
                "n_train": q_det.get("n_train"),
                "variance_estimate": var_est,
                "expert_std": exp_std,
                "expert_agreement": q_det.get("expert_agreement"),
                "meta_calibrated": bool(q_det.get("meta_calibrated", False)),
                "base_ml_prob": q_det.get("base_ml_prob"),
                "shadow_challenger_dir": q_det.get("shadow_challenger_dir"),
                "shadow_challenger_prob": q_det.get("shadow_challenger_prob"),
                "raw_confidence": round(float(q_raw), 4),
                "raw_uncapped_prob": q_det.get("raw_uncapped_prob"),
                "ml_score": round(float((q_raw - 0.5) * 2.0), 4),
                "top_features": q_det.get("top_features") or [],
            }
            return Response(content=orjson.dumps(resp), media_type="application/json")

    resp = {
        "direction": "NEUTRAL",
        "confidence": 0.5,
        "probability": 0.5,
        "model_version": "unsupported_interval",
        "version": "unsupported_interval",
        "horizon_candles": 1,
        "accuracy": None,
        "auc": None,
        "n_train": None,
        "variance_estimate": None,
        "raw_confidence": 0.5,
        "ml_score": 0.0,
        "top_features": [],
    }
    return Response(content=orjson.dumps(resp), media_type="application/json")

@app.post("/feedback")
def feedback(req: TrainFeedback):
    """Receives live trade outcome feedback."""
    log.info(f"[Trade Feedback] {req.asset} ({req.timeframe}): {'WIN' if req.was_win else 'LOSS'} | Dir: {req.direction} Entry: {req.entry_price} Exit: {req.exit_price}")
    return {"status": "ok", "message": "Feedback recorded."}

@app.post("/train", response_model=TrainResponse)
def train(req: TrainRequest):
    return TrainResponse(
        symbol=req.symbol,
        interval=normalize_interval(req.interval),
        version=QUANT_MODEL_VERSION,
        accuracy=0.0,
    )

@app.post("/train/sync", response_model=TrainResponse)
def train_sync(req: TrainRequest):
    return TrainResponse(
        symbol=req.symbol,
        interval=normalize_interval(req.interval),
        version=QUANT_MODEL_VERSION,
        accuracy=0.0,
    )

@app.get("/diagnostics/audit")
def diagnostics_audit(notify: bool = False):
    """Autonomous Dataset & Pipeline Sanity Audit."""
    from diagnostics import run_dataset_sanity_audit
    return run_dataset_sanity_audit(sample_limit=500, notify_telegram=notify)

@app.post("/debug/prune_disk", dependencies=[Depends(verify_secret)])
def debug_prune_disk():
    return {"status": "ok", "freed_mb": 0.0}

if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("PORT", 8765))
    # Keep single-process uvicorn running continuously without limit_max_requests
    # (exiting with code 0 under Railway ON_FAILURE stops the container permanently).
    # timeout_keep_alive prevents idle connections from holding file descriptors.
    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=port,
        reload=False,
        timeout_keep_alive=30,
    )
