using ValutaBot.Core;
using Prometheus;
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Linq;
using System.Threading.Tasks;
using System.Diagnostics;
using Microsoft.Extensions.Logging;
using ValutaBot.App.MiniApp.Services;
using ValutaBot.App.MiniApp.Models;
using ValutaBot.MiniApp.Features.MarketAnalysis.Engines;

namespace ValutaBot.MiniApp.Features.MarketAnalysis;

public class MarketAnalysisOrchestrator(
    MarketDataFetcher fetcher,
    IRiskGatekeeper riskGatekeeper,
    IMathEngine mathEngine,
    IMarketAnalyzer marketAnalyzer,
    IConfluenceMatrixEngine cmEngine,
    ITradeTimeoutEngine timeoutEngine,
    Microsoft.Extensions.Options.IOptions<TradingBotSettings> settings,
    ILogger<MarketAnalysisOrchestrator> logger
) : IMarketAnalysisOrchestrator
{
    private static readonly ConcurrentDictionary<string, string> _lastSeenModelVersions = new();
    private static readonly ConcurrentDictionary<string, DateTime> _lastSampleTimeByAssetTf = new();
    private static readonly ConcurrentDictionary<string, (long StartTs, double CooldownSecs)> _lastRealTradeSwByAsset = new();
    private static double S(double v, double fallback = 0.0) => double.IsFinite(v) ? v : fallback;
    private static readonly System.Threading.SemaphoreSlim _csvSemaphore = new(1, 1);
    private static readonly System.Text.Json.JsonSerializerOptions _jsonOptions = new()
    {
        NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.AllowNamedFloatingPointLiterals
    };
    
    private readonly MarketDataFetcher _fetcher = fetcher;
    private readonly IRiskGatekeeper _riskGatekeeper = riskGatekeeper;
    private readonly IMathEngine _mathEngine = mathEngine;
    private readonly IMarketAnalyzer _marketAnalyzer = marketAnalyzer;
    private readonly IConfluenceMatrixEngine _cmEngine = cmEngine;
    private readonly ITradeTimeoutEngine _timeoutEngine = timeoutEngine;
    private readonly TradingBotSettings _settings = settings.Value;
    private readonly ILogger<MarketAnalysisOrchestrator> _logger = logger;

    #region Pipeline DTO Records

    private sealed record PreparedCandleData(
        string CleanAsset,
        string? Symbol,
        bool IsForex,
        string TfLower,
        int Limit,
        int IntervalSecs,
        MiniAppController.OhlcCandle[] RawCandles,
        MiniAppController.OhlcCandle[] ClosedCandles,
        double[] MainPrices,
        double[] ClosedPrices,
        double[] ClosedVolumes,
        double CurrentLivePrice,
        string DataHash,
        string? HigherTf,
        MiniAppController.OhlcCandle[] ClosedHigherCandles,
        MiniAppController.OhlcCandle[] ClosedMicroCandles
    );

    private sealed record SensorsAndFeatures(
        TechnicalAnalysisEngine.GatekeeperResult Gatekeeper,
        bool IsRiskBlocked,
        ContinuousStateResult State,
        SmcEngine.SmcAnalysisResult SmcResult,
        TaScoringDetail TaDetail,
        (double score, double confidence, double rsiVal, double hmaVal, double volStrengthVal, double atrVal) TaResult,
        double MainAtr,
        double MainAdx,
        double PriceEntropy,
        int TrendMaturity,
        double PricePositionPct,
        bool BbSqueeze,
        int? MinutesToNews,
        DayLevelAnchors DayAnchors,
        DollarBasketMetrics DxyMetrics,
        double LiveSpreadBps,
        object MacroPayload,
        RealtimeTickCollector.SubsecondTickMetrics SubsecMetrics
    );

    private sealed record NeuralBrainOutcome(
        MLPythonService.MLPythonPrediction? Prediction,
        string Direction,
        double Confidence,
        double RawConfidence
    );

    private sealed record MatrixConsensusOutcome(
        ConsensusDecision Consensus,
        SubminuteNoiseGatekeeper.NoiseAuditResult NoiseAudit,
        ConfluenceMatrixResult MtfResult,
        double ConflictPenalty,
        TaSignal TaSignal,
        SmcSignal SmcSignal,
        MlSignal MlSignal,
        StateSignal StateSignal,
        string EffectiveMarketRegime,
        TradeTimeoutEngine.TimeoutResult Timeout
    );

    private sealed record ExecutionOutcome(
        double ExecutedLivePrice,
        bool IsGoldenSetup,
        bool IsSubminute,
        bool IsS5,
        bool IsDirectional,
        bool IsCbHalted,
        bool IsExhaustedOnS5,
        bool HtfAligned,
        bool IsCooldownActive
    );

    #endregion

    #region Helper Utilities

    private static string ExtractMlRegime(string? modelVersion)
    {
        if (string.IsNullOrWhiteSpace(modelVersion)) return "UNKNOWN";
        string last = modelVersion.Split('/').Last();
        foreach (var part in last.Split('-', '_'))
        {
            if (part is "TREND" or "FLAT" or "CHAOS" or "ALL") return part;
        }
        return "UNKNOWN";
    }

    private static double GetSafeLimit(double value)
    {
        if (double.IsNaN(value) || double.IsInfinity(value)) return 0;
        if (value > 1e6) return 1e6;
        if (value < -1e6) return -1e6;
        return value;
    }

    private static string ComputeHash(MiniAppController.OhlcCandle[] cands)
    {
        long sumBits = 0;
        foreach (var c in cands) sumBits ^= BitConverter.DoubleToInt64Bits(c.Close);
        return sumBits.ToString("X8").Substring(0, 8);
    }

    /// <summary>
    /// Computes a micro-delay (in ms) when an on-demand request arrives within the final
    /// milliseconds before a candle closes so Stage 1 reads the newly closed bar instead of the previous one.
    /// </summary>
    internal static double ComputePreCloseBoundaryDelayMs(
        DateTime referenceUtc,
        int intervalSecs,
        double maxLookaheadMs = 350.0,
        double bufferMs = 30.0)
    {
        if (intervalSecs <= 0) return 0.0;
        long bucketTicks = TimeSpan.FromSeconds(intervalSecs).Ticks;
        long ticksIntoBar = referenceUtc.Ticks % bucketTicks;
        if (ticksIntoBar <= 0) return 0.0;
        double remainingMs = TimeSpan.FromTicks(bucketTicks - ticksIntoBar).TotalMilliseconds;
        return (remainingMs > 0.0 && remainingMs <= maxLookaheadMs)
            ? remainingMs + bufferMs
            : 0.0;
    }

    #endregion

    #region Main Pipeline Entrypoint

    public async Task<AnalysisResponseDto> ExecuteAnalysisAsync(
        string asset,
        string timeframe,
        ValutaBot.App.MiniApp.Data.Repositories.UserSettings? userSettings = null,
        MiniAppController.OhlcCandle[]? preloadedCandles = null,
        System.Threading.CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var timer = ValutaMetrics.PipelineDuration.NewTimer();
        var sw = Stopwatch.StartNew();
        string traceId = Guid.NewGuid().ToString("N").Substring(0, 6).ToUpper();
        var traceLines = new List<string>();

        _logger.LogInformation("[TRACE {TraceId}] Analysis started for Asset: {Asset}, TF: {Timeframe}", traceId, asset, timeframe);

        if (preloadedCandles == null && PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
        {
            int intervalSecs = _fetcher.TimeframeSeconds(timeframe);
            double preCloseDelayMs = ComputePreCloseBoundaryDelayMs(PocketOptionWebSocketStream.GetBrokerTimeUtc(), intervalSecs);
            if (preCloseDelayMs > 0.0)
            {
                _logger.LogInformation("[TRACE {TraceId}] Boundary alignment: waiting {DelayMs:F0}ms for {Asset}/{Timeframe} candle close.", traceId, preCloseDelayMs, asset, timeframe);
                await Task.Delay(TimeSpan.FromMilliseconds(preCloseDelayMs), ct);
            }
        }

        // Stage 1: Fetch and Prepare Closed Candle Windows
        var prepared = await FetchAndPrepareCandlesAsync(asset, timeframe, preloadedCandles, traceId, traceLines);

        // Stage 2: Technical, SMC & Mathematical Sensors
        var sensors = await ComputeSensorsAndFeaturesAsync(prepared, timeframe, traceId, traceLines);

        // Stage 3: Dual-Stream Neural Brain / PatchTST Inference
        var mlOutcome = await QueryNeuralBrainAsync(prepared, sensors, traceId, traceLines);

        // Stage 4: Matrix & Multi-Timeframe Consensus Evaluation
        var consensusOutcome = await EvaluateConsensusAndMatrixAsync(prepared, timeframe, sensors, mlOutcome, traceId, traceLines);

        // Stage 5: Execution Guards, Cooldowns & Trade Recording (Real / Shadow / Hold)
        var execOutcome = await EvaluateExecutionAndRecordTradeAsync(prepared, timeframe, sensors, mlOutcome, consensusOutcome, traceLines);

        // Stage 6: Pipeline Trace Console Logging
        sw.Stop();
        LogPipelineTrace(traceId, prepared.CleanAsset, timeframe, traceLines, consensusOutcome.Consensus, sw.ElapsedMilliseconds);

        // Stage 7: Assemble Final Response DTO
        return await BuildResponseDtoAsync(prepared, timeframe, sensors, mlOutcome, consensusOutcome, execOutcome);
    }

    #endregion

    #region Pipeline Stage 1: Fetch and Prepare Candles

    private async Task<PreparedCandleData> FetchAndPrepareCandlesAsync(
        string asset,
        string timeframe,
        MiniAppController.OhlcCandle[]? preloadedCandles,
        string traceId,
        List<string> traceLines)
    {
        string cleanAsset = AssetSanitizer.Sanitize(asset);
        DayOfWeek day = DateTime.UtcNow.DayOfWeek;
        string? symbol = PriceFeed.UsePocketOption ? null : AssetSanitizer.MapSymbolByDayOfWeek(cleanAsset, day);
        bool isForex = AssetSanitizer.IsForexAsset(cleanAsset);
        
        string tfLower = TimeframeNormalizer.Normalize(timeframe);
        int limit = (tfLower.StartsWith("s") || tfLower.StartsWith("m1") || tfLower.StartsWith("m5")) ? 160 : 200;
        int fetchLimit = limit + 1; // +1 so stripping unclosed candle leaves a full 160 closed-candle window

        var fetchSw = Stopwatch.StartNew();
        var candles = (preloadedCandles != null && preloadedCandles.Length > 0)
            ? preloadedCandles
            : await _fetcher.FetchOhlcWithFallbackAsync(symbol, tfLower, cleanAsset, fetchLimit);
        fetchSw.Stop();

        if (candles == null || candles.Length == 0)
        {
            _logger.LogWarning("[TRACE {TraceId}] Failed to fetch data after {Ms}ms", traceId, fetchSw.ElapsedMilliseconds);
            throw new Exception("Не удалось получить свечные данные от API.");
        }
        
        // C-3 FIX: Replace LINQ .Select().ToArray() with for-loop — eliminates lambda closure alloc + iterator alloc per call
        double[] mainPrices = new double[candles.Length];
        for (int i = 0; i < candles.Length; i++) mainPrices[i] = candles[i].Close;
        double currentLivePrice = mainPrices[^1];
        string dataHash = ComputeHash(candles);
        traceLines.Add($"[1. Источник Данных] {candles.Length} свечей. Live Цена: {currentLivePrice} | Массив Hash: [{dataHash}] -> {fetchSw.ElapsedMilliseconds}ms");

        int intervalSecs = _fetcher.TimeframeSeconds(timeframe);
        DateTime referenceNowUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        // Допуск 250мс для компенсации джиттера таймштампа тиков и монотонного Stopwatch
        bool isLastClosed = intervalSecs > 0 && candles[^1].Timestamp.AddSeconds(intervalSecs) <= referenceNowUtc.AddMilliseconds(250);
        // C-3 FIX: Zero-alloc closed-candle slice using array copy instead of LINQ Take/TakeLast/Select chains
        int availableClosed = isLastClosed ? candles.Length : candles.Length - 1;
        if (availableClosed < 0) availableClosed = 0;
        int closedLen = Math.Min(availableClosed, limit);
        int closedStart = availableClosed - closedLen;
        var closedCandles = new MiniAppController.OhlcCandle[closedLen];
        if (closedLen > 0)
        {
            Array.Copy(candles, closedStart, closedCandles, 0, closedLen);
        }
        double[] closedPrices  = new double[closedLen];
        double[] closedVolumes = new double[closedLen];
        for (int i = 0; i < closedLen; i++) { closedPrices[i] = closedCandles[i].Close; closedVolumes[i] = closedCandles[i].Volume; }

        string? higherTf = _fetcher.HigherTf(timeframe);
        MiniAppController.OhlcCandle[]? higherCandles = null;
        if (higherTf != null)
        {
            try
            {
                higherCandles = await _fetcher.FetchOhlcWithFallbackAsync(symbol, higherTf, cleanAsset, 100);
            }
            catch (Exception ex)
            {
                _logger.LogWarning("[TRACE {TraceId}] Higher TF {Htf} unavailable on cold start: {Msg}", traceId, higherTf, ex.Message);
            }
        }
        MiniAppController.OhlcCandle[] closedHigherCandles = [];
        if (higherCandles != null && higherCandles.Length > 0 && higherTf != null)
        {
            int higherSecs = _fetcher.TimeframeSeconds(higherTf);
            bool isHigherClosed = higherSecs > 0 && higherCandles[^1].Timestamp.AddSeconds(higherSecs) <= referenceNowUtc.AddMilliseconds(250);
            int higherClosedLen = isHigherClosed ? higherCandles.Length : higherCandles.Length - 1;
            if (higherClosedLen > 0)
            {
                if (higherClosedLen == higherCandles.Length)
                {
                    closedHigherCandles = higherCandles;
                }
                else
                {
                    closedHigherCandles = new MiniAppController.OhlcCandle[higherClosedLen];
                    Array.Copy(higherCandles, 0, closedHigherCandles, 0, higherClosedLen);
                }
            }
        }

        MiniAppController.OhlcCandle[] closedMicroCandles = [];
        if (tfLower is "s10" or "s15" or "s30" or "m1" && closedCandles.Length > 0 && intervalSecs > 0)
        {
            DateTime microCutoff = referenceNowUtc.AddMilliseconds(250);
            DateTime lastClosedEndUtc = closedCandles[^1].Timestamp.AddSeconds(intervalSecs);
            double closedStaleSec = (referenceNowUtc - lastClosedEndUtc).TotalSeconds;
            bool tryRollingPhase = preloadedCandles == null
                                   && PriceFeed.UsePocketOption
                                   && intervalSecs % 5 == 0
                                   && closedStaleSec >= 5.0;
            int microFetchLimit = tryRollingPhase
                ? Math.Min(limit * (intervalSecs / 5) + 8, 1960)
                : 96;
            try
            {
                var rawMicro = await _fetcher.FetchOhlcWithFallbackAsync(symbol, "s5", cleanAsset, microFetchLimit);
                if (rawMicro != null && rawMicro.Length > 0)
                {
                    var filtered = rawMicro.Where(c => c.Timestamp.AddSeconds(5) <= microCutoff).ToArray();
                    // Reject non-5s fallback/stub arrays (e.g. 1m candles returned for "s5" in fallback/mocks)
                    bool isValidS5Grid = filtered.Length >= 2;
                    if (isValidS5Grid)
                    {
                        int checkCount = Math.Min(filtered.Length - 1, 10);
                        int startIdx = filtered.Length - 1 - checkCount;
                        double[] steps = new double[checkCount];
                        for (int i = 0; i < checkCount; i++)
                            steps[i] = (filtered[startIdx + i + 1].Timestamp - filtered[startIdx + i].Timestamp).TotalSeconds;
                        Array.Sort(steps);
                        double medianStep = steps[checkCount / 2];
                        if (medianStep > 8.0 || medianStep <= 0.0)
                            isValidS5Grid = false;
                    }
                    if (isValidS5Grid)
                    {
                        // Mid-candle manual analysis (e.g. clicking M1 at :37): anchor rolling phase-shifted bars
                        // to the freshest closed s5 bar (<=5s old) instead of scoring a 5-59s stale calendar candle.
                        if (tryRollingPhase)
                        {
                            DateTime latestS5CloseUtc = filtered[^1].Timestamp.AddSeconds(5);
                            if ((latestS5CloseUtc - lastClosedEndUtc).TotalSeconds >= 5.0)
                            {
                                var rolling = ValutaBot.MiniApp.Services.AutoTradingScannerService.BuildRollingCandlesFromS5(
                                    filtered, intervalSecs, latestS5CloseUtc, limit);
                                int minRolling = Math.Min(60, Math.Max(30, closedCandles.Length));
                                if (rolling.Length >= minRolling)
                                {
                                    closedCandles = rolling;
                                    closedPrices = new double[rolling.Length];
                                    closedVolumes = new double[rolling.Length];
                                    for (int i = 0; i < rolling.Length; i++)
                                    {
                                        closedPrices[i] = rolling[i].Close;
                                        closedVolumes[i] = rolling[i].Volume;
                                    }
                                    traceLines.Add($"[1b. Rolling Phase] Mid-candle (+{closedStaleSec:F0}s): anchored {rolling.Length} {tfLower} bars to closed s5 ({latestS5CloseUtc:HH:mm:ss} UTC)");
                                }
                            }
                        }

                        // Keep HTTP payload compact: only the newest 96 s5 micro bars are needed by ml_service
                        closedMicroCandles = filtered.Length > 96 ? filtered[^96..] : filtered;
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug("[TRACE {TraceId}] Micro s5 candles unavailable: {Msg}", traceId, ex.Message);
            }
        }

        return new PreparedCandleData(
            cleanAsset,
            symbol,
            isForex,
            tfLower,
            limit,
            intervalSecs,
            candles,
            closedCandles,
            mainPrices,
            closedPrices,
            closedVolumes,
            currentLivePrice,
            dataHash,
            higherTf,
            closedHigherCandles,
            closedMicroCandles
        );
    }

    #endregion

    #region Pipeline Stage 2: Technical & Math Sensors

    private async Task<SensorsAndFeatures> ComputeSensorsAndFeaturesAsync(
        PreparedCandleData prep,
        string timeframe,
        string traceId,
        List<string> traceLines)
    {
        // 1. Risk Gatekeeper
        var gatekeeperSw = Stopwatch.StartNew();
        var gatekeeper = _riskGatekeeper.ValidateMarketGatekeeper(prep.CleanAsset, timeframe, prep.MainPrices, prep.RawCandles);
        gatekeeperSw.Stop();
        
        bool isRiskBlocked = !gatekeeper.IsTradeable;
        if (isRiskBlocked)
        {
            ValutaMetrics.GatekeeperBlocksTotal.WithLabels(prep.CleanAsset, timeframe, string.IsNullOrEmpty(gatekeeper.Reason) ? "UNKNOWN" : gatekeeper.Reason).Inc();
            _logger.LogWarning("[TRACE {TraceId}] Risk Gatekeeper blocked trade: {Reason}", traceId, gatekeeper.Reason);
        }
        traceLines.Add($"[2. Gatekeeper]      Риск-контроль пройден ({(string.IsNullOrEmpty(gatekeeper.Reason) ? "Волатильность в норме" : gatekeeper.Reason)}) -> {gatekeeperSw.ElapsedMilliseconds}ms");

        // 2. Continuous State (evaluate on uniform closed s5 grid when available so Savitzky-Golay dt is strictly uniform)
        double[] statePrices = prep.ClosedPrices;
        string stateTimeframe = timeframe;
        if (prep.ClosedMicroCandles.Length >= 10)
        {
            statePrices = new double[prep.ClosedMicroCandles.Length];
            for (int i = 0; i < prep.ClosedMicroCandles.Length; i++)
            {
                statePrices[i] = prep.ClosedMicroCandles[i].Close;
            }
            stateTimeframe = "s5";
        }
        var state = ContinuousStateEngine.EvaluateContinuousState(statePrices, prep.CleanAsset, stateTimeframe, isAlreadyClosed: true);

        // 3. SMC & TA Scoring in Parallel
        var engSw = Stopwatch.StartNew();
        var smcTask = Task.Run(() => SmcEngine.AnalyzeSmcStructure(prep.CleanAsset, timeframe, prep.ClosedCandles, prep.ClosedCandles.Length > 0 ? prep.ClosedCandles[^1].Close : prep.CurrentLivePrice));
        
        var taSw = Stopwatch.StartNew();
        int adxAtrPeriod = prep.TfLower.StartsWith("s") ? 7 : 14;
        var (mainAdx, mainPdi, mainMdi) = prep.ClosedCandles.Length > 0 ? _mathEngine.ComputeTrueAdx(prep.CleanAsset, timeframe, prep.ClosedCandles, adxAtrPeriod) : (20.0, 0.0, 0.0);
        double mainAtr = prep.ClosedCandles.Length > 0 ? _mathEngine.ComputeAtr(prep.CleanAsset, timeframe, prep.ClosedCandles, adxAtrPeriod) : 0;
        var taDetail = _marketAnalyzer.ScoreTimeframeDetailed(prep.CleanAsset, timeframe, prep.ClosedPrices, prep.ClosedVolumes, candles: prep.ClosedCandles, adxOverride: mainAdx, atrOverride: mainAtr, isForex: prep.IsForex, pdiOverride: mainPdi, mdiOverride: mainMdi);
        var taResult = (score: taDetail.Score, confidence: taDetail.Confidence, rsiVal: taDetail.RsiVal, hmaVal: taDetail.HmaVal, volStrengthVal: taDetail.VolStrengthVal, atrVal: taDetail.AtrVal);
        taSw.Stop();
        traceLines.Add($"[3. Расчеты TA]      Индикаторы, ADX ({mainAdx:F1}) и ATR вычислены -> {taSw.ElapsedMilliseconds}ms");

        var smcResult = await smcTask;
        engSw.Stop();
        traceLines.Add($"[4. Структура]       Анализ структуры завершен -> {engSw.ElapsedMilliseconds}ms");

        // 4. Macro & Mathematical Sensors
        double priceEntropy = 0.0;
        int trendMaturity = 0;
        double pricePositionPct = 0.5;
        bool bbSqueeze = false;

        if (prep.ClosedCandles.Length >= 20)
        {
            // C-3 FIX: Replace LINQ Skip+ToList+Max+Min with indexed for-loop (zero alloc)
            int _l20Start = prep.ClosedCandles.Length - 20;
            double maxHigh = double.MinValue, minLow = double.MaxValue;
            for (int _i = _l20Start; _i < prep.ClosedCandles.Length; _i++)
            {
                if (prep.ClosedCandles[_i].High > maxHigh) maxHigh = prep.ClosedCandles[_i].High;
                if (prep.ClosedCandles[_i].Low  < minLow)  minLow  = prep.ClosedCandles[_i].Low;
            }
            if (maxHigh > minLow) {
                pricePositionPct = Math.Clamp((prep.CurrentLivePrice - minLow) / (maxHigh - minLow), 0.0, 1.0);
            }

            // C-3 FIX: Replace LINQ .Average() calls with for-loops (eliminates 2 lambda allocs per call)
            double sma20 = 0.0;
            for (int _i = _l20Start; _i < prep.ClosedCandles.Length; _i++) sma20 += prep.ClosedCandles[_i].Close;
            sma20 /= 20.0;
            double _var20 = 0.0;
            for (int _i = _l20Start; _i < prep.ClosedCandles.Length; _i++) { double _d = prep.ClosedCandles[_i].Close - sma20; _var20 += _d * _d; }
            double stdev20 = Math.Sqrt(_var20 / 20.0);
            // Scale-invariant Bollinger-inside-ATR squeeze (works identically across s5..m15 & any asset)
            bbSqueeze = mainAtr > 1e-9
                ? (stdev20 / mainAtr) < 0.55
                : (sma20 > 1e-6 && (stdev20 * 4.0) / sma20 < 0.0005);

            int streak = 0;
            bool? upTrend = null;
            for (int i = prep.ClosedCandles.Length - 1; i >= 1; i--) {
                bool isUp = prep.ClosedCandles[i].Close > prep.ClosedCandles[i-1].Close;
                bool isDown = prep.ClosedCandles[i].Close < prep.ClosedCandles[i-1].Close;
                if (upTrend == null) {
                    if (isUp) upTrend = true;
                    else if (isDown) upTrend = false;
                    else break;
                }
                if (upTrend == true && isUp) streak++;
                else if (upTrend == false && isDown) streak++;
                else break;
            }
            trendMaturity = streak;
            priceEntropy = mainAtr > 1e-6 ? Math.Clamp(stdev20 / mainAtr, 0.0, 5.0) : 0.0;
        }

        int? minutesToNews = ValutaBot.MiniApp.Services.EconomicCalendarService.GetMinutesToNearestHighImpactNews(prep.CleanAsset, DateTime.UtcNow);
        var dayAnchors = await MacroContextEngine.GetDayLevelAnchorsAsync(prep.CleanAsset, prep.CurrentLivePrice);
        DateTime? dxyAsOfUtc = null;
        if (prep.ClosedCandles.Length > 0 && prep.IntervalSecs > 0 && prep.IntervalSecs <= 60)
        {
            DateTime closedCloseUtc = prep.ClosedCandles[^1].Timestamp.AddSeconds(prep.IntervalSecs);
            DateTime liveRefUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
                ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
                : DateTime.UtcNow;
            if (closedCloseUtc <= liveRefUtc.AddSeconds(1) && (liveRefUtc - closedCloseUtc).TotalSeconds <= 180.0)
            {
                dxyAsOfUtc = closedCloseUtc;
            }
        }
        var dxyMetrics = MacroContextEngine.ComputeDollarBasketMetrics(dxyAsOfUtc, prep.CleanAsset);
        if (dxyAsOfUtc.HasValue && dxyMetrics.DxyMomentum1mBps == 0.0 && dxyMetrics.DxyMomentum5sBps == 0.0 && dxyMetrics.BasketSyncScore == 0.5)
        {
            dxyMetrics = MacroContextEngine.ComputeDollarBasketMetrics(null, prep.CleanAsset);
        }
        double liveSpreadBps = 0.0;

        double lastClosedClose = prep.ClosedCandles.Length > 0 && prep.ClosedCandles[^1].Close > 0
            ? prep.ClosedCandles[^1].Close
            : prep.CurrentLivePrice;
        double liveDisplacementBps = lastClosedClose > 0
            ? (prep.CurrentLivePrice - lastClosedClose) / lastClosedClose * 10000.0
            : 0.0;
        DateTime subsecRefUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        var subsecMetrics = RealtimeTickCollector.ComputeSubsecondTickMetrics(prep.CleanAsset, subsecRefUtc);
        var pairMem = ValutaBot.MiniApp.Services.PairRegimeMemory.GetSnapshot(prep.CleanAsset, timeframe, subsecRefUtc);

        var macroPayload = new {
            DayHigh = S(dayAnchors.DayHigh),
            DayLow = S(dayAnchors.DayLow),
            DayRangePositionPct = S(dayAnchors.DayRangePositionPct, 0.5),
            DistToDayHighBps = S(dayAnchors.DistToDayHighBps),
            DistToDayLowBps = S(dayAnchors.DistToDayLowBps),
            DistToAsianHighBps = S(dayAnchors.DistToAsianHighBps),
            DistToAsianLowBps = S(dayAnchors.DistToAsianLowBps),
            DxyMomentum1mBps = S(dxyMetrics.DxyMomentum1mBps),
            DxyMomentum5mBps = S(dxyMetrics.DxyMomentum5mBps),
            BasketSyncScore = S(dxyMetrics.BasketSyncScore),
            DxyMomentum5sBps = S(dxyMetrics.DxyMomentum5sBps),
            TriangularDevBps = S(dxyMetrics.TriangularDevBps),
            DxyMomentum15sBps = S(dxyMetrics.DxyMomentum15sBps),
            DxyMomentum30sBps = S(dxyMetrics.DxyMomentum30sBps),
            BasketSync5sScore = S(dxyMetrics.BasketSync5sScore),
            PeerDxyMomentum1mBps = S(dxyMetrics.PeerDxyMomentum1mBps),
            PeerDxyMomentum5mBps = S(dxyMetrics.PeerDxyMomentum5mBps),
            BasketDispersion1mBps = S(dxyMetrics.BasketDispersion1mBps),
            SpreadBps = S(liveSpreadBps),
            PriceEntropy = S(priceEntropy),
            TrendMaturity = S(trendMaturity),
            PricePositionPct = S(pricePositionPct, 0.5),
            BbSqueeze = bbSqueeze,
            MinutesToNews = minutesToNews ?? -1,
            Adx = S(mainAdx, 20.0),
            Rsi = S(taDetail.RsiVal, 50.0),
            HourUtc = subsecRefUtc.Hour,
            MinuteUtc = subsecRefUtc.Minute,
            SecondUtc = subsecRefUtc.Second,
            DayOfWeek = (int)subsecRefUtc.DayOfWeek == 0 ? 7 : (int)subsecRefUtc.DayOfWeek,
            TickCountLastCandle = prep.ClosedCandles.Length > 0 ? S(prep.ClosedCandles[^1].Volume) : 0,
            CrowdSentiment = S(PocketOptionWebSocketStream.GetCrowdSentiment(prep.CleanAsset), 50.0),
            Payout = S(PocketOptionWebSocketStream.GetAssetPayout(prep.CleanAsset), 82.0),
            RecentPairWr = pairMem.RecentWinRate,
            RecentPairLosses = pairMem.ConsecutiveLosses,
            RecentPairSamples = pairMem.SampleCount,
            IsOtc = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.IsCurrentlyOtc(prep.CleanAsset),
            LivePrice = S(prep.CurrentLivePrice),
            LiveDisplacementBps = S(liveDisplacementBps),
            SubsecTicks1_5s = subsecMetrics.Ticks1_5s,
            SubsecTicks5s = subsecMetrics.Ticks5s,
            SubsecTicks15s = subsecMetrics.Ticks15s,
            SubsecAccel1_5s = S(subsecMetrics.AccelRatio1_5s),
            SubsecRet1_5sBps = S(subsecMetrics.Ret1_5sBps),
            SubsecRet5sBps = S(subsecMetrics.Ret5sBps),
            SubsecDirPurity5s = S(subsecMetrics.DirPurity5s),
            SubsecLastTickAgeMs = S(subsecMetrics.LastTickAgeMs, -1.0),
            SavGolVelocityBps = S(state.VelocityBpsPerSec),
            SavGolAccelBps = S(state.AccelerationBpsPerSec2),
            KalmanState = S(state.KalmanFilteredState),
            ContinuousMomentumScore = S(state.MomentumContribution),
            VelocityRegime = state.VelocityRegime ?? "STABLE",
            Ta = new {
                Score = S(taDetail.Score),
                MicroVel = S(taDetail.MicroVel),
                HmaSlope = S(taDetail.HmaSlope),
                VolStrengthVal = S(taDetail.VolStrengthVal),
                VolRatio = S(taDetail.VolRatio)
            }
        };

        return new SensorsAndFeatures(
            gatekeeper,
            isRiskBlocked,
            state,
            smcResult,
            taDetail,
            taResult,
            mainAtr,
            mainAdx,
            priceEntropy,
            trendMaturity,
            pricePositionPct,
            bbSqueeze,
            minutesToNews,
            dayAnchors,
            dxyMetrics,
            liveSpreadBps,
            macroPayload,
            subsecMetrics
        );
    }

    #endregion

    #region Pipeline Stage 3: Neural Brain ML Inference

    private static double ComputePandasEma(ReadOnlySpan<double> values, int span)
    {
        if (values.IsEmpty) return 0.0;
        double alpha = 2.0 / (span + 1.0);
        double num = 0.0;
        double den = 0.0;
        double w = 1.0;
        for (int i = values.Length - 1; i >= 0; i--)
        {
            num += w * values[i];
            den += w;
            w *= (1.0 - alpha);
        }
        return den > 0 ? num / den : values[^1];
    }

    private static (float[] macro, float[] micro, float[] bridge)? BuildOnnxTensors(
        MiniAppController.OhlcCandle[] microCandles,
        MiniAppController.OhlcCandle[] macroCandles,
        double currentPrice,
        double? liveCrowdSentiment = null)
    {
        if (microCandles == null || microCandles.Length < 30 ||
            macroCandles == null || macroCandles.Length < 30 || currentPrice <= 0)
        {
            return null;
        }

        int macroEndIdx = macroCandles.Length;
        if (macroCandles.Length > 30)
        {
            DateTime microClose = microCandles[^1].Timestamp.AddSeconds(5);
            // Point-in-Time dual-stream synchronization: M1 open time must be <= microClose - 60s (entry_epoch - 55s)
            for (int i = macroCandles.Length - 1; i >= 29; i--)
            {
                if (macroCandles[i].Timestamp <= microClose.AddSeconds(-60))
                {
                    macroEndIdx = i + 1;
                    break;
                }
            }
        }
        if (macroEndIdx < 30)
            return null;

        ReadOnlySpan<MiniAppController.OhlcCandle> macroSlice = macroCandles.AsSpan(macroEndIdx - 30, 30);
        ReadOnlySpan<MiniAppController.OhlcCandle> microSlice = microCandles.AsSpan(microCandles.Length - 30, 30);

        static bool HasInvalidCandle(ReadOnlySpan<MiniAppController.OhlcCandle> slice)
        {
            for (int i = 0; i < slice.Length; i++)
            {
                var c = slice[i];
                if (!double.IsFinite(c.Open) || !double.IsFinite(c.High) || !double.IsFinite(c.Low) ||
                    !double.IsFinite(c.Close) || !double.IsFinite(c.Volume) ||
                    c.Close <= 0 || c.Open <= 0 || c.Low <= 0 || c.High < c.Low || c.Volume < 0)
                    return true;
            }
            return false;
        }

        if (HasInvalidCandle(macroSlice) || HasInvalidCandle(microSlice))
            return null;

        static float[] NormalizeSlice(ReadOnlySpan<MiniAppController.OhlcCandle> slice)
        {
            float[] result = new float[150];
            double refP = slice[^1].Close > 0 ? slice[^1].Close : 1.0;
            double sumVol = 0.0;
            for (int i = 0; i < 30; i++) sumVol += slice[i].Volume;
            double meanVol = (sumVol / 30.0) + 1e-4;

            for (int i = 0; i < 30; i++)
            {
                var c = slice[i];
                int offset = i * 5;
                // Adversarial needle spike protection (Winsorized to institutional bounds)
                result[offset + 0] = Math.Clamp((float)((c.Close - refP) / refP * 1000.0), -50.0f, 50.0f);
                result[offset + 1] = Math.Clamp((float)((c.High - c.Low) / refP * 1000.0), 0.0f, 50.0f);
                result[offset + 2] = Math.Clamp((float)((c.High - Math.Max(c.Open, c.Close)) / refP * 1000.0), 0.0f, 50.0f);
                result[offset + 3] = Math.Clamp((float)((Math.Min(c.Open, c.Close) - c.Low) / refP * 1000.0), 0.0f, 50.0f);
                result[offset + 4] = Math.Clamp((float)(c.Volume / meanVol), 0.0f, 10.0f);
            }
            return result;
        }

        var macroData = NormalizeSlice(macroSlice);
        var microData = NormalizeSlice(microSlice);

        double curP = microSlice[^1].Close > 0 ? microSlice[^1].Close : 1.0;

        Span<double> macroCloses = stackalloc double[30];
        double sumM1Tr = 0.0;
        for (int i = 0; i < 30; i++)
        {
            macroCloses[i] = macroSlice[i].Close;
            sumM1Tr += Math.Max(macroSlice[i].High - macroSlice[i].Low, 1e-7);
        }
        double m1Ema = ComputePandasEma(macroCloses, 9);
        float distM1 = (float)((curP - m1Ema) / curP * 1000.0);

        Span<double> microCloses = stackalloc double[30];
        double sumS5Tr = 0.0;
        double sumMicroCloses = 0.0;
        for (int i = 0; i < 30; i++)
        {
            double c = microSlice[i].Close;
            microCloses[i] = c;
            sumMicroCloses += c;
            sumS5Tr += Math.Max(microSlice[i].High - microSlice[i].Low, 1e-7);
        }

        double s5Tr = sumS5Tr / 30.0;
        double m1Tr = sumM1Tr / 30.0;
        float atrRatio = (float)(s5Tr / (m1Tr + 1e-7));

        double microMean = sumMicroCloses / 30.0;
        double sumAbsDev = 0.0;
        for (int i = 0; i < 30; i++) sumAbsDev += Math.Abs(microCloses[i] - microMean);
        double maxDev = Math.Max(4.0 * (sumAbsDev / 30.0), 1e-5);
        double sumSq = 0.0;
        for (int i = 0; i < 30; i++)
        {
            double d = Math.Clamp(microCloses[i] - microMean, -maxDev, maxDev);
            sumSq += d * d;
        }
        double microStd = Math.Sqrt(sumSq / 30.0) + 1e-7;
        double s5Ema = ComputePandasEma(microCloses, 7);
        float zScore = (float)((curP - s5Ema) / microStd);

        var last = microSlice[^1];
        double rng = Math.Max(last.High - last.Low, 1e-7);
        double upperWick = last.High - Math.Max(last.Open, last.Close);
        double lowerWick = Math.Min(last.Open, last.Close) - last.Low;
        float wickBal = (float)((lowerWick - upperWick) / rng);

        // Guard against NaN/Inf before Math.Clamp (since Math.Clamp(NaN, min, max) returns NaN)
        if (!float.IsFinite(distM1) || !float.IsFinite(atrRatio) || !float.IsFinite(zScore) || !float.IsFinite(wickBal))
        {
            return null;
        }

        // Sanitize & clamp features identically to export_objective_dataset.py
        distM1 = Math.Clamp(distM1, -50.0f, 50.0f);
        atrRatio = Math.Clamp(atrRatio, 0.01f, 20.0f);
        zScore = Math.Clamp(zScore, -5.0f, 5.0f);
        wickBal = Math.Clamp(wickBal, -1.0f, 1.0f);

        double rawCrowd = liveCrowdSentiment ?? (double.IsFinite(last.CrowdSentiment) ? last.CrowdSentiment : 50.0);
        float normCrowd = Math.Clamp((float)((rawCrowd - 50.0) / 50.0), -1.0f, 1.0f);
        if (!float.IsFinite(normCrowd)) normCrowd = 0.0f;

        float[] bridgeData = new[] { distM1, atrRatio, zScore, wickBal, normCrowd };

        return (macroData, microData, bridgeData);
    }

    private async Task<NeuralBrainOutcome> QueryNeuralBrainAsync(
        PreparedCandleData prep,
        SensorsAndFeatures sensors,
        string traceId,
        List<string> traceLines)
    {
        var mlSw = Stopwatch.StartNew();
        MLPythonService.MLPythonPrediction? mlPrediction = null;

        if (_settings.EnableMachineLearning)
        {
            // Fast Path: In-process ONNX Runtime only when metadata confirms validated positive accuracy (>= 55%)
            if (DualStreamOnnxService.Instance.IsModelLoaded
                && (DualStreamOnnxService.Instance.Metadata?.Accuracy ?? 0.0) >= 0.55
                && prep.TfLower.Equals("s5", StringComparison.OrdinalIgnoreCase))
            {
                double liveCrowd = PocketOptionWebSocketStream.GetCrowdSentiment(prep.CleanAsset);
                var tensors = BuildOnnxTensors(prep.ClosedCandles, prep.ClosedHigherCandles, prep.CurrentLivePrice, liveCrowd);
                if (tensors.HasValue)
                {
                    var onnxPred = DualStreamOnnxService.Instance.Predict(tensors.Value.macro, tensors.Value.micro, tensors.Value.bridge);
                    if (onnxPred.Direction is "BUY" or "PUT")
                    {
                        // Real metadata from the training sidecar; never fabricate accuracy/AUC/NTrain.
                        var onnxMeta = DualStreamOnnxService.Instance.Metadata;
                        mlPrediction = new MLPythonService.MLPythonPrediction(
                            Direction: onnxPred.Direction,
                            Confidence: onnxPred.Probability,
                            ModelVersion: "dual_stream_onnx_v5",
                            Accuracy: onnxMeta?.Accuracy,
                            Auc: null,
                            NTrain: onnxMeta?.NTrain,
                            VarianceEstimate: null,
                            RawConfidence: onnxPred.RawProbability,
                            HorizonCandles: 1
                        );
                    }
                }
            }

            // Fallback / Quant Path: Python HTTP microservice (serves SubminuteQuantPredictor for s5..m1)
            if (mlPrediction == null)
            {
                mlPrediction = await MLPythonService.PredictAsync(
                    prep.CleanAsset,
                    prep.TfLower,
                    prep.ClosedCandles,
                    prep.IsForex,
                    prep.ClosedHigherCandles,
                    sensors.SmcResult,
                    sensors.MacroPayload,
                    microCandles: prep.ClosedMicroCandles);
            }
        }
        
        string mlDir = "NEUTRAL";
        double mlConf = 0.5;
        if (mlPrediction != null) {
            mlDir = string.IsNullOrWhiteSpace(mlPrediction.Direction) ? "NEUTRAL" : mlPrediction.Direction;
            mlConf = double.IsFinite(mlPrediction.Confidence) ? Math.Clamp(mlPrediction.Confidence, 0.0, 1.0) : 0.5;
        }
        mlSw.Stop();
        ValutaMetrics.MlDuration.Observe(mlSw.Elapsed.TotalSeconds);
        double mlRawProb = (mlPrediction?.RawConfidence.HasValue == true && double.IsFinite(mlPrediction.RawConfidence.Value))
            ? Math.Clamp(mlPrediction.RawConfidence.Value, 0.0, 1.0)
            : 0.5;

        _logger.LogInformation("[TRACE {TraceId}] Neural Brain: Verdict={Dir} Conf={Conf:F4} (RawConf={RawConf:F4}) | Model={Version}",
            traceId, mlDir, mlConf, mlRawProb, mlPrediction?.ModelVersion ?? "null");

        if (mlPrediction != null) {
            string hasOb = sensors.SmcResult.OrderBlockType != null ? "Yes" : "No";
            string mlTrace = mlPrediction.TopFeatures != null && mlPrediction.TopFeatures.Count >= 3 
                ? $"Scenario (BOS={sensors.SmcResult.BosDirection ?? "None"}, OB={hasOb}). Verdict: {mlDir} ({mlConf*100:F1}%) | Explainer: {mlPrediction.TopFeatures[0]}, {mlPrediction.TopFeatures[1]}, {mlPrediction.TopFeatures[2]}" 
                : $"Scenario (BOS={sensors.SmcResult.BosDirection ?? "None"}, OB={hasOb}). Verdict: {mlDir} ({mlConf*100:F1}%)";
            traceLines.Add($"[5. PREDICT ML] {mlTrace} -> {mlSw.ElapsedMilliseconds}ms");
        } else {
            traceLines.Add($"[5. PREDICT ML] Neural Brain offline (conf: {mlConf:F2}) -> {mlSw.ElapsedMilliseconds}ms");
        }

        return new NeuralBrainOutcome(mlPrediction, mlDir, mlConf, mlRawProb);
    }

    #endregion

    #region Pipeline Stage 4: Matrix & Multi-Timeframe Consensus

    private async Task<MatrixConsensusOutcome> EvaluateConsensusAndMatrixAsync(
        PreparedCandleData prep,
        string timeframe,
        SensorsAndFeatures sensors,
        NeuralBrainOutcome ml,
        string traceId,
        List<string> traceLines)
    {
        var matrixSw = Stopwatch.StartNew();
        double conflictPenalty = 1.0;
        // C-6 FIX: Hoist HTF price/volume arrays to method scope so they are accessible outside
        // the if-block and can be reused in Evaluate4DMatrixAsync without 4 extra .Select().ToArray() allocs.
        double[] higherPrices  = Array.Empty<double>();
        double[] higherVolumes = Array.Empty<double>();
        if (prep.ClosedHigherCandles.Length > 0 && prep.HigherTf != null)
        {
            higherPrices  = new double[prep.ClosedHigherCandles.Length];
            higherVolumes = new double[prep.ClosedHigherCandles.Length];
            for (int i = 0; i < prep.ClosedHigherCandles.Length; i++)
            {
                higherPrices[i]  = prep.ClosedHigherCandles[i].Close;
                higherVolumes[i] = prep.ClosedHigherCandles[i].Volume;
            }
            var hAdx = _mathEngine.ComputeTrueAdx(prep.CleanAsset, prep.HigherTf, prep.ClosedHigherCandles);
            var hAtr = _mathEngine.ComputeAtr(prep.CleanAsset, prep.HigherTf, prep.ClosedHigherCandles);
            var hResult = _marketAnalyzer.ScoreTimeframe(prep.CleanAsset, prep.HigherTf, higherPrices, higherVolumes, candles: prep.ClosedHigherCandles, adxOverride: hAdx.adx, atrOverride: hAtr, isForex: prep.IsForex);
            // A-5 FIX: Raise conflictPenalty threshold from -0.01 to -0.05.
            // At -0.01 almost any pair of weak opposite-sign scores triggers the 30% penalty,
            // making it a near-permanent throttle instead of a genuine conflict guard.
            bool isQuantSubminuteModel = ml.Prediction?.ModelVersion?.StartsWith("neural_quant", StringComparison.OrdinalIgnoreCase) == true;
            if (!isQuantSubminuteModel)
            {
                conflictPenalty *= (sensors.TaResult.score * hResult.score < -0.05) ? 0.7 : 1.0;
            }
        }
        var mtfResult = await _cmEngine.Evaluate4DMatrixAsync(
            prep.CleanAsset, timeframe, prep.IsForex, prep.Symbol,
            prep.ClosedCandles, prep.ClosedPrices, prep.ClosedVolumes,
            prep.ClosedHigherCandles, higherPrices, higherVolumes);
        
        var taSignal = new TaSignal(sensors.TaResult.score, sensors.TaResult.confidence, sensors.TaResult.rsiVal, sensors.TaResult.hmaVal, sensors.TaResult.volStrengthVal, sensors.MainAtr, sensors.MainAdx);
        var smcSignal = new SmcSignal(sensors.SmcResult.BosDirection ?? "", sensors.SmcResult.SweepDirection ?? "", sensors.SmcResult.OrderBlockType ?? "", sensors.SmcResult.FvgType ?? "", "");
        var mlSignal = new MlSignal(
            ml.Direction,
            ml.Confidence,
            ml.Prediction?.Accuracy,
            ml.Prediction?.ModelVersion ?? "offline",
            ml.Prediction?.HorizonCandles,
            ml.Prediction?.RawConfidence,
            ml.Prediction?.MetaCalibrated ?? false);
        var stateSignal = new StateSignal(sensors.State.VelocityRegime, sensors.State.VelocityBpsPerSec, sensors.State.MomentumContribution);


        var noiseAudit = SubminuteNoiseGatekeeper.AuditCandleStream(prep.ClosedCandles, timeframe);
        traceLines.Add($"[6.8 Noise Gate]     {noiseAudit.RegimeDescription} (TR: {noiseAudit.LocalAtrBps:F2} bps, Порог: {noiseAudit.NoiseFloorBps:F1} bps, Z: {noiseAudit.ZScore:F2})");
        double liveCrowd = PocketOptionWebSocketStream.GetCrowdSentiment(prep.CleanAsset);
        DateTime decisionUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        var microContext = new MatrixMicroContext(
            sensors.SubsecMetrics,
            sensors.PriceEntropy,
            decisionUtc,
            sensors.DxyMetrics.DxyMomentum1mBps,
            sensors.DxyMetrics.BasketSync5sScore);
        var consensus = await _cmEngine.EvaluateMatrixAsync(
            prep.CleanAsset, timeframe, prep.TfLower.StartsWith("s"), conflictPenalty, 
            taSignal, smcSignal, mlSignal, stateSignal, mtfResult, 
            TradeOutcomeTracker.GetConsecutiveLosses(prep.CleanAsset, timeframe), 
            _marketAnalyzer.CalculateVolatilityRatio(prep.MainPrices), 
            noiseAudit,
            liveCrowd,
            microContext);
        
        matrixSw.Stop();
        traceLines.Add($"[6. Риск-контроль]    Нейросеть и фильтры сведены (Фаза: {sensors.State.VelocityRegime ?? "UNKNOWN"}) -> {matrixSw.ElapsedMilliseconds}ms");


        var dbSw = Stopwatch.StartNew();
        var timeout = _timeoutEngine.CalculateTimeout(prep.CleanAsset, timeframe, sensors.MainAtr, 1.0, sensors.SmcResult, prep.CurrentLivePrice, sensors.State, prep.IsForex);

        string finalHash = ComputeHash(prep.RawCandles);
        if (finalHash == prep.DataHash) {
            traceLines.Add($"[7. Data Integrity]  Проверка: Hash [{finalHash}] совпадает. Искажений нет. -> {dbSw.ElapsedMilliseconds}ms");
        } else {
            traceLines.Add($"[7. Data Integrity]  [ВНИМАНИЕ! ДАННЫЕ ИСКАЖЕНЫ] Ожидался {prep.DataHash}, получен {finalHash} -> {dbSw.ElapsedMilliseconds}ms");
        }

        if (sensors.IsRiskBlocked)
        {
             consensus = consensus with { 
                 Probability = 0, 
                 FinalDirection = "NEUTRAL",
                 CombinedReasoningText = consensus.CombinedReasoningText + $"\n⚠️ Предупреждение риск-контроля: {sensors.Gatekeeper.Reason}" 
             };
        }
        else if (consensus.FinalDirection == "NEUTRAL" || string.IsNullOrEmpty(consensus.FinalDirection))
        {
            // БИЗНЕС-ИНВАРИАНТ: Бот ВСЕГДА даёт торговый сигнал (BUY или PUT).
            // При NEUTRAL / HOLD опираемся на взвешенный консенсус TA + SMC + MTF + импульс серии свечей,
            // а не на случайный цвет одной последней свечи.
            bool isSubFallback = prep.TfLower.StartsWith("s");
            double taWeight = isSubFallback ? 0.70 : 0.50;
            double smcWeight = isSubFallback ? 0.15 : 0.25;
            double fallbackScore = Math.Clamp(sensors.TaResult.score, -1.0, 1.0) * taWeight;

            string bosDir = (sensors.SmcResult.BosDirection ?? "").ToUpperInvariant();
            if (sensors.SmcResult.HasBos)
            {
                if (bosDir.Contains("BULL") || bosDir == "BUY") fallbackScore += smcWeight;
                else if (bosDir.Contains("BEAR") || bosDir == "PUT") fallbackScore -= smcWeight;
            }

            string mtfDir = (mtfResult.DominantDirection ?? "").ToUpperInvariant();
            if (mtfDir == "BUY") fallbackScore += 0.15;
            else if (mtfDir == "PUT") fallbackScore -= 0.15;

            if (!isSubFallback)
            {
                if (prep.ClosedCandles.Length >= 5 && prep.ClosedCandles[^5].Open > 0)
                {
                    double impulse5Bps = (prep.ClosedCandles[^1].Close - prep.ClosedCandles[^5].Open) / prep.ClosedCandles[^5].Open * 10000.0;
                    fallbackScore += Math.Clamp(impulse5Bps / 15.0, -1.0, 1.0) * 0.15;
                }
                else if (Math.Abs(sensors.State.VelocityBpsPerSec) > 1e-6)
                {
                    fallbackScore += Math.Clamp(sensors.State.VelocityBpsPerSec / 3.0, -1.0, 1.0) * 0.15;
                }
            }

            string fallbackDir = "BUY";
            if (Math.Abs(fallbackScore) >= 0.05)
            {
                fallbackDir = fallbackScore > 0 ? "BUY" : "PUT";
            }
            else if (prep.ClosedCandles.Length > 0)
            {
                fallbackDir = prep.ClosedCandles[^1].Close >= prep.ClosedCandles[^1].Open ? "BUY" : "PUT";
            }
            else if (prep.ClosedPrices.Length >= 2)
            {
                fallbackDir = prep.ClosedPrices[^1] >= prep.ClosedPrices[^2] ? "BUY" : "PUT";
            }
            else if (prep.MainPrices.Length >= 2)
            {
                fallbackDir = prep.MainPrices[^1] >= prep.MainPrices[^2] ? "BUY" : "PUT";
            }

            int fallbackProb = consensus.Probability > 50
                ? consensus.Probability
                : (Math.Abs(fallbackScore) >= 0.25 && sensors.MainAdx >= 20.0
                    ? Math.Clamp(50 + (int)Math.Round(Math.Abs(fallbackScore) * 14.0), 52, 62)
                    : Math.Clamp(51 + (int)Math.Round(Math.Abs(fallbackScore) * 8.0), 51, 54));

            string reasonSource = Math.Abs(fallbackScore) >= 0.05
                ? "по консенсусу TA/SMC/MTF и импульса"
                : "по ценовому микро-дрейфу";

            consensus = consensus with {
                FinalDirection = fallbackDir,
                CandidateDirection = fallbackDir,
                Probability = fallbackProb,
                CombinedReasoningText = consensus.CombinedReasoningText + $"\n🧭 Определение импульса: консенсус приведен к сигналу {fallbackDir} ({fallbackProb}%) {reasonSource}."
            };
        }

        string effectiveMarketRegime = !string.IsNullOrEmpty(sensors.TaDetail.Regime) && sensors.TaDetail.Regime != "UNKNOWN"
            ? sensors.TaDetail.Regime
            : (sensors.State.VelocityRegime ?? ExtractMlRegime(ml.Prediction?.ModelVersion));

        return new MatrixConsensusOutcome(
            consensus,
            noiseAudit,
            mtfResult,
            conflictPenalty,
            taSignal,
            smcSignal,
            mlSignal,
            stateSignal,
            effectiveMarketRegime,
            timeout
        );
    }

    #endregion

    #region Pipeline Stage 5: Execution Guards & Trade Recording

    internal readonly record struct AdaptiveEntryPolicy(
        double BreakEvenWinRate,
        double Margin,
        double RequiredExactPct,
        int RequiredProbPct,
        string Session,
        bool MeetsProbabilityGate);

    /// <summary>
    /// Computes the dynamic EV probability threshold from payout, timeframe variance (s10),
    /// UTC session regime (OVERLAP for >=s10), and volatility regime (CHAOS_EXPANSION) without hard-banning pairs.
    /// </summary>
    internal static AdaptiveEntryPolicy EvaluateAdaptiveEntryPolicy(
        int payoutPct,
        string? timeframe,
        DateTime utcNow,
        bool isQuantSubminute,
        double mlDirectionalConfidence,
        int consensusProbabilityPct,
        string? marketRegime = null,
        int minutesToNews = -1)
    {
        double breakEvenWinRate = 1.0 / (1.0 + Math.Max(payoutPct, 50) / 100.0);
        string tfNorm = (timeframe ?? "s5").Trim().ToLowerInvariant();
        bool isS5 = tfNorm == "s5";
        bool isS10 = tfNorm == "s10";
        bool isS15 = tfNorm == "s15";

        // Horizon-calibrated EV margins: ultra-short s5/s10 carry fill-latency buffer;
        // s30/m1 enforce honest 4.5% edge + 58% floor so sub-58% coin flips never slip through on 92% payouts.
        double margin = tfNorm switch
        {
            "s5" => 0.055,
            "s10" => 0.068,
            "s15" => 0.045,
            "s30" => 0.045,
            "m1" or "1m" or "1min" => 0.045,
            _ => 0.045
        };
        if (payoutPct < 75)
        {
            margin += 0.010;
        }
        string session = TradeOutcomeTracker.ComputeSession(utcNow);
        if (string.Equals(session, "OVERLAP", StringComparison.OrdinalIgnoreCase))
        {
            margin += isS5 ? 0.018 : (isS10 ? 0.022 : (isS15 ? 0.015 : 0.010));
        }
        if (string.Equals(marketRegime, "CHAOS_EXPANSION", StringComparison.OrdinalIgnoreCase))
        {
            margin += 0.015;
        }
        if (minutesToNews is >= 0 and <= 10)
        {
            // Scheduled High-Impact macro release proximity: tighten EV margin instead of hard-blocking
            margin += 0.030;
        }

        double floorPct = tfNorm switch
        {
            "s5" => 59.0,
            "s10" => 58.8,
            "s15" => 58.0,
            "s30" => 58.0,
            "m1" or "1m" or "1min" => 58.0,
            _ => 58.0
        };
        double requiredExactPct = Math.Max(floorPct, (breakEvenWinRate + margin) * 100.0);
        int requiredProbPct = (int)Math.Ceiling(requiredExactPct);

        bool meetsProbabilityGate;
        if (isQuantSubminute && double.IsFinite(mlDirectionalConfidence) && mlDirectionalConfidence > 0.0)
        {
            double exactMlPct = Math.Clamp(mlDirectionalConfidence, 0.0, 1.0) * 100.0;
            meetsProbabilityGate = exactMlPct >= requiredExactPct
                && consensusProbabilityPct >= (int)Math.Floor(requiredExactPct);
        }
        else
        {
            meetsProbabilityGate = consensusProbabilityPct >= requiredProbPct;
        }

        return new AdaptiveEntryPolicy(
            BreakEvenWinRate: breakEvenWinRate,
            Margin: margin,
            RequiredExactPct: requiredExactPct,
            RequiredProbPct: requiredProbPct,
            Session: session,
            MeetsProbabilityGate: meetsProbabilityGate);
    }

    /// <summary>
    /// Resolves the active sub-minute entry bar boundary from the trailing closed bar close time
    /// so rolling 5s-stepped s10/s15 phases validate timing and expiry against their true bar open
    /// rather than raw clock modulo.
    /// </summary>
    internal static DateTime ResolveAnchorBarOpenUtc(
        MiniAppController.OhlcCandle[]? closedCandles,
        int intervalSecs,
        DateTime refUtc)
    {
        DateTime utcRef = refUtc.Kind == DateTimeKind.Utc ? refUtc : refUtc.ToUniversalTime();
        if (intervalSecs is > 0 and <= 60 && closedCandles is { Length: > 0 })
        {
            var lastTs = closedCandles[^1].Timestamp;
            DateTime lastClosedUtc = lastTs.Kind == DateTimeKind.Utc ? lastTs : lastTs.ToUniversalTime();
            DateTime candidateOpen = lastClosedUtc.AddSeconds(intervalSecs);
            if (Math.Abs((utcRef - candidateOpen).TotalSeconds) <= 300.0)
            {
                return candidateOpen;
            }
        }

        long bucketTicks = TimeSpan.FromSeconds(Math.Max(intervalSecs, 1)).Ticks;
        return new DateTime(utcRef.Ticks - (utcRef.Ticks % bucketTicks), DateTimeKind.Utc);
    }

    /// <summary>
    /// Empirical Western-session (LONDON/OVERLAP/NY) sub-minute dispersion-drift guard:
    /// when PriceEntropy (stdev20/ATR) &gt; 0.85 AND ADX &gt;= 30 during Western liquidity hours,
    /// 250ms broker fill drift systematically erodes sub-minute mean-reversion execution.
    /// </summary>
    internal static bool IsSubminuteDispersionDriftChop(
        bool isSubminute,
        string? session,
        double priceEntropy,
        double mainAdx)
    {
        if (!isSubminute)
            return false;
        if (session is not ("LONDON" or "OVERLAP" or "NY"))
            return false;
        return double.IsFinite(priceEntropy)
            && double.IsFinite(mainAdx)
            && priceEntropy > 0.85
            && mainAdx >= 30.0;
    }

    private async Task<ExecutionOutcome> EvaluateExecutionAndRecordTradeAsync(
        PreparedCandleData prep,
        string timeframe,
        SensorsAndFeatures sensors,
        NeuralBrainOutcome ml,
        MatrixConsensusOutcome cm,
        List<string> traceLines)
    {
        var dbSw = Stopwatch.StartNew();
        int targetHorizon = cm.Timeout.TimeoutCandles;

        bool isS5 = timeframe.Equals("s5", StringComparison.OrdinalIgnoreCase);
        bool isSubminute = prep.TfLower.StartsWith("s");
        bool isDirectional = cm.Consensus.FinalDirection is "BUY" or "PUT";
        bool isGlobalCbHalted = TradeOutcomeTracker.CircuitBreaker?.IsHalted() == true;
        bool isSymbolQuarantined = TradeOutcomeTracker.CircuitBreaker != null
            && TradeOutcomeTracker.CircuitBreaker.IsSymbolQuarantined(prep.CleanAsset, timeframe, out _);
        bool isCbHalted = isGlobalCbHalted || isSymbolQuarantined;
        string sampleKey = $"{prep.CleanAsset}_{timeframe}";

        double liveCrowdSentiment = PocketOptionWebSocketStream.GetCrowdSentiment(prep.CleanAsset);
        int currentPayout = PriceFeed.UsePocketOption ? PocketOptionWebSocketStream.GetAssetPayout(prep.CleanAsset) : 82;
        bool isAssetOpen = !PriceFeed.UsePocketOption || PocketOptionWebSocketStream.IsAssetOpen(prep.CleanAsset);
        bool isPayoutAcceptable = currentPayout >= 70 && isAssetOpen;

        bool hasLiveNeuralSignal = !_settings.EnableMachineLearning || (ml.Prediction != null && ml.Direction is "BUY" or "PUT");
        bool isQuantSubminute = ml.Prediction?.ModelVersion?.StartsWith("neural_quant", StringComparison.OrdinalIgnoreCase) == true;
        DateTime effectiveUtc = PocketOptionWebSocketStream.GetEffectiveUtcNow();
        int rawMlRounded = double.IsFinite(ml.Confidence) && ml.Confidence > 0.0
            ? (int)Math.Clamp(Math.Round(ml.Confidence * 100.0), 50, isS5 ? (isQuantSubminute ? 75 : 65) : 92)
            : cm.Consensus.Probability;
        double effectiveMlConf = (isQuantSubminute && cm.Consensus.Probability != rawMlRounded)
            ? cm.Consensus.Probability / 100.0
            : ml.Confidence;
        var entryPolicy = EvaluateAdaptiveEntryPolicy(
            currentPayout,
            prep.TfLower,
            effectiveUtc,
            isQuantSubminute,
            effectiveMlConf,
            cm.Consensus.Probability,
            cm.EffectiveMarketRegime,
            sensors.MinutesToNews ?? -1);
        double breakEvenWinRate = entryPolicy.BreakEvenWinRate;
        int requiredProb = entryPolicy.RequiredProbPct;

        traceLines.Add($"[7.5 Adaptive Guard] Payout: {currentPayout}% | {entryPolicy.Session} | Порог: {entryPolicy.RequiredExactPct:F1}% (BE: {breakEvenWinRate * 100:F1}% + EV: {entryPolicy.Margin * 100:F1}%) | Толпа: {liveCrowdSentiment:F0}%");

        bool htfAligned = cm.MtfResult.DominantDirection == cm.Consensus.FinalDirection && isDirectional;
        bool isGoldenSetup = cm.MtfResult.IsGoldenSetup && (!isSubminute || cm.NoiseAudit.IsTradeableImpulse);

        bool isCooldownActive = false;
        if (_lastRealTradeSwByAsset.TryGetValue(sampleKey, out var lastReal))
        {
            int tradeDurationSecs = Math.Max(targetHorizon * prep.IntervalSecs, prep.IntervalSecs);
            double requiredCooldownSecs = Math.Max(tradeDurationSecs - 0.5, 4.0);
            isCooldownActive = Stopwatch.GetElapsedTime(lastReal.StartTs).TotalSeconds < Math.Min(lastReal.CooldownSecs, requiredCooldownSecs);
        }

        bool isExhaustedOnS5 = false;
        if (isS5 && !isQuantSubminute && prep.ClosedCandles != null && prep.ClosedCandles.Length >= 3)
        {
            // C-5 FIX: Replace TakeLast().ToArray() with direct index arithmetic (zero alloc)
            int _last3Start = prep.ClosedCandles.Length - 3;
            // C-5 FIX: Replace .All() LINQ with manual 3-element index check
            bool _allBull = prep.ClosedCandles[_last3Start].Close > prep.ClosedCandles[_last3Start].Open
                         && prep.ClosedCandles[_last3Start+1].Close > prep.ClosedCandles[_last3Start+1].Open
                         && prep.ClosedCandles[_last3Start+2].Close > prep.ClosedCandles[_last3Start+2].Open;
            bool _allBear = prep.ClosedCandles[_last3Start].Close < prep.ClosedCandles[_last3Start].Open
                         && prep.ClosedCandles[_last3Start+1].Close < prep.ClosedCandles[_last3Start+1].Open
                         && prep.ClosedCandles[_last3Start+2].Close < prep.ClosedCandles[_last3Start+2].Open;
            if (cm.Consensus.FinalDirection == "BUY" && _allBull && sensors.TaResult.rsiVal >= 64.0)
                isExhaustedOnS5 = true;
            else if (cm.Consensus.FinalDirection == "PUT" && _allBear && sensors.TaResult.rsiVal <= 36.0)
                isExhaustedOnS5 = true;
        }

        bool isSubminuteImpulseOk = !isSubminute
            || isQuantSubminute
            || cm.NoiseAudit.IsTradeableImpulse
            || cm.NoiseAudit.LocalAtrBps >= cm.NoiseAudit.NoiseFloorBps * 0.5;

        bool isChopDriftBlocked = IsSubminuteDispersionDriftChop(
            isSubminute, entryPolicy.Session, sensors.PriceEntropy, sensors.MainAdx);
        if (isChopDriftBlocked && isDirectional)
        {
            traceLines.Add($"[7.6 Chop/Drift]    [SHADOW] {entryPolicy.Session} дисперсионный дрейф (Entropy={sensors.PriceEntropy:F2} > 0.85, ADX={sensors.MainAdx:F1} >= 30) — реальный вход заблокирован");
        }

        DateTime anchorBarOpenUtc = ResolveAnchorBarOpenUtc(prep.ClosedCandles, prep.IntervalSecs, effectiveUtc);

        bool canExecuteReal = isDirectional 
            && hasLiveNeuralSignal
            && isPayoutAcceptable
            && entryPolicy.MeetsProbabilityGate
            && !isCbHalted
            && !isCooldownActive
            && isSubminuteImpulseOk
            && !isChopDriftBlocked
            && (!isS5 || isQuantSubminute || (htfAligned && !isExhaustedOnS5));

        bool isShortHorizon = isSubminute || prep.TfLower is "m1" or "1m" or "1min";
        bool isShortHorizonGuarded = isShortHorizon
            && ((isS5 && !isQuantSubminute && (isExhaustedOnS5 || !htfAligned))
                || isCooldownActive
                || !entryPolicy.MeetsProbabilityGate
                || !isPayoutAcceptable);
        bool isSubminuteDriftShadow = isSubminute && isChopDriftBlocked && entryPolicy.MeetsProbabilityGate;
        bool allowShadowRecord = isDirectional
            && (_settings.DatasetCollectionMode || isCbHalted || isShortHorizonGuarded || isSubminuteDriftShadow)
            && (!_lastSampleTimeByAssetTf.TryGetValue(sampleKey, out var lastShadowTime) || (DateTime.UtcNow - lastShadowTime).TotalMinutes >= 4.0);

        Dictionary<string, string> GetSourceDirections() => new()
        {
            ["TechAnalysis"] = DirectionExtensions.FromScore(cm.Consensus.TaScore).ToSignal(),
            ["SMC"]          = DirectionExtensions.FromScore(cm.Consensus.SmcScore).ToSignal(),
            ["OrderFlow"]    = DirectionExtensions.FromScore(cm.Consensus.OfScore).ToSignal(),
            ["NeuralBrain"]  = ml.Direction,
            ["LIGHTGBM"]     = ml.Direction,
        };

        object GetSanitizedSmc() => new {
            sensors.SmcResult.HasLiquiditySweep, sensors.SmcResult.SweepDirection,
            sensors.SmcResult.HasFvg, sensors.SmcResult.FvgType,
            FvgTop = S(sensors.SmcResult.FvgTop), FvgBottom = S(sensors.SmcResult.FvgBottom), FvgGapSize = S(sensors.SmcResult.FvgGapSize),
            sensors.SmcResult.HasOrderBlock, sensors.SmcResult.OrderBlockType,
            OrderBlockLevel = S(sensors.SmcResult.OrderBlockLevel), sensors.SmcResult.IsUnmitigatedOb,
            sensors.SmcResult.HasBos, sensors.SmcResult.BosDirection
        };

        TaScoringDetail GetSanitizedTa() => sensors.TaDetail with {
            Score = S(sensors.TaDetail.Score), Confidence = S(sensors.TaDetail.Confidence), RsiVal = S(sensors.TaDetail.RsiVal, 50.0),
            HmaVal = S(sensors.TaDetail.HmaVal), VolStrengthVal = S(sensors.TaDetail.VolStrengthVal), AtrVal = S(sensors.TaDetail.AtrVal),
            HmaSlope = S(sensors.TaDetail.HmaSlope), MicroVel = S(sensors.TaDetail.MicroVel), VolRatio = S(sensors.TaDetail.VolRatio),
            VelContrib = S(sensors.TaDetail.VelContrib), HmaContrib = S(sensors.TaDetail.HmaContrib), RsiContrib = S(sensors.TaDetail.RsiContrib),
            ConnorsContrib = S(sensors.TaDetail.ConnorsContrib), VolStrengthContrib = S(sensors.TaDetail.VolStrengthContrib)
        };

        object GetMacroContext() => new {
            MinutesToNews = sensors.MinutesToNews ?? -1,
            MarketRegime = cm.EffectiveMarketRegime,
            VelocityRegime = sensors.State.VelocityRegime ?? "UNKNOWN",
            Atr = S(sensors.MainAtr),
            Adx = S(sensors.MainAdx, 20.0),
            Rsi = S(sensors.TaDetail.RsiVal, 50.0),
            PriceEntropy = S(sensors.PriceEntropy),
            TrendMaturity = S(sensors.TrendMaturity),
            PricePositionPct = S(sensors.PricePositionPct, 0.5),
            BbSqueeze = sensors.BbSqueeze,
            HourUtc = DateTime.UtcNow.Hour,
            DayOfWeek = (int)DateTime.UtcNow.DayOfWeek == 0 ? 7 : (int)DateTime.UtcNow.DayOfWeek,
            Session = TradeOutcomeTracker.ComputeSession(DateTime.UtcNow),
            DayHigh = S(sensors.DayAnchors.DayHigh),
            DayLow = S(sensors.DayAnchors.DayLow),
            DayRangePositionPct = S(sensors.DayAnchors.DayRangePositionPct, 0.5),
            DistToDayHighBps = S(sensors.DayAnchors.DistToDayHighBps),
            DistToDayLowBps = S(sensors.DayAnchors.DistToDayLowBps),
            AsianHigh = S(sensors.DayAnchors.AsianHigh),
            AsianLow = S(sensors.DayAnchors.AsianLow),
            DistToAsianHighBps = S(sensors.DayAnchors.DistToAsianHighBps),
            DistToAsianLowBps = S(sensors.DayAnchors.DistToAsianLowBps),
            DxyMomentum1mBps = S(sensors.DxyMetrics.DxyMomentum1mBps),
            DxyMomentum5mBps = S(sensors.DxyMetrics.DxyMomentum5mBps),
            BasketSyncScore = S(sensors.DxyMetrics.BasketSyncScore),
            DxyMomentum5sBps = S(sensors.DxyMetrics.DxyMomentum5sBps),
            TriangularDevBps = S(sensors.DxyMetrics.TriangularDevBps),
            DxyMomentum15sBps = S(sensors.DxyMetrics.DxyMomentum15sBps),
            DxyMomentum30sBps = S(sensors.DxyMetrics.DxyMomentum30sBps),
            BasketSync5sScore = S(sensors.DxyMetrics.BasketSync5sScore),
            PeerDxyMomentum1mBps = S(sensors.DxyMetrics.PeerDxyMomentum1mBps),
            PeerDxyMomentum5mBps = S(sensors.DxyMetrics.PeerDxyMomentum5mBps),
            BasketDispersion1mBps = S(sensors.DxyMetrics.BasketDispersion1mBps),
            SpreadBps = S(sensors.LiveSpreadBps),
            TickCountLastCandle = prep.ClosedCandles is { Length: > 0 } ? S(prep.ClosedCandles[^1].Volume) : 0,
            CrowdSentiment = S(liveCrowdSentiment, 50.0),
            Payout = S(currentPayout, 82.0)
        };

        object GetNeuralBrainPayload() => new {
            Prob = S(cm.Consensus.MlProb, 0.5),
            Score = S(cm.Consensus.MlScoreRaw),
            FinalProb = cm.Consensus.Probability
        };

        string BuildFeaturesJson()
        {
            int closedCount = prep.ClosedCandles?.Length ?? 0;
            var candlesPayload = new object[closedCount];
            for (int i = 0; i < closedCount; i++)
            {
                var c = prep.ClosedCandles![i];
                candlesPayload[i] = new { c.Timestamp, Open = S(c.Open), High = S(c.High), Low = S(c.Low), Close = S(c.Close), Volume = S(c.Volume) };
            }
            int mtfClosedCount = prep.ClosedHigherCandles?.Length ?? 0;
            var mtfCandlesPayload = new object[mtfClosedCount];
            for (int i = 0; i < mtfClosedCount; i++)
            {
                var c = prep.ClosedHigherCandles![i];
                mtfCandlesPayload[i] = new { c.Timestamp, Open = S(c.Open), High = S(c.High), Low = S(c.Low), Close = S(c.Close), Volume = S(c.Volume) };
            }

            var mlFeatures = new {
                Candles = candlesPayload,
                MtfCandles = mtfCandlesPayload,
                Smc = GetSanitizedSmc(),
                Ta = GetSanitizedTa(),
                MacroContext = GetMacroContext(),
                NeuralBrain = GetNeuralBrainPayload()
            };
            return System.Text.Json.JsonSerializer.Serialize(mlFeatures, _jsonOptions);
        }

        string BuildShadowFeaturesJson()
        {
            var shadowMlFeatures = new {
                Smc = GetSanitizedSmc(),
                Ta = GetSanitizedTa(),
                MacroContext = GetMacroContext(),
                NeuralBrain = GetNeuralBrainPayload()
            };
            return System.Text.Json.JsonSerializer.Serialize(shadowMlFeatures, _jsonOptions);
        }

        string? BuildMlTelemetryJson()
        {
            if (ml.Prediction == null) return null;
            int intraS5Count = 0;
            if (prep.ClosedMicroCandles is { Length: > 0 } && prep.ClosedCandles is { Length: > 0 } && prep.IntervalSecs > 5)
            {
                DateTime lastCloseBoundary = prep.ClosedCandles[^1].Timestamp.AddSeconds(prep.IntervalSecs);
                foreach (var mc in prep.ClosedMicroCandles)
                {
                    if (mc.Timestamp >= lastCloseBoundary) intraS5Count++;
                }
            }
            var subsec = sensors.SubsecMetrics;

            // Physical flow sensors: Kaufman Efficiency Ratio (12 bars) + local Hurst proxy (lag-1 return autocorrelation, 20 bars)
            double kaufmanEr = 0.5;
            double hurstAc1 = 0.0;
            if (prep.ClosedCandles is { Length: >= 14 } cc)
            {
                int n = cc.Length;
                int erWin = Math.Min(12, n - 1);
                double netDisp = Math.Abs(cc[n - 1].Close - cc[n - 1 - erWin].Close);
                double pathSum = 0.0;
                for (int i = n - erWin; i < n; i++)
                    pathSum += Math.Abs(cc[i].Close - cc[i - 1].Close);
                kaufmanEr = pathSum > 1e-12 ? Math.Round(Math.Clamp(netDisp / pathSum, 0.0, 1.0), 4) : 0.0;

                int acWin = Math.Min(20, n - 1);
                if (acWin >= 6)
                {
                    var rets = new double[acWin];
                    int validRets = 0;
                    for (int i = 0; i < acWin; i++)
                    {
                        double p0 = cc[n - acWin - 1 + i].Close;
                        double p1 = cc[n - acWin + i].Close;
                        if (p0 > 0 && p1 > 0) rets[validRets++] = Math.Log(p1 / p0);
                    }
                    if (validRets >= 6)
                    {
                        double mean = 0.0;
                        for (int i = 0; i < validRets; i++) mean += rets[i];
                        mean /= validRets;
                        double num = 0.0, den = 0.0;
                        for (int i = 0; i < validRets; i++)
                        {
                            double d0 = rets[i] - mean;
                            den += d0 * d0;
                            if (i > 0) num += d0 * (rets[i - 1] - mean);
                        }
                        if (den > 1e-18)
                            hurstAc1 = Math.Round(Math.Clamp(num / den, -1.0, 1.0), 4);
                    }
                }
            }

            var telemetry = new
            {
                raw_uncapped_prob = ml.Prediction.RawUncappedProb is double r && double.IsFinite(r) ? Math.Round(r, 4) : (double?)null,
                raw_confidence = Math.Round(S(ml.RawConfidence, 0.5), 4),
                base_ml_prob = ml.Prediction.BaseMlProb is double bp && double.IsFinite(bp) ? Math.Round(bp, 4) : (double?)null,
                shadow_challenger_dir = ml.Prediction.ShadowChallengerDir,
                shadow_challenger_prob = ml.Prediction.ShadowChallengerProb is double scp && double.IsFinite(scp) ? Math.Round(scp, 4) : (double?)null,
                meta_calibrated = ml.Prediction.MetaCalibrated,
                expert_std = ml.Prediction.ExpertStd is double es && double.IsFinite(es) ? Math.Round(es, 5) : (double?)null,
                expert_agreement = ml.Prediction.ExpertAgreement is double ea && double.IsFinite(ea) ? Math.Round(ea, 4) : (double?)null,
                ml_prob = Math.Round(S(cm.Consensus.MlProb, 0.5), 4),
                prob = cm.Consensus.Probability,
                model_version = ml.Prediction.ModelVersion ?? "",
                auc = ml.Prediction.Auc is double a && double.IsFinite(a) ? Math.Round(a, 4) : (double?)null,
                top_features = ml.Prediction.TopFeatures ?? [],
                intra_s5_count = intraS5Count,
                subsec_ticks_1_5s = subsec.Ticks1_5s,
                subsec_ticks_5s = subsec.Ticks5s,
                subsec_ticks_15s = subsec.Ticks15s,
                subsec_accel_1_5s = subsec.AccelRatio1_5s,
                subsec_ret_1_5s_bps = subsec.Ret1_5sBps,
                subsec_ret_5s_bps = subsec.Ret5sBps,
                subsec_purity_5s = subsec.DirPurity5s,
                subsec_last_tick_age_ms = subsec.LastTickAgeMs,
                kaufman_er = kaufmanEr,
                hurst_ac1 = hurstAc1,
                dxy_5s = S(sensors.DxyMetrics.DxyMomentum5sBps),
                triangular_dev_bps = S(sensors.DxyMetrics.TriangularDevBps),
                dxy_15s = S(sensors.DxyMetrics.DxyMomentum15sBps),
                dxy_30s = S(sensors.DxyMetrics.DxyMomentum30sBps),
                dxy_1m = S(sensors.DxyMetrics.DxyMomentum1mBps),
                basket_sync_5s = S(sensors.DxyMetrics.BasketSync5sScore, 0.5),
                sg_vel_bps = S(sensors.State.VelocityBpsPerSec),
                sg_acc_bps = S(sensors.State.AccelerationBpsPerSec2),
                kalman_state = S(sensors.State.KalmanFilteredState),
                velocity_regime = sensors.State.VelocityRegime ?? "STABLE"
            };
            return System.Text.Json.JsonSerializer.Serialize(telemetry);
        }

        double currentLivePrice = prep.CurrentLivePrice;

        if (canExecuteReal)
        {
            if (PriceFeed.UsePocketOption)
            {
                if (PocketOptionWebSocketStream.TryGetLivePrice(prep.CleanAsset, out double freshRealPrice, maxAgeSeconds: 1.5) && freshRealPrice > 0)
                {
                    bool isAdverse = (cm.Consensus.FinalDirection == "BUY" && freshRealPrice > currentLivePrice) ||
                                     (cm.Consensus.FinalDirection == "PUT" && freshRealPrice < currentLivePrice);
                    double slippageBps = currentLivePrice > 0 ? (Math.Abs(freshRealPrice - currentLivePrice) / currentLivePrice * 10000.0) : double.PositiveInfinity;

                    double maxSlippageBps = ValutaBot.MiniApp.Services.PaperTradingService.GetMaxAdverseSlippageBps(prep.IntervalSecs);
                    if (isAdverse && (double.IsNaN(slippageBps) || double.IsInfinity(slippageBps) || slippageBps > maxSlippageBps))
                    {
                        _logger.LogWarning("[SlippageGate] Blocked {Asset} {Timeframe}: adverse slippage {SlippageBps:F2} bps exceeds {MaxSlippageBps:F2} bps threshold (signal: {CurrentPrice}, fresh: {FreshPrice}, dir: {Dir})",
                            prep.CleanAsset, timeframe, slippageBps, maxSlippageBps, currentLivePrice, freshRealPrice, cm.Consensus.FinalDirection);
                        traceLines.Add($"[8. SlippageGate]    [ОТКЛОНЕНО] Неблагоприятное проскальзывание {slippageBps:F2} bps превышает лимит {maxSlippageBps:F2} bps -> 0ms");
                        canExecuteReal = false;
                        allowShadowRecord = false;
                    }
                    else
                    {
                        currentLivePrice = freshRealPrice;
                    }
                }
                else
                {
                    _logger.LogWarning("[SlippageGate] Blocked {Asset} {Timeframe}: live price feed is stale (>1.5s) or unavailable. Trade aborted.",
                        prep.CleanAsset, timeframe);
                    traceLines.Add("[8. SlippageGate]    [ОТКЛОНЕНО] Поток котировок брокера устарел (>1.5с) или недоступен -> 0ms");
                    canExecuteReal = false;
                    allowShadowRecord = false;
                }
            }

            if (canExecuteReal && PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue && prep.IntervalSecs > 0)
            {
                DateTime execRefTime = PocketOptionWebSocketStream.GetBrokerTimeUtc();
                DateTime barOpen = ResolveAnchorBarOpenUtc(prep.ClosedCandles, prep.IntervalSecs, execRefTime);
                double elapsedAfterMl = (execRefTime - barOpen).TotalSeconds;
                double maxExecElapsed = prep.IntervalSecs switch { 5 => 1.3, 10 => 2.2, 15 => 2.8, 30 => 3.8, _ => 5.0 };
                if (elapsedAfterMl > maxExecElapsed)
                {
                    _logger.LogWarning("[ExpiryGuard] Aborted {Asset}/{Timeframe} after ML inference: +{Elapsed:F2}s into candle exceeds strict limit {Max:F1}s.",
                        prep.CleanAsset, timeframe, elapsedAfterMl, maxExecElapsed);
                    canExecuteReal = false;
                    allowShadowRecord = false;
                }
            }

            if (canExecuteReal)
            {
                var nowSw = Stopwatch.GetTimestamp();
                int tradeDurSecs = Math.Max(targetHorizon * prep.IntervalSecs, prep.IntervalSecs);
                double reqCooldown = Math.Max(tradeDurSecs - 0.5, 4.0);
                var claim = (StartTs: nowSw, CooldownSecs: reqCooldown);

                while (true)
                {
                    if (_lastRealTradeSwByAsset.TryGetValue(sampleKey, out var prev))
                    {
                        if (Stopwatch.GetElapsedTime(prev.StartTs).TotalSeconds < Math.Min(prev.CooldownSecs, reqCooldown))
                        {
                            _logger.LogWarning("[Orchestrator] Concurrency guard: {SampleKey} trade claimed by concurrent worker. Aborting live execution.", sampleKey);
                            canExecuteReal = false;
                            break;
                        }
                        if (_lastRealTradeSwByAsset.TryUpdate(sampleKey, claim, prev))
                        {
                            break;
                        }
                    }
                    else if (_lastRealTradeSwByAsset.TryAdd(sampleKey, claim))
                    {
                        break;
                    }
                }

                if (canExecuteReal)
                {
                    _lastSampleTimeByAssetTf[sampleKey] = DateTime.UtcNow;
                    var sourceDirections = GetSourceDirections();
                    string featuresJson = BuildFeaturesJson();
                    string? mlTelemetryJson = BuildMlTelemetryJson();
                    _ = Task.Run(async () =>
                    {
                        try
                        {
                            await SignalTracker.RecordPredictionAsync(cm.Consensus.FinalDirection, prep.CleanAsset, timeframe, currentLivePrice, targetHorizon, prep.IntervalSecs, prep.IsForex, sourceDirections, cm.Consensus.Probability, cm.Consensus.TaScore, cm.Consensus.SmcScore, cm.Consensus.MlProb, cm.Consensus.MlScoreRaw, featuresJson,
                                sensors.SmcResult.BosDirection ?? "NONE", sensors.SmcResult.OrderBlockType != "NONE", sensors.SmcResult.FvgType != "NONE", cm.Consensus.OfScore, sensors.State.VelocityRegime ?? "STABLE",
                                cm.EffectiveMarketRegime,
                                sensors.State.VelocityRegime ?? "UNKNOWN",
                                sensors.MainAtr, sensors.MainAdx, sensors.TaResult.rsiVal,
                                htfAligned,
                                sensors.MinutesToNews ?? -1,
                                cm.Consensus.CombinedReasoningText ?? "",
                                ml.Prediction?.ModelVersion ?? "",
                                ml.Prediction?.Accuracy ?? 0.0,
                                sensors.PriceEntropy, sensors.TrendMaturity, sensors.PricePositionPct, sensors.BbSqueeze, null, mlTelemetryJson, null, liveCrowdSentiment, currentPayout, anchorBarOpenUtc);
                        }
                        catch (Exception ex)
                        {
                            // D-5 fix: cooldown is NOT rolled back on DB error - the broker trade may already be open;
                            // removing the CAS slot would allow an immediate double entry on the same asset.
                            _logger.LogError(ex, "[SignalTracker] Failed to record prediction for {Asset}. Cooldown RETAINED to prevent double-entry.", prep.CleanAsset);
                        }
                    });
                    dbSw.Stop();
                    traceLines.Add($"[8. База данных]     Записан Entry Price: {currentLivePrice} (Уверенность: {cm.Consensus.Probability}%, Ожидание: {targetHorizon} свечей) -> {dbSw.ElapsedMilliseconds}ms");
                }
                else
                {
                    dbSw.Stop();
                    traceLines.Add($"[8. Cooldown Guard]  Asset {prep.CleanAsset} is claimed by concurrent worker -> {dbSw.ElapsedMilliseconds}ms");
                }
            }
        }
        else if (allowShadowRecord)
        {
            _lastSampleTimeByAssetTf[sampleKey] = DateTime.UtcNow;
            if (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.TryGetLivePrice(prep.CleanAsset, out double freshShadowPrice) && freshShadowPrice > 0)
                currentLivePrice = freshShadowPrice;
            
            var sourceDirections = GetSourceDirections();
            string shadowFeaturesJson = BuildShadowFeaturesJson();
            string? shadowMlTelemetryJson = BuildMlTelemetryJson();
            _ = SignalTracker.RecordPredictionAsync("SHADOW_" + cm.Consensus.FinalDirection, prep.CleanAsset, timeframe, currentLivePrice, targetHorizon, prep.IntervalSecs, prep.IsForex, sourceDirections, cm.Consensus.Probability, cm.Consensus.TaScore, cm.Consensus.SmcScore, cm.Consensus.MlProb, cm.Consensus.MlScoreRaw, shadowFeaturesJson,
                sensors.SmcResult.BosDirection ?? "NONE", sensors.SmcResult.OrderBlockType != "NONE", sensors.SmcResult.FvgType != "NONE", cm.Consensus.OfScore, sensors.State.VelocityRegime ?? "STABLE",
                cm.EffectiveMarketRegime,
                sensors.State.VelocityRegime ?? "UNKNOWN",
                sensors.MainAtr, sensors.MainAdx, sensors.TaResult.rsiVal,
                htfAligned,
                sensors.MinutesToNews ?? -1,
                cm.Consensus.CombinedReasoningText ?? "",
                ml.Prediction?.ModelVersion ?? "",
                ml.Prediction?.Accuracy ?? 0.0,
                sensors.PriceEntropy, sensors.TrendMaturity, sensors.PricePositionPct, sensors.BbSqueeze, null, shadowMlTelemetryJson, null, liveCrowdSentiment, currentPayout, anchorBarOpenUtc);
            dbSw.Stop();
            string shadowReason = isGlobalCbHalted ? ", Global CB halt guard" : (isSymbolQuarantined ? ", Per-symbol quarantine guard"
                : (isChopDriftBlocked ? $", Chop/Drift guard (Entropy={sensors.PriceEntropy:F2}, ADX={sensors.MainAdx:F1})"
                : (!isPayoutAcceptable ? $", Payout/Closed guard ({currentPayout}%)"
                : (isS5 && isExhaustedOnS5 ? ", S5 peak exhaustion guard"
                : (isS5 && !htfAligned ? ", S5 HTF divergence guard"
                : (isCooldownActive ? $", {timeframe} cooldown guard"
                : (!entryPolicy.MeetsProbabilityGate ? $", {timeframe} prob threshold guard ({cm.Consensus.Probability}% < {requiredProb}%)" : "")))))));
            traceLines.Add($"[8. DB Write:]     SHADOW TRADE: {currentLivePrice} (Prob: {cm.Consensus.Probability}%, Horizon: {targetHorizon}{shadowReason}) -> {dbSw.ElapsedMilliseconds}ms");
        }
        else
        {
            dbSw.Stop();
            bool isPeriodicSampleDue = _settings.DatasetCollectionMode && (!_lastSampleTimeByAssetTf.TryGetValue(sampleKey, out var lastTime) 
                                       || (DateTime.UtcNow - lastTime).TotalMinutes >= 5.0);

            if (isPeriodicSampleDue)
            {
                _lastSampleTimeByAssetTf[sampleKey] = DateTime.UtcNow;
                var sourceDirections = GetSourceDirections();
                string shadowFeaturesJson = BuildShadowFeaturesJson();
                _ = SignalTracker.RecordPredictionAsync("HOLD", prep.CleanAsset, timeframe, currentLivePrice, targetHorizon, prep.IntervalSecs, prep.IsForex, sourceDirections, cm.Consensus.Probability, cm.Consensus.TaScore, cm.Consensus.SmcScore, cm.Consensus.MlProb, cm.Consensus.MlScoreRaw, shadowFeaturesJson,
                    "NONE", false, false, 1.0, "NEUTRAL", cm.EffectiveMarketRegime, sensors.State.VelocityRegime ?? "UNKNOWN", sensors.MainAtr, sensors.MainAdx, sensors.TaResult.rsiVal, false, sensors.MinutesToNews ?? -1, "", "", 0.0, sensors.PriceEntropy, sensors.TrendMaturity, sensors.PricePositionPct, sensors.BbSqueeze, null, null, null, liveCrowdSentiment, currentPayout, anchorBarOpenUtc);
                traceLines.Add($"[8. База данных]     ФОНОВЫЙ СРЕЗ (HOLD): Сохранен для обучения ({cm.Consensus.Probability}%) -> {dbSw.ElapsedMilliseconds}ms");
            }
            else
            {
                string skipReason = !hasLiveNeuralSignal
                    ? "ML нейросеть offline / резервный режим"
                    : !entryPolicy.MeetsProbabilityGate
                        ? $"вероятность {cm.Consensus.Probability}% < {requiredProb}%"
                        : !isPayoutAcceptable
                            ? $"доходность {currentPayout}% ниже минимальной"
                            : isCbHalted
                                ? "активен CircuitBreaker"
                                : isCooldownActive
                                    ? "активен кулдаун"
                                    : isChopDriftBlocked
                                        ? $"Chop/Drift защита ({entryPolicy.Session} Entropy={sensors.PriceEntropy:F2}, ADX={sensors.MainAdx:F1})"
                                        : !isSubminuteImpulseOk
                                            ? "недостаточный импульс"
                                            : "критерии входа не выполнены";
                traceLines.Add($"[8. База данных]     ПРОПУСК: {skipReason} ({cm.Consensus.Probability}% vs порог {requiredProb}%) -> {dbSw.ElapsedMilliseconds}ms");
            }
        }

        if (prep.IntervalSecs is > 0 and <= 60 && prep.ClosedCandles is { Length: >= 4 })
        {
            DateTime lastClosedUtc = prep.ClosedCandles[^1].Timestamp.Kind == DateTimeKind.Utc
                ? prep.ClosedCandles[^1].Timestamp
                : prep.ClosedCandles[^1].Timestamp.ToUniversalTime();
            DateTime entryBarOpenUtc = lastClosedUtc.AddSeconds(prep.IntervalSecs);

            double expEntryPrice = canExecuteReal ? currentLivePrice : prep.CurrentLivePrice;
            if (!canExecuteReal
                && PriceFeed.UsePocketOption
                && PocketOptionWebSocketStream.TryGetLivePrice(prep.CleanAsset, out double freshExpPrice, maxAgeSeconds: 2.0)
                && freshExpPrice > 0)
            {
                expEntryPrice = freshExpPrice;
            }

            string expAsset = prep.CleanAsset;
            string expTf = timeframe;
            int expIvSecs = prep.IntervalSecs;
            int expHorizon = targetHorizon;
            double simPayout = currentPayout;
            string simModel = ml.Prediction?.ModelVersion ?? "";

            if (ValutaBot.MiniApp.Services.WeekendShadowExperimentService.IsWeekendOtcWindowUtc(entryBarOpenUtc))
            {
                var expCandles = prep.ClosedCandles;
                var expPred = ml.Prediction;
                double expCrowd = liveCrowdSentiment;
                var expDxy = sensors.DxyMetrics;

                _ = Task.Run(() => ValutaBot.MiniApp.Services.WeekendShadowExperimentService.TryRecordWeekendExperimentAsync(
                    expAsset, expTf, expIvSecs, expHorizon, entryBarOpenUtc, expEntryPrice,
                    expCandles, expPred, expCrowd, expDxy));

                var (shouldWeekendBet, simDir, simProb) = ValutaBot.MiniApp.Services.PaperTradingService.EvaluateWeekendSimCandidate(
                    ml.Prediction, cm.Consensus.FinalDirection, cm.Consensus.Probability, requiredProb,
                    currentPayout, isAssetOpen, isSubminuteImpulseOk);

                if (shouldWeekendBet && expEntryPrice > 0)
                {
                    bool timingOk = true;
                    if (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
                    {
                        DateTime execRefTime = PocketOptionWebSocketStream.GetBrokerTimeUtc();
                        DateTime barOpen = ResolveAnchorBarOpenUtc(prep.ClosedCandles, expIvSecs, execRefTime);
                        double elapsedAfterMl = (execRefTime - barOpen).TotalSeconds;
                        double maxExecElapsed = expIvSecs switch { 5 => 1.3, 10 => 2.2, 15 => 2.8, 30 => 3.8, _ => 5.0 };
                        timingOk = elapsedAfterMl <= maxExecElapsed;
                    }

                    if (timingOk)
                    {
                        _ = Task.Run(() => ValutaBot.MiniApp.Services.PaperTradingService.TryRecordPaperTradeAsync(
                            ValutaBot.MiniApp.Services.PaperTradingService.AccountWeekendSim,
                            expAsset, expTf, expIvSecs, expHorizon, entryBarOpenUtc, expEntryPrice,
                            simDir, simProb, simPayout, simModel));
                    }
                }
            }
            else if (canExecuteReal && currentLivePrice > 0)
            {
                string realDir = cm.Consensus.FinalDirection;
                int realProb = cm.Consensus.Probability;
                double realEntry = currentLivePrice;

                _ = Task.Run(() => ValutaBot.MiniApp.Services.PaperTradingService.TryRecordPaperTradeAsync(
                    ValutaBot.MiniApp.Services.PaperTradingService.AccountWeekday,
                    expAsset, expTf, expIvSecs, expHorizon, entryBarOpenUtc, realEntry,
                    realDir, realProb, simPayout, simModel));
            }
        }

        bool hotCacheIsOtc = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.IsCurrentlyOtc(prep.CleanAsset);
        ValutaBot.MiniApp.Services.HotPairCache.Record(
            prep.CleanAsset,
            timeframe,
            cm.Consensus.FinalDirection,
            cm.Consensus.Probability,
            currentPayout,
            hotCacheIsOtc);

        return new ExecutionOutcome(
            currentLivePrice,
            isGoldenSetup,
            isSubminute,
            isS5,
            isDirectional,
            isCbHalted,
            isExhaustedOnS5,
            htfAligned,
            isCooldownActive
        );
    }

    #endregion

    #region Pipeline Stage 6: Console Trace Logging

    private static void LogPipelineTrace(
        string traceId,
        string cleanAsset,
        string timeframe,
        List<string> traceLines,
        ConsensusDecision consensus,
        long elapsedMs)
    {
        var sbTrace = new System.Text.StringBuilder();
        sbTrace.AppendLine("=================================================");
        sbTrace.AppendLine($"[PIPELINE TRACE: {traceId}] Запрос сигнала: {cleanAsset} {timeframe}");
        foreach (var line in traceLines) {
            sbTrace.AppendLine(line);
        }
        sbTrace.AppendLine("-------------------------------------------------");
        sbTrace.AppendLine($"ИТОГ: Время: {elapsedMs}ms | Результат: {consensus.FinalDirection} {consensus.Probability}%");
        sbTrace.AppendLine("=================================================");
        Console.WriteLine(sbTrace.ToString());
    }

    #endregion

    #region Pipeline Stage 7: Assemble Response DTO

    private static string ResolveMarketSession(bool isForex, bool isAssetOpen, bool isOtcFeed, DateTime utcNow)
    {
        if (!isForex) return "КРИПТО (24/7)";
        if (!isAssetOpen) return "Рынок закрыт";

        DayOfWeek dow = utcNow.DayOfWeek;
        int h = utcNow.Hour;
        bool isWeekendFxClosed = dow == DayOfWeek.Saturday
            || (dow == DayOfWeek.Sunday && h < 21)
            || (dow == DayOfWeek.Friday && h >= 22);

        if (isOtcFeed || isWeekendFxClosed) return "Внебиржевая (OTC)";

        if (h >= 21 || h < 1) return "Ночь (Тихий рынок)";
        if (h < 7) return "Азия (Пила)";
        if (h < 12) return "Лондон (Начало)";
        if (h < 17) return "Нью-Йорк (Объемы)";
        return "Нью-Йорк (Вечер)";
    }

    internal static (string Session, string Phase, string Entropy, bool IsHighChaos) EvaluateMarketWeather(
        bool isForex,
        bool isSubminute,
        bool isAssetOpen,
        bool isOtcFeed,
        DateTime utcNow,
        string velocityRegime,
        double velocityBpsPerBar,
        double mainAdx,
        double taScore,
        double rsiVal,
        bool bbSqueeze,
        bool isRiskBlocked,
        string gatekeeperReason,
        SubminuteNoiseGatekeeper.NoiseAuditResult noiseAudit,
        double atrBps,
        ReadOnlySpan<MiniAppController.OhlcCandle> closedCandles)
    {
        string session = ResolveMarketSession(isForex, isAssetOpen, isOtcFeed, utcNow);

        double er = 0.5;
        double netMoveBps = 0.0;
        int erSpan = Math.Min(14, closedCandles.Length - 1);
        if (erSpan >= 4)
        {
            int startIdx = closedCandles.Length - 1 - erSpan;
            double pathSum = 0.0;
            for (int i = startIdx + 1; i < closedCandles.Length; i++)
            {
                pathSum += Math.Abs(closedCandles[i].Close - closedCandles[i - 1].Close);
            }
            double pStart = closedCandles[startIdx].Close;
            double pEnd = closedCandles[^1].Close;
            double netMove = Math.Abs(pEnd - pStart);
            er = pathSum > 1e-12 ? Math.Clamp(netMove / pathSum, 0.0, 1.0) : 0.0;
            if (pStart > 0)
            {
                netMoveBps = ((pEnd - pStart) / pStart) * 10000.0;
            }
        }

        double vel = Math.Abs(velocityBpsPerBar);
        double effectiveAtrBps = Math.Max(atrBps, noiseAudit.LocalAtrBps);
        double noiseFloorBps = Math.Max(0.5, noiseAudit.NoiseFloorBps);
        double deadVel = isSubminute ? 0.12 : 0.25;
        double deadAtrBps = isSubminute ? 0.45 : 1.2;
        double chaosVel = Math.Max(noiseFloorBps * 4.5, isSubminute ? 4.5 : 8.0);

        bool isGatekeeperDead = isRiskBlocked && gatekeeperReason.Contains("застоя", StringComparison.OrdinalIgnoreCase);
        bool isDead = isGatekeeperDead || (vel < deadVel && effectiveAtrBps < deadAtrBps && mainAdx < 18.0);

        bool isGatekeeperSpike = isRiskBlocked &&
            (gatekeeperReason.Contains("Сквиз", StringComparison.OrdinalIgnoreCase) ||
             gatekeeperReason.Contains("Flash", StringComparison.OrdinalIgnoreCase));
        bool isNoiseSpike = noiseAudit.RegimeDescription.Contains("спайк", StringComparison.OrdinalIgnoreCase);
        bool isWhipsawChaos = er <= 0.16 && effectiveAtrBps >= noiseFloorBps * 1.8 && Math.Abs(noiseAudit.ZScore) >= 1.8;
        bool isExtremeVelChaos = vel >= chaosVel * (er >= 0.65 ? 1.5 : 1.0);
        bool isHighChaos = isGatekeeperSpike || isNoiseSpike || isWhipsawChaos || isExtremeVelChaos;

        bool isSubNoise = !isDead && !isHighChaos &&
            ((isSubminute && !noiseAudit.IsTradeableImpulse && effectiveAtrBps < noiseFloorBps) ||
             (er < 0.18 && mainAdx < 17.0));

        string entropy = isDead
            ? "Мертвый рынок"
            : isHighChaos
                ? "ВЫСОКАЯ (Хаос / Опасно!)"
                : isSubNoise
                    ? "Повышенная (Шум)"
                    : "В норме (Безопасно)";

        string phase;
        if (isDead)
        {
            phase = "Боковик (Штиль)";
        }
        else if (isHighChaos && er <= 0.25 && Math.Abs(taScore) < 0.35)
        {
            phase = "Боковик (Пила)";
        }
        else if (bbSqueeze && mainAdx < 20.0 && Math.Abs(taScore) < 0.30 && er < 0.35)
        {
            phase = "Сжатие (Ожидание)";
        }
        else if (velocityRegime.Contains("UP", StringComparison.Ordinal))
        {
            phase = (taScore < -0.25 && mainAdx >= 22.0 && netMoveBps < 0)
                ? "Отскок (Коррекция)"
                : (!isSubNoise ? "Бычий импульс" : "Боковик (Пила)");
        }
        else if (velocityRegime.Contains("DOWN", StringComparison.Ordinal))
        {
            phase = (taScore > 0.25 && mainAdx >= 22.0 && netMoveBps > 0)
                ? "Откат (Коррекция)"
                : (!isSubNoise ? "Медвежий импульс" : "Боковик (Пила)");
        }
        else if (mainAdx >= 22.0 && (Math.Abs(taScore) >= 0.35 || (er >= 0.45 && Math.Abs(netMoveBps) >= Math.Max(effectiveAtrBps, 0.5) * 2.0)))
        {
            bool isBullTrend = Math.Abs(taScore) >= 0.20 ? taScore > 0 : netMoveBps >= 0;
            phase = isBullTrend ? "Бычий тренд" : "Медвежий тренд";
        }
        else if (velocityRegime == "DECELERATING")
        {
            phase = "Замедление (Коррекция)";
        }
        else if (isSubminute && (noiseAudit.IsExtremeOverbought || (rsiVal >= 66.0 && mainAdx < 28.0)))
        {
            phase = "Перекупленность (Сброс)";
        }
        else if (isSubminute && (noiseAudit.IsExtremeOversold || (rsiVal <= 34.0 && mainAdx < 28.0)))
        {
            phase = "Перепроданность (Отскок)";
        }
        else if (!isSubminute && rsiVal >= 64.0)
        {
            phase = (rsiVal >= 72.0 && er < 0.30) ? "Перекупленность (Сброс)" : "Бычий тренд (Пологий)";
        }
        else if (!isSubminute && rsiVal <= 36.0)
        {
            phase = (rsiVal <= 28.0 && er < 0.30) ? "Перепроданность (Отскок)" : "Медвежий тренд (Пологий)";
        }
        else if (isSubNoise || (er < 0.18 && mainAdx < 18.0 && Math.Abs(taScore) < 0.20))
        {
            phase = (er < 0.18 && effectiveAtrBps >= noiseFloorBps) ? "Боковик (Пила)" : "Истинный Флэт";
        }
        else if (taScore >= 0.18 || (rsiVal >= 54.0 && taScore > -0.05))
        {
            phase = "Умеренный рост";
        }
        else if (taScore <= -0.18 || (rsiVal <= 46.0 && taScore < 0.05))
        {
            phase = "Умеренное падение";
        }
        else
        {
            phase = "Истинный Флэт";
        }

        return (session, phase, entropy, isHighChaos);
    }

    private async Task<AnalysisResponseDto> BuildResponseDtoAsync(
        PreparedCandleData prep,
        string timeframe,
        SensorsAndFeatures sensors,
        NeuralBrainOutcome ml,
        MatrixConsensusOutcome cm,
        ExecutionOutcome exec)
    {
        var stats = await SignalTracker.GetOverallStatsAsync();
        var assetStats = await SignalTracker.GetStatsAsync(prep.CleanAsset, timeframe);

        DateTime weatherUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        bool isOtcFeed = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.IsCurrentlyOtc(prep.CleanAsset);
        bool isAssetOpen = !PriceFeed.UsePocketOption || PocketOptionWebSocketStream.IsAssetOpen(prep.CleanAsset);
        double atrBps = prep.CurrentLivePrice > 0 ? (sensors.MainAtr / prep.CurrentLivePrice) * 10000.0 : cm.NoiseAudit.LocalAtrBps;

        var (uiMarketSession, uiMarketPhase, uiMarketEntropy, _) = EvaluateMarketWeather(
            prep.IsForex,
            exec.IsSubminute,
            isAssetOpen,
            isOtcFeed,
            weatherUtc,
            sensors.State.VelocityRegime ?? "",
            sensors.State.VelocityBpsPerSec,
            sensors.MainAdx,
            sensors.TaResult.score,
            sensors.TaResult.rsiVal,
            sensors.BbSqueeze,
            sensors.IsRiskBlocked,
            sensors.Gatekeeper.Reason ?? "",
            cm.NoiseAudit,
            atrBps,
            prep.ClosedCandles);

        string uiSmcDirection = 
            (cm.SmcSignal.SweepDirection ?? "").Contains("BULLISH") ? "BUY" : 
            (cm.SmcSignal.SweepDirection ?? "").Contains("BEARISH") ? "PUT" : 
            (cm.SmcSignal.BosDirection ?? "").Contains("BULLISH") ? "BUY" : 
            (cm.SmcSignal.BosDirection ?? "").Contains("BEARISH") ? "PUT" : 
            (cm.SmcSignal.OrderBlockType ?? "").Contains("BULLISH") ? "BUY" : 
            (cm.SmcSignal.OrderBlockType ?? "").Contains("BEARISH") ? "PUT" : 
            (cm.SmcSignal.FvgType ?? "").Contains("BULLISH") ? "BUY" : 
            (cm.SmcSignal.FvgType ?? "").Contains("BEARISH") ? "PUT" : 
            "NEUTRAL";
        int uiSmcConfidence = uiSmcDirection == "NEUTRAL" ? 50 : 50 + (int)Math.Clamp(Math.Max(5, Math.Abs(cm.Consensus.SmcScore * 15.0)), 5, 15);

        ValutaMetrics.PredictionsTotal.WithLabels(
            prep.CleanAsset,
            timeframe,
            cm.Consensus.FinalDirection ?? "UNKNOWN",
            ml.Prediction?.ModelVersion ?? "NONE"
        ).Inc();

        double[] chartData = new double[prep.MainPrices.Length];
        for (int i = 0; i < prep.MainPrices.Length; i++)
        {
            chartData[i] = GetSafeLimit(prep.MainPrices[i]);
        }

        int rawCount = prep.RawCandles.Length;
        int ohlcTake = Math.Min(80, rawCount);
        int ohlcStart = rawCount - ohlcTake;
        var chartOhlc = new object[ohlcTake];
        for (int i = 0; i < ohlcTake; i++)
        {
            var c = prep.RawCandles[ohlcStart + i];
            chartOhlc[i] = new
            {
                o = Math.Round(GetSafeLimit(c.Open), 8),
                h = Math.Round(GetSafeLimit(c.High), 8),
                l = Math.Round(GetSafeLimit(c.Low), 8),
                c = Math.Round(GetSafeLimit(c.Close), 8),
                v = Math.Round(GetSafeLimit(c.Volume), 2)
            };
        }

        return new AnalysisResponseDto
        {
            tfConflict = cm.ConflictPenalty < 1.0,
            uiMarketSession = uiMarketSession,
            uiMarketPhase = uiMarketPhase,
            uiMarketEntropy = uiMarketEntropy,
            direction = sensors.IsRiskBlocked ? "NEUTRAL" : (cm.Consensus.FinalDirection is "BUY" or "PUT" ? cm.Consensus.FinalDirection : (prep.ClosedCandles.Length > 0 && prep.ClosedCandles[^1].Close >= prep.ClosedCandles[^1].Open ? "BUY" : "PUT")),
            probability = sensors.IsRiskBlocked ? 0 : Math.Clamp(cm.Consensus.Probability > 50 ? cm.Consensus.Probability : 51, 51, 92),
            duration = cm.Timeout.TimeoutText,
            expiryCandles = cm.Timeout.TimeoutCandles,
            adaptiveReasoning = cm.Consensus.CombinedReasoningText ?? string.Empty,
            taDirection = cm.Consensus.TaScore > 0.02 ? "BUY" : cm.Consensus.TaScore < -0.02 ? "PUT" : "NEUTRAL",
            taConfidence = 50 + (int)Math.Clamp(Math.Abs(cm.Consensus.TaScore * 15.0), 0, 15),
            ofDirection = "NEUTRAL",
            ofConfidence = 0,
            smcDirection = uiSmcDirection,
            smcConfidence = uiSmcConfidence,
            lgbmDirection = cm.MlSignal.Direction,
            lgbmConfidence = (int)Math.Clamp(Math.Round(S(cm.MlSignal.Confidence, 0.5) * 100), 50, 99),
            winRateOverall = stats.WinRate,
            winRateAsset = assetStats.WinRate,
            signalsVerifiedAsset = assetStats.Verified,
            rsi = Math.Round(GetSafeLimit(sensors.TaResult.rsiVal), 1),
            ema = Math.Round(GetSafeLimit(sensors.TaResult.hmaVal), prep.IsForex ? 5 : 2),
            volumeStrength = Math.Round(GetSafeLimit(sensors.TaResult.volStrengthVal), 2),
            atr = Math.Round(GetSafeLimit(sensors.MainAtr), prep.IsForex ? 5 : 2),
            chartData = chartData,
            chartOhlc = chartOhlc,
            goldenSetup = exec.IsGoldenSetup,
            confluenceLabel = cm.MtfResult.ConfluenceLabel,
            confluenceRatio = cm.MtfResult.ConfluenceRatio,
            lgbmModelVersion = ml.Prediction?.ModelVersion ?? "offline"
        };
    }

    #endregion
}
