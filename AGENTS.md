# ValutaBot.App — Project Map & Agent Entry Point

High-frequency Pocket Option FX / OTC binary-options analytics platform & Telegram MiniApp (`@valutaPocket_bot`).
- **Production**: Railway (`https://valutabotapp-production-c06b.up.railway.app`)
- **Stack**: ASP.NET Core 9 (`MiniApp/`) + Python FastAPI ML microservice (`ml_service/`) + PostgreSQL

---

## 1. Architecture Map

### C# Backend, Telegram Bot & MiniApp (`MiniApp/`)
- `MiniApp/Features/MarketAnalysis/MarketAnalysisOrchestrator.cs` — main signal orchestration pipeline (candles → ML → rules → telemetry → DB).
- `MiniApp/Features/MarketAnalysis/Engines/` — `ConfluenceMatrixEngine.cs`, `MacroContextEngine.cs`, `SubminuteNoiseGatekeeper.cs`, `WalkForwardValidationEngine.cs`, `SmcEngine.cs`, `ContinuousStateEngine.cs`.
- `MiniApp/Engines/` — `TechnicalAnalysisEngine.cs`, `StatefulIndicators.cs`, `StatefulSmc.cs`, `IndicatorCache.cs`, `AutoCalibrationEngine.cs`.
- `MiniApp/Services/`:
  - `PocketOptionWebSocketStream.cs` + `RealtimeTickCollector.cs` — live 24/7 tick/candle ingestion (`PriceFeed.CandleKey(asset)`, `TryGetTickPriceAtOrBefore` for `+1s..+5s` click-delay measurement).
  - `MLPythonService.cs` — HTTP client to `ml_service/` (passes primary + parallel Shadow Challenger scores).
  - `PendingTradeVerificationService.cs` — verifies outcomes & writes `click_delay` + `shadow_challenger_*` into `trade_outcomes.ml_telemetry`.
  - `PaperTradingService.cs` & `WeekendShadowExperimentService.cs` — **KEEP** (separate `weekday` FX vs `weekend_sim` OTC tracking).
- `MiniApp/Telegram/` — bot commands (`TelegramBotService*.cs`, `Commands/AdminPanelCommand.cs`, `AdminAddUserCommand.cs`, `AdminRemoveUserCommand.cs`), first-time `/start` admin push alerts.
- `MiniApp/Data/Repositories/` — PostgreSQL repos (`UserEventRepository.cs`, `UserRepository.cs`, `RegistrationRepository.cs`, etc.).
- `MiniApp/wwwroot/` — Telegram MiniApp (`index.html`, `css/style.css`, `js/main.js`, `js/api.js`, `js/tests/`) + Admin analytics dashboard (`admin.html`).

### Python ML Microservice (`ml_service/`)
- `ml_service/main.py` — FastAPI server (`/predict`, `/health`, `/diagnostics`).
- **Active Production Pipeline**:
  - `ml_service/models/subminute_quant_predictor.py` + `subminute_quant_v7.npz/.json` + `candle_cnn_eye_v1.npz/.json` + `res_quant_net.py` (PyTorch trainer for NN/Hybrid components inside `subminute_quant_v7.npz`).
  - `ml_service/models/meta_calibrator.py` + `meta_calibrator_v1.json` + `meta_calibrator_v3_trees.npz` (Core-7 Champion promoted Dec 23 after winning 3-day live Shadow Exam 7/7).
  - **Parallel Shadow Challenger Slot**: `MetaCalibrator.get_challenger_instance()` ready in code (inactive when `meta_calibrator_challenger.json` is absent).
  - Training & evaluation scripts: `train_subminute_quant.py`, `train_meta_calibrator.py`, `train_candle_cnn_eye.py`, `export_dataset.py`, `evaluate_shadow_exam.py`.
- **Audit Skill**: `.agents/skills/valutabot-audit/SKILL.md` (6-subsystem forensic audit workflow).

---

## 2. Mandatory CI/CD Gates (from `Dockerfile`)
Run all relevant suites before pushing to `main` (Windows PowerShell 5.1 — use `;`, not `&&`):

```powershell
# 1. C# unit & integration tests
$env:DATABASE_URL=""; dotnet test Tests/ValutaBot.Tests/ValutaBot.Tests.csproj -v minimal

# 2. Frontend JS & integrity tests
Push-Location MiniApp\wwwroot\js\tests; node run-tests.js; node test_frontend_integrity.js; Pop-Location

# 3. Python ML tests
Push-Location ml_service; py -m pytest tests/ -q; Pop-Location
```

---

