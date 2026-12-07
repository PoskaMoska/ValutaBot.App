"""
FastAPI ML microservice - SOTA Neural Brain (PatchTST DualStream Transformer)
Dedicated high-performance inference engine for ValutaBot.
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
from models.patch_tst_predictor import PatchTSTPredictor
from models.subminute_quant_predictor import SubminuteQuantPredictor

# No default: without INTERNAL_API_SECRET all protected endpoints are rejected (fail closed).
_API_SECRET = os.environ.get("INTERNAL_API_SECRET") or None
START_TIME = time.time()

# Dedicated worker pool for CPU-bound PyTorch inference tasks (prevents event loop starvation under burst load)
inference_executor = concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, os.cpu_count() or 2)), thread_name_prefix="patch_tst_worker")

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

@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        quant_predictor = SubminuteQuantPredictor.get_instance()
        log.info(f"[Startup] SubminuteQuantPredictor warmed up (intervals: {sorted(quant_predictor.loaded_intervals)})")
    except Exception as e:
        log.error(f"[Startup] SubminuteQuantPredictor warm-up failed: {e}", exc_info=True)

    # Lazy-load PyTorch/PatchTST by default (~400 MB RSS saved when serving s5..1min via pure-NumPy quant).
    # Set EAGER_PATCH_TST=true to restore eager PyTorch warm-up at startup.
    if os.getenv("EAGER_PATCH_TST", "").strip().lower() == "true":
        try:
            predictor = PatchTSTPredictor.get_instance()
            active = predictor.is_available()
            log.info(f"[Startup] PatchTST Neural Brain warmed up eagerly (available: {active}, tag: {predictor._arch_tag})")
        except Exception as e:
            log.error(f"[Startup] PatchTST warm-up failed: {e}", exc_info=True)
    else:
        status = PatchTSTPredictor.probe_status()
        log.info(
            f"[Startup] PatchTST Neural Brain in lazy-load mode "
            f"(weights_on_disk: {status['available']}, tag: {status['version']}; PyTorch deferred until >=5m inference)"
        )

    yield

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
    patch_status = PatchTSTPredictor.probe_status()
    patch_ok = bool(patch_status["available"])
    patch_ver = patch_status["version"]
    patch_arch = patch_status["architecture"]
    patch_metrics = patch_status["metrics"]
    quant_intervals = sorted(SubminuteQuantPredictor.get_instance().loaded_intervals)

    result = {
        "status": "ok",
        "uptime_seconds": uptime,
        "models_loaded": (1 if patch_status["loaded_in_ram"] else 0) + (1 if quant_intervals else 0),
        "quant_intervals": quant_intervals,
        "patch_tst_available": patch_ok,
        "patch_tst_loaded_in_ram": bool(patch_status["loaded_in_ram"]),
        "patch_tst_version": patch_ver,
        "architecture": patch_arch,
        "metrics": patch_metrics,
        "models": [{"name": patch_arch, "version": patch_ver, "accuracy": patch_metrics.get("accuracy")}] if patch_ok else [],
        "drift": patch_status["drift"]
    }
    return result

@app.api_route("/reload-models", methods=["GET", "POST"])
def reload_models():
    SubminuteQuantPredictor._instance = None
    quant_pred = SubminuteQuantPredictor.get_instance()
    if PatchTSTPredictor._instance is not None:
        PatchTSTPredictor._instance._load_model()
    patch_status = PatchTSTPredictor.probe_status()
    return {
        "status": "ok",
        "available": patch_status["available"],
        "loaded_in_ram": patch_status["loaded_in_ram"],
        "quant_intervals": sorted(quant_pred.loaded_intervals),
        "architecture": patch_status["architecture"],
        "metrics": patch_status["metrics"]
    }

@app.get("/diagnostics/drift")
def get_drift_diagnostics():
    if PatchTSTPredictor._instance is None:
        status = PatchTSTPredictor.probe_status()
        if not status["available"]:
            raise HTTPException(status_code=503, detail="Neural Brain model not available")
        return {
            "sample_count": 0,
            "window_size": 100,
            "mean_entropy": 0.0,
            "drift_detected": False,
            "drift_type": "LAZY_UNLOADED",
            "class_frequencies": {"HOLD": 0.0, "BUY": 0.0, "PUT": 0.0},
        }
    patch_pred = PatchTSTPredictor.get_instance()
    if not patch_pred.is_available():
        raise HTTPException(status_code=503, detail="Neural Brain model not available")
    return patch_pred.drift_detector.get_status()

@app.get("/models")
def list_models():
    patch_status = PatchTSTPredictor.probe_status()
    if patch_status["available"]:
        m = patch_status["metrics"] or {}
        return [{
            "symbol": "ALL",
            "interval": "ALL",
            "model_name": patch_status["architecture"],
            "version": patch_status["version"],
            "loaded_in_ram": patch_status["loaded_in_ram"],
            "accuracy": m.get("accuracy"),
            "val_loss": m.get("val_loss"),
            "ece": m.get("ece")
        }]
    return []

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
                "raw_confidence": round(float(q_raw), 4),
                "raw_uncapped_prob": q_det.get("raw_uncapped_prob"),
                "ml_score": round(float((q_raw - 0.5) * 2.0), 4),
                "top_features": q_det.get("top_features") or [],
            }
            return Response(content=orjson.dumps(resp), media_type="application/json")

    patch_predictor = PatchTSTPredictor.get_instance()
    if not patch_predictor.is_available():
        raise HTTPException(status_code=503, detail="Neural Brain model not available")

    if await request.is_disconnected():
        return Response(status_code=499)
    loop = asyncio.get_running_loop()
    neural_res = await loop.run_in_executor(
        inference_executor,
        patch_predictor.predict,
        symbol, interval, candles, mtf_candles,
        macro_ctx, smc_ctx, payout
    )

    if neural_res is None:
        raise HTTPException(status_code=500, detail="Inference returned null")

    n_dir, n_conf, n_ver, n_hor, n_raw = neural_res
    m = patch_predictor.metrics or {}
    resp = {
        "direction": n_dir,
        "confidence": round(float(n_conf), 4),
        "probability": round(float(n_conf), 4),
        "model_version": n_ver,
        "version": n_ver,
        "horizon_candles": n_hor,
        "accuracy": m.get("accuracy"),
        "auc": None,
        "n_train": m.get("n_val"),
        "variance_estimate": None,
        "raw_confidence": round(float(n_raw), 4),
        "ml_score": round(float((n_raw - 0.5) * 2.0), 4),
        "top_features": ["PatchTST_MicroCrossAttn", "DualStream_SequenceTransformer", "MacroContext", "SMCAnchors"],
    }
    return Response(content=orjson.dumps(resp), media_type="application/json")

@app.post("/feedback")
def feedback(req: TrainFeedback):
    """Receives live trade outcome feedback. Neural Brain trains on dataset_v3.npz via train_brain.py."""
    log.info(f"[Trade Feedback] {req.asset} ({req.timeframe}): {'WIN' if req.was_win else 'LOSS'} | Dir: {req.direction} Entry: {req.entry_price} Exit: {req.exit_price}")
    return {"status": "ok", "message": "Feedback recorded."}

@app.post("/train", response_model=TrainResponse)
def train(req: TrainRequest):
    return TrainResponse(
        symbol=req.symbol,
        interval=normalize_interval(req.interval),
        version="patch_tst_v3",
        accuracy=PatchTSTPredictor.get_instance().metrics.get("accuracy", 0.0)
    )

@app.post("/train/sync", response_model=TrainResponse)
def train_sync(req: TrainRequest):
    return TrainResponse(
        symbol=req.symbol,
        interval=normalize_interval(req.interval),
        version="patch_tst_v3",
        accuracy=PatchTSTPredictor.get_instance().metrics.get("accuracy", 0.0)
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
    # FIX R4-#4: limit_max_requests forces uvicorn to recycle the worker process after N
    # requests, releasing accumulated CPython gen-2 garbage and fragmented RSS memory.
    # This is the standard production pattern for Python HTTP services; 50_000 requests
    # (~14h at 1 req/s, or ~80min at 10 req/s) is conservative enough to prevent OOM
    # without adding observable restart latency (uvicorn drains in-flight requests first).
    # timeout_keep_alive prevents idle connections from holding file descriptors.
    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=port,
        reload=False,
        limit_max_requests=50_000,
        timeout_keep_alive=30,
    )
