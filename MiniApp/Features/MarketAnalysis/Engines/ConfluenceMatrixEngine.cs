using System;
using System.Buffers;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;

namespace ValutaBot.MiniApp;

public record ConfluenceMatrixResult(
    double ConfluenceRatio,
    bool IsGoldenSetup,
    int ProbabilityBoost,
    string ConfluenceLabel,
    string SummaryReasoning,
    Dictionary<string, string> TimeframeDirections,
    string DominantDirection     // "BUY" | "PUT" | "NEUTRAL"
);

public class ConfluenceMatrixEngine(
    MarketDataFetcher fetcher,
    IMarketAnalyzer marketAnalyzer,
    IAutoCalibrationEngine? autoCalib = null) : IConfluenceMatrixEngine
{
    private MiniAppController.OhlcCandle[] StripUnclosedCandle(MiniAppController.OhlcCandle[] candles, string tf)
    {
        if (candles == null || candles.Length == 0) return Array.Empty<MiniAppController.OhlcCandle>();
        int intervalSecs = fetcher.TimeframeSeconds(tf);
        DateTime refNow = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        // Синхронизация допуска 250мс с Orchestrator для компенсации джиттера таймштампа тиков
        bool isLastClosed = intervalSecs > 0 && candles[^1].Timestamp.AddSeconds(intervalSecs) <= refNow.AddMilliseconds(250);
        if (isLastClosed) return candles;
        if (candles.Length == 1) return Array.Empty<MiniAppController.OhlcCandle>();
        var trimmed = new MiniAppController.OhlcCandle[candles.Length - 1];
        Array.Copy(candles, 0, trimmed, 0, candles.Length - 1);
        return trimmed;
    }

    private async Task<ConfluenceMatrixResult> Evaluate4DMatrixFetchAsync(
        string asset,
        string primaryTimeframe,
        bool isForex = false,
        string? binanceSymbol = null)
    {
        var (microTf, primaryTf, macroTf) = Resolve3DTimeframes(primaryTimeframe);

        try
        {
            var microTask   = fetcher.FetchOhlcWithFallbackAsync(binanceSymbol, microTf,   asset, 40);
            var primaryTask = fetcher.FetchOhlcWithFallbackAsync(binanceSymbol, primaryTf, asset, 40);
            var macroTask   = fetcher.FetchOhlcWithFallbackAsync(binanceSymbol, macroTf,   asset, 40);

            await Task.WhenAll(microTask, primaryTask, macroTask);

            var microCandles   = await microTask;
            var primaryCandles = await primaryTask;
            var macroCandles   = await macroTask;
            
            // Drop unclosed candles to prevent Train-Serve Skew
            microCandles   = StripUnclosedCandle(microCandles, microTf);
            primaryCandles = StripUnclosedCandle(primaryCandles, primaryTf);
            macroCandles   = StripUnclosedCandle(macroCandles, macroTf);

            string dirMicro   = ScoreDirectionFromCandles(microCandles, microTf, asset);
            string dirPrimary = ScoreDirectionFromCandles(primaryCandles, primaryTf, asset);
            string dirMacro   = ScoreDirectionFromCandles(macroCandles, macroTf, asset);

            var tfDirs = new Dictionary<string, string>
            {
               [microTf.ToUpper()]   = dirMicro,
                [primaryTf.ToUpper()] = dirPrimary,
                [macroTf.ToUpper()]   = dirMacro,
            };

            int buyCount  = (dirMicro == "BUY" ? 1 : 0) + (dirPrimary == "BUY" ? 1 : 0) + (dirMacro == "BUY" ? 1 : 0);
            int putCount  = (dirMicro == "PUT" ? 1 : 0) + (dirPrimary == "PUT" ? 1 : 0) + (dirMacro == "PUT" ? 1 : 0);
            int maxAgree  = Math.Max(buyCount, putCount);

            double confluenceRatio = Math.Round(maxAgree / 3.0, 2);
            string dominantDir     = (maxAgree >= 2 && buyCount != putCount)
                                        ? (buyCount > putCount ? "BUY" : "PUT")
                                        : "NEUTRAL";
            bool isGoldenSetup     = confluenceRatio >= 0.99;

            int boost = confluenceRatio switch
            {
                >= 0.99 => 15,
                >= 0.65 => 7,
                _       => 0
            };

            string label = confluenceRatio switch
            {
                >= 0.99 => "💎 ИДЕАЛЬНЫЙ СИГНАЛ (3 ТФ - 100%)",
                >= 0.65 => "💎 СИЛЬНЫЙ СИГНАЛ (2 ТФ - 67%)",
                _       => "💎 СЛАБЫЙ СИГНАЛ (1 ТФ - 33%)"
            };

            string summary = $"• MTF Alignment ({microTf.ToUpper()}+{primaryTf.ToUpper()}+{macroTf.ToUpper()}): {label}";

            BotLogger.Info($"[MTF Alignment] {asset} | Ratio: {confluenceRatio * 100}% ({maxAgree}/3 {dominantDir}) | Boost: +{boost}% | Golden: {isGoldenSetup}");

            return new ConfluenceMatrixResult(
                ConfluenceRatio:      confluenceRatio,
                IsGoldenSetup:        isGoldenSetup,
                ProbabilityBoost:     boost,
                ConfluenceLabel:      label,
                SummaryReasoning:     summary,
                TimeframeDirections:  tfDirs,
                DominantDirection:    dominantDir
            );
        }
        catch (Exception ex)
        {
            BotLogger.Error($"[MTF Alignment] Error evaluating matrix for {asset}", ex);
            return new ConfluenceMatrixResult(
                ConfluenceRatio: 0.0,
                IsGoldenSetup: false,
                ProbabilityBoost: 0,
                ConfluenceLabel: "💎 MTF Alignment Unavailable",
                SummaryReasoning: "MTF sync failed due to rate limits",
                TimeframeDirections: new Dictionary<string, string>(),
                DominantDirection: "NEUTRAL"
            );
        }
    }

    private static (string micro, string primary, string macro)
    Resolve3DTimeframes(string tf) =>
    tf.ToLower() switch
    {
        "s5"                      => ("s5",  "s10", "m1"),
        "s10"                     => ("s5",  "s10", "m1"),
        "s15"                     => ("s5",  "s15", "m1"),
        "s30"                     => ("s15", "s30", "m1"),
        "m1"                      => ("s30", "m1",  "m5"),
        "m2" or "m3"              => ("m1",  "m3",  "m15"),
        "m5"                      => ("m1",  "m5",  "m15"),
        "m15"                     => ("m5",  "m15", "h1"),
        "m30"                     => ("m15", "m30", "h1"),
        "h1"                      => ("m30", "h1",  "h4"),
        "h4"                      => ("h1",  "h4",  "d1"),
        "d1"                      => ("h4",  "d1",  "w1"),
        _                         => ("s30", "m1",  "m5")
    };

    /// <summary>
    /// Scores directional bias for a single timeframe using the full
    /// TechnicalAnalysisEngine pipeline (HMA, ConnorsRSI, ADX, Volume).
    /// </summary>
    private string ScoreDirectionFromCandles(
        MiniAppController.OhlcCandle[] ohlcCandles,
        ReadOnlySpan<double> prices,
        ReadOnlySpan<double> volumes,
        string tf,
        string asset = "global")
    {
        if (prices.Length < 10 || ohlcCandles == null || ohlcCandles.Length < 10)
        {
            BotLogger.Info($"[MTF Alignment] Not enough real OHLC candles for {tf} ({prices.Length}) — returning NEUTRAL.");
            return "NEUTRAL";
        }

        try
        {
            var (score, _, _, _, _, _) = marketAnalyzer.ScoreTimeframe(
                $"4dmatrix_{asset}_{tf}", tf, prices,
                volumes: volumes,
                candles: ohlcCandles.AsSpan()
            );

            return score > 0.20 ? "BUY" : score < -0.20 ? "PUT" : "NEUTRAL";
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[MTF Alignment] ScoreDirectionFromCandles failed for {tf}: {ex.Message}");
            return "NEUTRAL";
        }
    }

    private string ScoreDirectionFromCandles(
        MiniAppController.OhlcCandle[] ohlcCandles,
        string tf,
        string asset = "global")
    {
        if (ohlcCandles == null || ohlcCandles.Length < 10)
        {
            BotLogger.Info($"[MTF Alignment] Not enough real OHLC candles for {tf} ({ohlcCandles?.Length ?? 0}) — returning NEUTRAL.");
            return "NEUTRAL";
        }

        Span<double> prices = ohlcCandles.Length <= 256 ? stackalloc double[ohlcCandles.Length] : new double[ohlcCandles.Length];
        Span<double> vols   = ohlcCandles.Length <= 256 ? stackalloc double[ohlcCandles.Length] : new double[ohlcCandles.Length];
        for (int i = 0; i < ohlcCandles.Length; i++)
        {
            prices[i] = ohlcCandles[i].Close;
            vols[i]   = ohlcCandles[i].Volume;
        }
        return ScoreDirectionFromCandles(ohlcCandles, prices, vols, tf, asset);
    }

    public async Task<ConfluenceMatrixResult> Evaluate4DMatrixAsync(
        string asset,
        string primaryTimeframe,
        bool isForex = false,
        string? binanceSymbol = null,
        MiniAppController.OhlcCandle[]? currentCandles = null,
        double[]? currentPrices = null,
        double[]? currentVolumes = null,
        MiniAppController.OhlcCandle[]? higherCandles = null,
        double[]? higherPrices = null,
        double[]? higherVolumes = null)
    {
        if (currentCandles == null || currentPrices == null ||
            currentCandles.Length < 10 || currentPrices.Length < 10 ||
            higherCandles == null || higherPrices == null ||
            higherCandles.Length < 10 || higherPrices.Length < 10)
        {
            BotLogger.Info($"[MTF Alignment] Pre-loaded candles missing or too short for {asset}/{primaryTimeframe} — falling back to 3-fetch mode.");
            return await Evaluate4DMatrixFetchAsync(asset, primaryTimeframe, isForex, binanceSymbol);
        }

        var (microTf, primaryTf, macroTf) = Resolve3DTimeframes(primaryTimeframe);
        string currentTf = primaryTimeframe.ToLower();
        string hTf = fetcher.HigherTf(currentTf)?.ToLower() ?? "";

        try
        {
            async Task<string> FetchAndScoreAsync(string targetTf)
            {
                var candlesRaw = await fetcher.FetchOhlcWithFallbackAsync(binanceSymbol, targetTf, asset, 50);
                candlesRaw = StripUnclosedCandle(candlesRaw, targetTf);
                return ScoreDirectionFromCandles(candlesRaw, targetTf, asset);
            }

            Task<string> GetTfTask(string targetTf)
            {
                if (targetTf == currentTf)
                    return Task.FromResult(ScoreDirectionFromCandles(currentCandles, currentPrices, currentVolumes ?? Array.Empty<double>(), targetTf, asset));
                if (targetTf == hTf)
                    return Task.FromResult(ScoreDirectionFromCandles(higherCandles, higherPrices, higherVolumes ?? Array.Empty<double>(), targetTf, asset));
                return FetchAndScoreAsync(targetTf);
            }

            var microTask = GetTfTask(microTf);
            var primaryTask = GetTfTask(primaryTf);
            var macroTask = GetTfTask(macroTf);

            await Task.WhenAll(microTask, primaryTask, macroTask);

            string dirMicro = await microTask;
            string dirPrimary = await primaryTask;
            string dirMacro = await macroTask;

            var tfDirs = new Dictionary<string, string>
            {
                [microTf.ToUpper()]   = dirMicro,
                [primaryTf.ToUpper()] = dirPrimary,
                [macroTf.ToUpper()]   = dirMacro,
            };

            int buyCount  = (dirMicro == "BUY" ? 1 : 0) + (dirPrimary == "BUY" ? 1 : 0) + (dirMacro == "BUY" ? 1 : 0);
            int putCount  = (dirMicro == "PUT" ? 1 : 0) + (dirPrimary == "PUT" ? 1 : 0) + (dirMacro == "PUT" ? 1 : 0);
            int maxAgree  = Math.Max(buyCount, putCount);

            double confluenceRatio = Math.Round(maxAgree / 3.0, 2);
            string dominantDir     = (maxAgree >= 2 && buyCount != putCount)
                                        ? (buyCount > putCount ? "BUY" : "PUT")
                                        : "NEUTRAL";
            bool isGoldenSetup     = confluenceRatio >= 0.99;

            int boost = confluenceRatio switch
            {
                >= 0.99 => 15,
                >= 0.65 => 7,
                _       => 0
            };

            string label = confluenceRatio switch
            {
                >= 0.99 => "💎 ИДЕАЛЬНЫЙ СИГНАЛ (3 ТФ - 100%)",
                >= 0.65 => "💎 СИЛЬНЫЙ СИГНАЛ (2 ТФ - 67%)",
                _       => "💎 СЛАБЫЙ СИГНАЛ (1 ТФ - 33%)"
            };

            string summary = $"• MTF Alignment ({microTf.ToUpper()}+{primaryTf.ToUpper()}+{macroTf.ToUpper()}): {label} [1-fetch smart]";

            BotLogger.Info($"[MTF Alignment] {asset}/{primaryTimeframe} | Ratio: {confluenceRatio * 100}% ({maxAgree}/3 {dominantDir}) | Boost: +{boost}% | Golden: {isGoldenSetup} | Smart 1-fetch");

            return new ConfluenceMatrixResult(
                ConfluenceRatio:      confluenceRatio,
                IsGoldenSetup:        isGoldenSetup,
                ProbabilityBoost:     boost,
                ConfluenceLabel:      label,
                SummaryReasoning:     summary,
                TimeframeDirections:  tfDirs,
                DominantDirection:    dominantDir
            );
        }
        catch (Exception ex)
        {
            BotLogger.Error($"[MTF Alignment] Error in 1-fetch mode for {asset}", ex);
            return await Evaluate4DMatrixFetchAsync(asset, primaryTimeframe, isForex, binanceSymbol);
        }
    }

    // Unified Matrix Evaluation
    
    public Task<ConsensusDecision> EvaluateMatrixAsync(
        string asset,
        string timeframe,
        bool isSubMinute,
        double conflictPenalty,
        TaSignal taSignal,
        SmcSignal smcSignal,
        OrderflowSignal ofSignal,
        MlSignal mlSignal,
        StateSignal stateSignal,
        ConfluenceMatrixResult mtfResult,
        int consecutiveLosses = 0,
        double volRatio = 1.0,
        ValutaBot.MiniApp.Features.MarketAnalysis.SubminuteNoiseGatekeeper.NoiseAuditResult? noiseAudit = null,
        double crowdSentiment = 50.0)
    {
        return EvaluateMatrixInternalAsync(asset, timeframe, isSubMinute, conflictPenalty, taSignal, smcSignal, mlSignal, stateSignal, mtfResult, consecutiveLosses, volRatio, noiseAudit, ofSignal, crowdSentiment);
    }

    public Task<ConsensusDecision> EvaluateMatrixAsync(
        string asset,
        string timeframe,
        bool isSubMinute,
        double conflictPenalty,
        TaSignal taSignal,
        SmcSignal smcSignal,
        MlSignal mlSignal,
        StateSignal stateSignal,
        ConfluenceMatrixResult mtfResult,
        int consecutiveLosses = 0,
        double volRatio = 1.0,
        ValutaBot.MiniApp.Features.MarketAnalysis.SubminuteNoiseGatekeeper.NoiseAuditResult? noiseAudit = null,
        double crowdSentiment = 50.0)
    {
        return EvaluateMatrixInternalAsync(asset, timeframe, isSubMinute, conflictPenalty, taSignal, smcSignal, mlSignal, stateSignal, mtfResult, consecutiveLosses, volRatio, noiseAudit, null, crowdSentiment);
    }

    public Task<ConsensusDecision> EvaluateMatrixAsync(
        string asset,
        string timeframe,
        bool isSubMinute,
        double conflictPenalty,
        TaSignal taSignal,
        SmcSignal smcSignal,
        MlSignal mlSignal,
        StateSignal stateSignal,
        ConfluenceMatrixResult mtfResult,
        int consecutiveLosses,
        double volRatio,
        ValutaBot.MiniApp.Features.MarketAnalysis.SubminuteNoiseGatekeeper.NoiseAuditResult? noiseAudit,
        double crowdSentiment,
        MatrixMicroContext? microContext)
    {
        return EvaluateMatrixInternalAsync(asset, timeframe, isSubMinute, conflictPenalty, taSignal, smcSignal, mlSignal, stateSignal, mtfResult, consecutiveLosses, volRatio, noiseAudit, null, crowdSentiment, microContext);
    }

    private Task<ConsensusDecision> EvaluateMatrixInternalAsync(
        string asset,
        string timeframe,
        bool isSubMinute,
        double conflictPenalty,
        TaSignal taSignal,
        SmcSignal smcSignal,
        MlSignal mlSignal,
        StateSignal stateSignal,
        ConfluenceMatrixResult mtfResult,
        int consecutiveLosses = 0,
        double volRatio = 1.0,
        ValutaBot.MiniApp.Features.MarketAnalysis.SubminuteNoiseGatekeeper.NoiseAuditResult? noiseAudit = null,
        OrderflowSignal? ofSignal = null,
        double crowdSentiment = 50.0,
        MatrixMicroContext? microContext = null)
    {
        // Zero-allocation synchronous decision tree
        double taScore = taSignal.Score;
        if (double.IsNaN(taScore) || double.IsInfinity(taScore))
        {
            taScore = 0.0;
        }

        // Continuous State (Savitzky-Golay 1st/2nd derivatives + Kalman state contribution)
        double ofScore = (stateSignal != null && double.IsFinite(stateSignal.MomentumContribution))
            ? Math.Clamp(stateSignal.MomentumContribution, -1.0, 1.0)
            : 0.0;

        double smcScore = 0;
        if ((smcSignal.BosDirection ?? "").Contains("BULLISH")) smcScore += 0.5;
        if ((smcSignal.BosDirection ?? "").Contains("BEARISH")) smcScore -= 0.5;
        if ((smcSignal.SweepDirection ?? "").Contains("BULLISH")) smcScore += 0.5;
        if ((smcSignal.SweepDirection ?? "").Contains("BEARISH")) smcScore -= 0.5;
        if ((smcSignal.OrderBlockType ?? "").Contains("BULLISH")) smcScore += 0.25;
        if ((smcSignal.OrderBlockType ?? "").Contains("BEARISH")) smcScore -= 0.25;
        if ((smcSignal.FvgType ?? "").Contains("BULLISH")) smcScore += 0.25;
        if ((smcSignal.FvgType ?? "").Contains("BEARISH")) smcScore -= 0.25;
        smcScore = Math.Clamp(smcScore, -1.0, 1.0);

        bool isNeuralBrain = !string.IsNullOrEmpty(mlSignal.ModelVersion) &&
                             (mlSignal.ModelVersion.Contains("patch_tst", StringComparison.OrdinalIgnoreCase) ||
                              mlSignal.ModelVersion.Contains("seq_brain", StringComparison.OrdinalIgnoreCase) ||
                              mlSignal.ModelVersion.Contains("dual_stream", StringComparison.OrdinalIgnoreCase) ||
                              mlSignal.ModelVersion.Contains("neural", StringComparison.OrdinalIgnoreCase));

        bool isMlExplicitHold = (isNeuralBrain && mlSignal != null && mlSignal.Direction is "HOLD" or "NEUTRAL")
                             || (mlSignal != null && mlSignal.Direction == "HOLD");

        // Properly signed P(BUY) in [0, 1]: > 0.5 for BUY, < 0.5 for PUT
        double rawProb;
        if (isMlExplicitHold)
        {
            rawProb = 0.5;
        }
        else if (mlSignal != null && mlSignal.RawConfidence.HasValue && double.IsFinite(mlSignal.RawConfidence.Value))
        {
            rawProb = Math.Clamp(mlSignal.RawConfidence.Value, 0.01, 0.99);
        }
        else
        {
            double conf = (mlSignal != null && double.IsFinite(mlSignal.Confidence)) ? mlSignal.Confidence : 0.5;
            double directionalConf = Math.Clamp(conf, 0.5, 0.99);
            rawProb = mlSignal?.Direction == "BUY" ? directionalConf : (mlSignal?.Direction == "PUT" ? (1.0 - directionalConf) : 0.5);
        }

        double mlScore = isMlExplicitHold ? 0.0 : (rawProb - 0.5) * 2.0; // Smooth signed scaling [-1.0, +1.0] (+ for BUY, - for PUT)
        if (!double.IsFinite(mlScore)) mlScore = 0.0;

        // ══════════════════════════════════════════════════════════════════════════
        // TWO-STAGE HURDLE ARCHITECTURE
        // ══════════════════════════════════════════════════════════════════════════
        double normTa  = Math.Clamp(taScore, -1.0, 1.0);
        double normSmc = Math.Clamp(smcScore, -1.0, 1.0);
        double normMl  = isMlExplicitHold ? 0.0 : Math.Clamp(mlScore, -1.0, 1.0);

        var safetyNotes = new List<string>();
        string finalDir;
        int finalProbPct;

        const int S5ProbabilityCeiling = 65;
        const int S5QuantProbabilityCeiling = 75;
        const int S5MetaCalibratedCeiling = 78;
        bool isS5 = timeframe.Equals("s5", StringComparison.OrdinalIgnoreCase);
        bool hasMlVerdict = mlSignal != null && mlSignal.Direction is "BUY" or "PUT";

        // D-2 fix: проверка отсутствия направленного MTF-консенсуса (пустой словарь/null или все TF == NEUTRAL при отсутствии DominantDirection).
        bool hasMtfDirection = false;
        if (mtfResult?.TimeframeDirections != null)
        {
            foreach (var d in mtfResult.TimeframeDirections.Values)
            {
                if (d is "BUY" or "PUT")
                {
                    hasMtfDirection = true;
                    break;
                }
            }
        }
        bool mtfBlind = mtfResult == null ||
                        (mtfResult.DominantDirection is not ("BUY" or "PUT") && !hasMtfDirection);

        int mlLiveLosses = Math.Max(consecutiveLosses, Math.Max(autoCalib?.GetConsecutiveLosses("NeuralBrain", asset, timeframe) ?? 0, autoCalib?.GetConsecutiveLosses("LIGHTGBM", asset, timeframe) ?? 0));
        bool isQuantSubminute = isNeuralBrain && mlSignal!.ModelVersion!.StartsWith("neural_quant", StringComparison.OrdinalIgnoreCase);
        bool isMetaCalibrated = mlSignal?.MetaCalibrated == true;
        int s5Ceiling = isQuantSubminute
            ? (isMetaCalibrated ? S5MetaCalibratedCeiling : S5QuantProbabilityCeiling)
            : S5ProbabilityCeiling;
        int probCeiling = 100; // жёсткий потолок вероятности, применяется после всех стадий

        if (isS5)
        {
            probCeiling = Math.Min(probCeiling, s5Ceiling);
        }

        int ApplyRiskDampeners(int p, bool emitNotes)
        {
            // Calibrated neural_quant outputs are already OOF-calibrated; subtracting -3%/-6% here
            // drops signals below the entry hurdle permanently because SHADOW wins never reset _consecutiveLosses.
            if (!isQuantSubminute)
            {
                if (mlLiveLosses >= 3)
                {
                    p = Math.Max(50, p - 6);
                    if (emitNotes) safetyNotes.Add($"⚠️ Circuit Breaker: {mlLiveLosses} убытка подряд на {asset}/{timeframe} (-6% уверенности)");
                }
                else if (mlLiveLosses == 2)
                {
                    p = Math.Max(50, p - 3);
                    if (emitNotes) safetyNotes.Add($"⚠️ Осторожность: 2 убытка подряд на {asset}/{timeframe} (-3% уверенности)");
                }
            }

            if (conflictPenalty < 1.0)
            {
                p = Math.Max(50, (int)Math.Round(p * conflictPenalty));
                if (emitNotes) safetyNotes.Add("⚠️ MTF Conflict: Противоречие со старшим таймфреймом");
            }
            return p;
        }

        if (hasMlVerdict)
        {
            // Pure Neural Decision
            finalDir = mlSignal!.Direction;
            double neuralConf = (mlSignal.Confidence > 0 && !double.IsNaN(mlSignal.Confidence) && !double.IsInfinity(mlSignal.Confidence))
                ? Math.Clamp(mlSignal.Confidence, 0.50, 0.99)
                : 0.50;
            // For MetaCalibrated neural_quant, floor instead of round so borderline [64.50%, 65.00%)
            // (21-day roll +2s EV = -4.68%) does not round UP into the >=65% high-conviction bucket.
            finalProbPct = (isQuantSubminute && isMetaCalibrated)
                ? (int)Math.Clamp(Math.Floor(neuralConf * 100.0 + 1e-9), 50, 92)
                : (int)Math.Clamp(Math.Round(neuralConf * 100.0), 50, 92);

            // S5 Micro-Timeframe Noise Calibration
            if (isS5)
            {
                finalProbPct = Math.Min(s5Ceiling, finalProbPct);
            }

            finalProbPct = ApplyRiskDampeners(finalProbPct, emitNotes: true);
        }
        else if (isMlExplicitHold)
        {
            // Neural Brain explicitly commanded HOLD: keep neutral
            finalDir = "NEUTRAL";
            finalProbPct = 50;
            probCeiling = 50;
            safetyNotes.Add($"ℹ️ Neural Brain ({mlSignal!.ModelVersion}): HOLD (flat market, entry blocked)");
        }
        else
        {
            // Fallback (если ML временно недоступен или выдал NEUTRAL)
            // Архитектурный инвариант: при пустом стакане, нулевых тиках или |taScore| <= 0.15 — используем Компас Макро-Тренда
            if (double.IsNaN(taScore) || double.IsInfinity(taScore) || Math.Abs(taScore) <= 0.15)
            {
                string macroDir = "NEUTRAL";
                if (mtfResult != null)
                {
                    if (mtfResult.DominantDirection is "BUY" or "PUT")
                        macroDir = mtfResult.DominantDirection;
                    else if (mtfResult.TimeframeDirections != null)
                    {
                        string[] priorityTfs = new[] { "D1", "H4", "H1", "M30", "M15", "M5", "M3", "M2", "M1", "S30", "S15", "S10", "S5" };
                        foreach (var tfKey in priorityTfs)
                        {
                            if (mtfResult.TimeframeDirections.TryGetValue(tfKey, out var d) && d is "BUY" or "PUT")
                            {
                                macroDir = d;
                                break;
                            }
                        }
                    }
                }

                if (macroDir is "BUY" or "PUT")
                {
                    finalDir = macroDir;
                    int baseMacroProb = isSubMinute ? 52 : 55;
                    finalProbPct = ApplyRiskDampeners(baseMacroProb, emitNotes: true);
                    probCeiling = Math.Min(probCeiling, isSubMinute ? 54 : 58);
                    safetyNotes.Add($"🧭 Компас Макро-Тренда ({macroDir}): Базовое направление зафиксировано по старшему ТФ при слабом локальном импульсе (|TA| <= 0.15)");
                }
                else
                {
                    finalDir = "NEUTRAL";
                    finalProbPct = 50;
                    probCeiling = 50;
                    safetyNotes.Add("ℹ️ Консенсус нейтрален: |TA score| <= 0.15 (Нейтральный рынок, BUY-байас исключен)");
                }
            }
            else
            {
                finalDir = taScore > 0 ? "BUY" : "PUT";
                double taMultiplier = isSubMinute ? 0.25 : 0.32;
                int baseTaProb = isSubMinute ? 50 : 52;
                finalProbPct = (int)Math.Clamp(Math.Round(baseTaProb + Math.Abs(taScore) * taMultiplier * 100.0), 52, 92);
                if (mtfResult?.DominantDirection == finalDir)
                {
                    finalProbPct = Math.Min(65, finalProbPct + 2);
                }
                if (isS5)
                {
                    finalProbPct = Math.Min(S5ProbabilityCeiling, finalProbPct);
                }
                finalProbPct = ApplyRiskDampeners(finalProbPct, emitNotes: true);
                safetyNotes.Add("ℹ️ Резервный режим: ML сигнал нейтрален или на калибровке (Fallback Engine)");
                if (mtfBlind && isSubMinute)
                {
                    finalProbPct = Math.Min(finalProbPct, 54);
                    probCeiling = Math.Min(probCeiling, 54);
                    safetyNotes.Add("⚠️ MTF без направления (нет данных/все ТФ NEUTRAL): уверенность ограничена 54%");
                }
            }
        }

        // ══════════════════════════════════════════════════════════════════════════
        // STAGE 1.5: UNIVERSAL MICRO-TIMING, TICK-STORM, BOS & MACRO DXY REASONING
        // ══════════════════════════════════════════════════════════════════════════
        if (hasMlVerdict && isQuantSubminute && isMetaCalibrated)
        {
            // Confidence 2.0: MetaCalibrator already fused subsecond micro-timing, DXY basket,
            // ADX/entropy regime, and session into a smooth OOS-calibrated probability.
            // Skip duplicate hand-tuned C# caps/penalties to preserve strict monotonicity.
            safetyNotes.Add("🎯 Confidence 2.0 (MetaCalibrator): вероятность откалибрована по фазе рынка и субсекундному таймингу");

            if (microContext?.CusumRegimeAlarm == true && finalProbPct > CusumRegimeGuard.AlarmMaxProbabilityPct)
            {
                finalProbPct = CusumRegimeGuard.AlarmMaxProbabilityPct;
                probCeiling = Math.Min(probCeiling, CusumRegimeGuard.AlarmMaxProbabilityPct);
                safetyNotes.Add($"🛡️ CUSUM Regime Guard (5m): зафиксирован кратковременный сдвиг режима FX, уверенность ограничена {CusumRegimeGuard.AlarmMaxProbabilityPct}%");
            }
        }
        else if (hasMlVerdict && isQuantSubminute && microContext != null)
        {
            var dtUtc = microContext.UtcNow ?? DateTime.UtcNow;
            var utc = dtUtc.Kind == DateTimeKind.Utc ? dtUtc : dtUtc.ToUniversalTime();
            bool isDaytimeFx = utc.Hour is >= 7 and < 20;
            bool isDaytimeChop = isSubMinute
                && isDaytimeFx
                && double.IsFinite(microContext.PriceEntropy)
                && microContext.PriceEntropy > 0.85
                && taSignal.Adx >= 30.0;

            if (isDaytimeChop)
            {
                int chopCap = ((finalDir == "BUY" && taSignal.Rsi >= 66.0) || (finalDir == "PUT" && taSignal.Rsi <= 34.0)) ? 54 : 56;
                finalProbPct = Math.Min(finalProbPct, chopCap);
                probCeiling = Math.Min(probCeiling, chopCap);
                safetyNotes.Add($"⚠️ Дневной дисперсионный дрейф (Entropy={microContext.PriceEntropy:F2}, ADX={taSignal.Adx:F1}): уверенность ограничена {chopCap}%");
            }

            bool isChoppyTickStorm = microContext.Subsecond is RealtimeTickCollector.SubsecondTickMetrics ssStorm
                && ssStorm.Ticks5s >= 12
                && ssStorm.LastTickAgeMs >= 0.0
                && ssStorm.LastTickAgeMs <= 2000.0
                && Math.Abs(ssStorm.DirPurity5s) < 0.45;
            if (isChoppyTickStorm && microContext.Subsecond is RealtimeTickCollector.SubsecondTickMetrics stormInfo)
            {
                finalProbPct = Math.Min(finalProbPct, 56);
                probCeiling = Math.Min(probCeiling, 56);
                safetyNotes.Add($"⚠️ Шторм тиков без хода ({stormInfo.Ticks5s} тиков/5с, purity={Math.Abs(stormInfo.DirPurity5s):F2}): повышенный риск пилы");
            }

            bool isCounterBos = (finalDir == "BUY" && (smcSignal.BosDirection ?? "").Contains("BEARISH", StringComparison.OrdinalIgnoreCase))
                || (finalDir == "PUT" && (smcSignal.BosDirection ?? "").Contains("BULLISH", StringComparison.OrdinalIgnoreCase));
            if (isCounterBos)
            {
                finalProbPct = Math.Max(50, finalProbPct - 3);
                safetyNotes.Add($"⚠️ Вход против пробоя структуры ({smcSignal.BosDirection}): -3% уверенности");
            }

            string symBase = (asset ?? "").Replace("_OTC", "", StringComparison.OrdinalIgnoreCase)
                .Replace("_PO", "", StringComparison.OrdinalIgnoreCase)
                .Replace("/", "", StringComparison.OrdinalIgnoreCase)
                .ToUpperInvariant();
            double usdSign = symBase.StartsWith("USD", StringComparison.Ordinal) ? 1.0
                : (symBase.EndsWith("USD", StringComparison.Ordinal) ? -1.0 : 0.0);
            if (usdSign != 0.0
                && double.IsFinite(microContext.DxyMomentum1mBps)
                && double.IsFinite(microContext.BasketSync5sScore)
                && Math.Abs(microContext.DxyMomentum1mBps) >= 0.35
                && microContext.BasketSync5sScore >= 0.55)
            {
                double pairDxyMove = microContext.DxyMomentum1mBps * usdSign;
                bool isCounterDxy = (finalDir == "BUY" && pairDxyMove < -0.35)
                    || (finalDir == "PUT" && pairDxyMove > 0.35);
                if (isCounterDxy)
                {
                    finalProbPct = Math.Max(50, finalProbPct - 2);
                    safetyNotes.Add($"⚠️ Контр-тренд корзины USD (DXY={microContext.DxyMomentum1mBps:F2} bps, sync={microContext.BasketSync5sScore:F2}): -2%");
                }
            }

            if (isSubMinute && microContext.Subsecond is { Ticks5s: >= 2 } ss && ss.LastTickAgeMs >= 0.0 && ss.LastTickAgeMs <= 2000.0)
            {
                double dirSign = finalDir == "BUY" ? 1.0 : -1.0;
                double ret15Dir = ss.Ret1_5sBps * dirSign;
                double ret5Dir = ss.Ret5sBps * dirSign;
                string tfNorm = timeframe.ToLowerInvariant();
                double chaseThrBps = tfNorm switch
                {
                    "s5" => 0.02,
                    "s10" => 0.04,
                    "s15" => 0.06,
                    "s30" => 0.12,
                    _ => 0.25
                };

                if (ss.Ticks1_5s > 0 && ret15Dir > chaseThrBps)
                {
                    int chaseCap = ret15Dir >= chaseThrBps * 7.5 ? 51 : 52;
                    finalProbPct = Math.Min(finalProbPct, chaseCap);
                    probCeiling = Math.Min(probCeiling, chaseCap);
                    safetyNotes.Add($"⚠️ Микро-чейз 1.5с (+{ret15Dir:F2} bps в сторону {finalDir}): риск моментального отката после импульса");
                }
                else if (ss.Ticks1_5s == 0 && ret5Dir > chaseThrBps * 4.0)
                {
                    finalProbPct = Math.Min(finalProbPct, 54);
                    probCeiling = Math.Min(probCeiling, 54);
                    safetyNotes.Add($"⚠️ Микро-чейз 5с (+{ret5Dir:F2} bps в сторону {finalDir}): цена уже сместилась до входа");
                }
                else if (!isDaytimeChop
                    && !isChoppyTickStorm
                    && !isCounterBos
                    && tfNorm is "s5" or "s10" or "s15"
                    && finalProbPct is >= 55 and < 63
                    && ss.Ticks1_5s >= 1
                    && ret15Dir <= -0.15
                    && ret5Dir <= -0.10)
                {
                    int lift = ret15Dir <= -0.25 ? 4 : 3;
                    int maxLiftCap = Math.Min(63, s5Ceiling);
                    int lifted = Math.Min(maxLiftCap, finalProbPct + lift);
                    if (lifted > finalProbPct)
                    {
                        finalProbPct = lifted;
                        safetyNotes.Add($"🎯 Снайперский микровход (1.5с/5с откат в сторону входа): +{lift}% -> {finalProbPct}%");
                    }
                }
            }
        }

        // ══════════════════════════════════════════════════════════════════════════
        // STAGE 2: SUBMINUTE NOISE & WICK REJECTION CALIBRATION
        // ══════════════════════════════════════════════════════════════════════════
        bool hasRiskDampener = (!isQuantSubminute && mlLiveLosses >= 2) || (conflictPenalty < 1.0);
        if (noiseAudit.HasValue && finalDir is "BUY" or "PUT" && isSubMinute)
        {
            var na = noiseAudit.Value;
            if (!na.IsTradeableImpulse)
            {
                // Для устаревших моделей калибруем шумовой флэт до 52%.
                // neural_quant_* уже обучены на zero_rng_rate10/tie_rate/atr5 и имеют встроенный tie_hgb-демпфер
                // (живая статистика показала 64.9% WR на таких сигналах, урезанных C# до 52%).
                if (!isQuantSubminute && na.LocalAtrBps < na.NoiseFloorBps && finalProbPct > 52)
                {
                    finalProbPct = 52;
                    probCeiling = Math.Min(probCeiling, 52);
                    safetyNotes.Add($"⚠️ Шумовой флэт: размах свечей ({na.LocalAtrBps:F2} bps) ниже порога шума брокера ({na.NoiseFloorBps:F1} bps). Уверенность ограничена 52%.");
                }
                else if (na.LocalAtrBps >= na.NoiseFloorBps)
                {
                    bool isVolatilitySpike = na.RegimeDescription.Contains("спайк", StringComparison.OrdinalIgnoreCase);
                    if (!isQuantSubminute || isVolatilitySpike)
                    {
                        finalProbPct = Math.Min(finalProbPct, 50);
                        probCeiling = Math.Min(probCeiling, 50);
                        safetyNotes.Add($"⚠️ Ложный пробой / Спайк волатильности: {na.RegimeDescription}. Вход нейтрализован риск-контролем.");
                    }
                }
            }
            else
            {
                // Информационная отметка о тени без +4%/+1% накрутки вероятности (эмпирический WR теней ниже безубытка)
                bool hasWick = (finalDir == "BUY" && na.HasBullishWick) || (finalDir == "PUT" && na.HasBearishWick);
                if (hasWick)
                {
                    string wickName = finalDir == "BUY" ? "нижняя тень подтверждает отскок по тренду BUY" : "верхняя тень подтверждает отскок по тренду PUT";
                    if (hasRiskDampener)
                    {
                        if (mlLiveLosses >= 3)
                        {
                            safetyNotes.Add($"🎯 Снайперский откат (Wick Rejection): {wickName} (бонус 0%, демпфировано риск-контролем CB >= 3 убытков)");
                        }
                        else
                        {
                            safetyNotes.Add($"🎯 Снайперский откат (Wick Rejection): {wickName} (0%, демпфировано риск-контролем)");
                        }
                    }
                    else
                    {
                        safetyNotes.Add($"🎯 Снайперский откат (Wick Rejection): {wickName} (информационно, 0% к вероятности)");
                    }
                }

                // Детекция экстремального выброса цены (Mean Reversion на затухании) — для neural_quant уже учтено в калиброванных признаках
                if (!isQuantSubminute && na.IsExtremeOverbought && taSignal.Rsi >= 78.0)
                {
                    if (finalDir == "BUY")
                    {
                        finalProbPct = Math.Min(finalProbPct, 55);
                        probCeiling = Math.Min(probCeiling, 55);
                    }
                    safetyNotes.Add($"⚡ Mean Reversion: экстремальный вылет цены ({na.ZScore:F1}σ, RSI {taSignal.Rsi:F0}) — вероятность затухания и отскока вниз");
                }
                else if (!isQuantSubminute && na.IsExtremeOversold && taSignal.Rsi <= 22.0)
                {
                    if (finalDir == "PUT")
                    {
                        finalProbPct = Math.Min(finalProbPct, 55);
                        probCeiling = Math.Min(probCeiling, 55);
                    }
                    safetyNotes.Add($"⚡ Mean Reversion: экстремальная перепроданность ({na.ZScore:F1}σ, RSI {taSignal.Rsi:F0}) — вероятность затухания и отскока вверх");
                }
            }
        }

        if (!isQuantSubminute && stateSignal != null && stateSignal.Regime == "DECELERATING" && finalDir is "BUY" or "PUT")
        {
            bool isOpposing = (finalDir == "BUY" && stateSignal.VelocityBpsPerSec > 0) ||
                              (finalDir == "PUT" && stateSignal.VelocityBpsPerSec < 0);
            if (isOpposing)
            {
                finalProbPct = Math.Min(finalProbPct, 55);
                probCeiling = Math.Min(probCeiling, 55);
                safetyNotes.Add("⚠️ Затухание импульса (Deceleration): вектор ускорения d2p/dt2 направлен против движения — риск отката перед экспирацией.");
            }
        }

        // ══════════════════════════════════════════════════════════════════════════
        // STAGE 2.5: SMART ADAPTIVE CROWD FILTER (chafor sentiment confluence)
        // ══════════════════════════════════════════════════════════════════════════
        if (!isQuantSubminute && finalDir is "BUY" or "PUT" && double.IsFinite(crowdSentiment) && crowdSentiment >= 0.0 && crowdSentiment <= 100.0)
        {
            // Case 1: Extreme Overheated FOMO at Tops/Bottoms (Защита от покупки на хаях)
            // If candidate is BUY and crowd is euphoric (>= 82%) AND price is extended (RSI >= 64 or extreme overbought)
            if (finalDir == "BUY" && crowdSentiment >= 82.0 && (taSignal.Rsi >= 64.0 || (noiseAudit.HasValue && noiseAudit.Value.IsExtremeOverbought)))
            {
                finalProbPct = Math.Min(finalProbPct, 54);
                probCeiling = Math.Min(probCeiling, 54);
                safetyNotes.Add($"⚠️ Перегрев толпы (FOMO Top): толпа {crowdSentiment:F0}% в CALL на хаях (RSI {taSignal.Rsi:F0}) — высокий риск отката, вход BUY подавлен");
            }
            // Symmetrically: If candidate is PUT and crowd is in panic sell (<= 18%) AND price is depressed (RSI <= 36 or extreme oversold)
            else if (finalDir == "PUT" && crowdSentiment <= 18.0 && (taSignal.Rsi <= 36.0 || (noiseAudit.HasValue && noiseAudit.Value.IsExtremeOversold)))
            {
                finalProbPct = Math.Min(finalProbPct, 54);
                probCeiling = Math.Min(probCeiling, 54);
                safetyNotes.Add($"⚠️ Перегрев толпы (FOMO Bottom): толпа {crowdSentiment:F0}% в CALL (>=82% PUT) на дне (RSI {taSignal.Rsi:F0}) — риск отскока вверх, вход PUT подавлен");
            }
            // Crowd sentiment probability boosts (+4/+6% fade and +2% trend) are disabled:
            // empirical trade_outcomes analysis showed sub-breakeven win rates on boosted signals.
        }

        finalProbPct = Math.Min(finalProbPct, probCeiling);

        // Honest OTC isolation: synthetic Pocket Option OTC verified at OOS AUC=0.500 (1.21M bars).
        // Enforce <= 52% ceiling on OTC pairs across both ML and fallback paths without altering FX.
        bool isExplicitOtcAsset = microContext?.IsOtc == true
            || (!string.IsNullOrEmpty(asset) && asset.Contains("OTC", StringComparison.OrdinalIgnoreCase));
        if (isExplicitOtcAsset && finalProbPct > 52)
        {
            finalProbPct = 52;
            safetyNotes.Add("ℹ️ Синтетический OTC: честный потолок уверенности 52% (FX и OTC разделены)");
        }

        var coPilot = new System.Text.StringBuilder();
        coPilot.AppendLine($"--- Сигнальный анализ ({asset} {timeframe}) ---");
        if (hasMlVerdict)
        {
            coPilot.AppendLine($"[Нейромозг: {mlSignal!.ModelVersion} (Pure Neural Brain)]");
            coPilot.AppendLine($" - Вердикт нейросети: {finalDir} (Чистая уверенность: {finalProbPct}%)");
            coPilot.AppendLine($" - Архитектура: 100% прямое нейросетевое решение (без подавления старыми индикаторами)");
        }
        else
        {
            coPilot.AppendLine($"[Резервный режим: ML Offline / Neutral]");
            coPilot.AppendLine($" - Вердикт: {finalDir} ({finalProbPct}%)");
        }
        coPilot.AppendLine("[Показания датчиков C# (Телеметрия)]");
        coPilot.AppendLine($" - Датчик ТА (RSI={taSignal.Rsi:F1}, ADX={taSignal.Adx:F1}): {taScore:F2} ({(taScore > 0.05 ? "BUY" : (taScore < -0.05 ? "PUT" : "NEUTRAL"))})");
        coPilot.AppendLine($" - Датчик старшего ТФ (MTF): {mtfResult?.DominantDirection ?? "NEUTRAL"}{(mtfResult?.IsGoldenSetup == true ? " [GOLDEN]" : "")}");
        coPilot.AppendLine($" - Датчик скорости (Velocity / SavGol): {stateSignal?.VelocityBpsPerSec ?? 0.0:F2} bps/s (Score={ofScore:F2}, Regime={stateSignal?.Regime ?? "STABLE"})");
        coPilot.AppendLine($" - Датчик толпы (Crowd Sentiment): {crowdSentiment:F0}% {(crowdSentiment >= 50 ? "CALL" : "PUT")}");
        if (safetyNotes.Count > 0)
        {
            coPilot.AppendLine();
            coPilot.AppendLine("[Риск-контроль C#]");
            foreach (var note in safetyNotes) coPilot.AppendLine($" {note}");
        }
        coPilot.AppendLine($"-> Итог: {finalDir} {finalProbPct}%");

        string consensusReasoning = coPilot.ToString();
        if (!(asset ?? "").StartsWith("CHAOS_"))
        {
            BotLogger.Info($"\n{consensusReasoning}");
        }

        return Task.FromResult(new ConsensusDecision(
            CandidateDirection: finalDir,
            FinalDirection: finalDir,
            Probability: finalProbPct,
            CombinedReasoningText: consensusReasoning,
            FinalTotalScore: finalDir == "NEUTRAL" ? 0.0 : (finalDir == "BUY" ? 1.0 : -1.0) * ((finalProbPct - 50.0) / 50.0),
            RecommendedExpiryText: "",
            TaScore: normTa,
            OfScore: ofScore,
            SmcScore: normSmc,
            MlProb: rawProb,
            MlScoreRaw: normMl
        ));
    }
}
