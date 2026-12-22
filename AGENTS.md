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
  - `DualStreamOnnxService.cs` — legacy in-process ONNX fallback (scheduled for removal in architectural cleanup).
- `MiniApp/Telegram/` — bot commands (`TelegramBotService*.cs`, `Commands/AdminPanelCommand.cs`, `AdminAddUserCommand.cs`, `AdminRemoveUserCommand.cs`), first-time `/start` admin push alerts.
- `MiniApp/Data/Repositories/` — PostgreSQL repos (`UserEventRepository.cs`, `UserRepository.cs`, `RegistrationRepository.cs`, etc.).
- `MiniApp/wwwroot/` — Telegram MiniApp (`index.html`, `css/style.css`, `js/main.js`, `js/api.js`, `js/tests/`) + Admin analytics dashboard (`admin.html`).

### Python ML Microservice (`ml_service/`)
- `ml_service/main.py` — FastAPI server (`/predict`, `/health`, `/diagnostics`).
- **Active Production Pipeline**:
  - `ml_service/models/subminute_quant_predictor.py` + `subminute_quant_v7.npz/.json` + `candle_cnn_eye_v1.npz/.json`.
  - `ml_service/models/meta_calibrator.py` + `meta_calibrator_v1.json` + `meta_calibrator_v3_trees.npz` (Champion).
  - **Parallel Shadow Challenger**: `meta_calibrator_challenger.json` + `meta_calibrator_challenger_trees.npz` (Core-7 clean FX excluding `GBPJPY/EURJPY/AUDJPY`, `<0.1ms` parallel scoring).
  - Training scripts: `train_subminute_quant.py`, `train_meta_calibrator.py`, `train_candle_cnn_eye.py`, `export_dataset.py`.
- **Legacy Models (scheduled for removal after Shadow exam)**: `patch_tst_brain_v3.pt`, `patch_tst_brain_v4.pt`, `patch_tst_brain.py`, `patch_tst_predictor.py`, `sequence_brain.py`, `train_brain.py`, `dual_stream_brain_v5.onnx/.json`, `res_quant_net.py`.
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

## 4. Current Status & Next Milestone (Updated 2026-12-22)
- **Active Experiment (started Sun 2026-12-20 21:00 UTC)**: 3-day live parallel **Shadow Challenger vs Champion** exam + live `+1s/+2s/+3s/+5s` click-delay decay logging in `trade_outcomes.ml_telemetry`.
- **Freeze Rule**: Do NOT modify live FX trading logic, `meta_calibrator_v1.json`, `meta_calibrator_challenger.json`, or `PendingTradeVerificationService.cs` until Thursday evening (Dec 24).
- **Planned Next (Thu–Fri Dec 24–25)**:
  1. Evaluate 3-day live Shadow Challenger vs Champion + click-delay curve; promote Challenger if it wins consistently on tradable EV.
  2. Architectural cleanup: remove legacy `PatchTST`, `DualStreamOnnxService`, `res_quant_net.py`, and run guard/Confluence ablation (drop rules that do not add EV).
  3. Test `CUSUM` regime-change detector on OOS.
  4. Design dedicated standalone OTC contour (keeping `PaperTradingService` & `WeekendShadowExperimentService`).