## 3. Engineering & Trading Rules
- **Verify Before Proposing (MANDATORY)**: Before proposing any new feature, ML indicator, guard, endpoint, background service, or UI element, ALWAYS check the codebase first (`git grep` / read the relevant file from Section 1) to confirm it (or an equivalent) is not already implemented.
- **Already Implemented (do not re-propose)**:
  - Live 24/7 PO WebSocket tick ingestion, `+1s..+5s` click-delay telemetry, and parallel Shadow Challenger scoring (`ml_telemetry`).
  - ML features: `er20/er60`, `autocorr1_24`, `vr`, volatility/entropy/session/USD-basket/candle-CNN features.
  - Telegram bot: RU/UA/EN i18n, tactile MiniApp timeframe ruler with haptics + SVG flags, `/admin` analytics dashboard with 1-click access toggle, instant admin push alerts on PO postbacks and first-time `/start`.
  - Separate `weekday` FX vs `weekend_sim` OTC tracking (`PaperTradingService`, `WeekendShadowExperimentService`).
- **Git & Environment (Windows PowerShell 5.1)**:
  - Python via `py`; push via `git -c http.sslBackend=openssl push origin main`.
  - **NEVER commit** local media/artifacts (`*.mp4`, `tiktok_scenes*/`, `*.parquet`) or DB secrets/credentials.
- **ML & Quant Discipline**:
  - Audit the entire system end-to-end (ticks/feed lag → features → ML → Python/C# guards → real `+2–5s` click delay → payout).
  - Check both losses (`>=65%`) and missed winning entries; never duplicate existing features (`er20/er60`, `autocorr1_24`, `vr`) or stack double-penalties.
  - Evaluate Challenger vs Champion strictly on **blind OOS Payout-weighted EV** (tradable `payout >= 80%`), calibration (ECE), coverage, and max drawdown — never raw WR on 1–2 days.
  - **FX vs OTC separation**: never mix live FX and synthetic Pocket Option OTC in one model. At 92% OTC payout, breakeven is `52.08%`; real profitable OTC requires honest OOS WR `>= 55–56%`.
- **Communication**: concise, honest, zero fluff (flag mathematically weak ideas directly).

---

## 4. Current Status & Next Milestone (Updated 2026-12-23)
- **Completed (Dec 23)**:
  - Evaluated 3-day live Shadow Exam (67.2h, 52,153 clean FX rows, 9,869 tradable Core-7): Challenger passed **7/7** checks (`+27.23% EV` at `>=65%`, `3/3` days won, `+1.83% EV` on `roll +2s`, `+40.24% EV` at `>=70%`) and was **promoted to Champion**.
  - Removed legacy `PatchTST` (`v3/v4`, `patch_tst_*.py`, `sequence_brain.py`, `train_brain.py`) and `DualStreamOnnxService` (`dual_stream_brain_v5.onnx/.json`, `Microsoft.ML.OnnxRuntime`, `onnx`/`onnxruntime`). Kept `res_quant_net.py` (active trainer for `subminute_quant_v7.npz`).
  - Verified 21-day multi-week Core-7 stability (`USDCHF` is `+19.11% EV` over 21d, kept), switched `MetaCalibrated` confidence to `Math.Floor` (removing `−4.68%` `roll +2s` borderline `[64.5%, 65%)` round-ups), and deployed strictly causal global `CUSUM` regime guard (`CusumRegimeGuard.cs`, `k=0.08, h=4.0, 5m`, OOS MaxDD `−31%`, `roll +2s` Kept `+3.00%` vs Cut `−5.62%`).
  - Audited 1.21M weekday `*_OTC` bars, 173k weekend `*_PO` bars, and 80k OTC `trade_outcomes`: OOS AUC = `0.500` across all horizons (`s5..m5`). Enforced honest `<= 52%` OTC cap across both Python (`subminute_quant_predictor.py`) and C# (`ConfluenceMatrixEngine.cs`) while keeping `PaperTradingService` & `WeekendShadowExperimentService` passive.
  - Added `--target roll_2s` (and `roll_1s/roll_3s/fix_2s`) support to `ml_service/train_meta_calibrator.py`; 3-day OOS dry-run already reached `57.8–62.1%` Top-10% WR on real `roll +2s`.
- **Planned Next**:
  1. After 4–5 more days of live `click_delay` collection (~80k–100k Core-7 rows), train `MetaCalibrator --target roll_2s` and launch it in the parallel **Shadow Challenger** slot (`meta_calibrator_challenger.json`) to optimize real human-clickable `+2s` EV.
