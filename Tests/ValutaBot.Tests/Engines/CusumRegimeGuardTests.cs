using System;
using System.Threading.Tasks;
using ValutaBot.MiniApp;
using ValutaBot.MiniApp.Features.MarketAnalysis.Engines;
using Xunit;

namespace ValutaBot.Tests.Engines;

public class CusumRegimeGuardTests
{
    [Fact]
    public void Triggers5MinuteAlarmOnSustainedCalibrationBreakdown_AndIgnoresOtcAndJpyCrosses()
    {
        var guard = new CusumRegimeGuard(slackK: 0.08, thresholdH: 4.0, cooldownSeconds: 300, minConfidenceFeed: 0.60);
        var t0 = new DateTime(2026, 12, 23, 12, 0, 0, DateTimeKind.Utc);

        // OTC and JPY crosses must be ignored completely
        for (int i = 0; i < 20; i++)
        {
            Assert.False(guard.RecordVerifiedFxOutcome("EURUSD_OTC", isOtc: true, mlSignedProb: 0.75, wasWin: false, t0.AddSeconds(i)));
            Assert.False(guard.RecordVerifiedFxOutcome("GBPJPY", isOtc: false, mlSignedProb: 0.75, wasWin: false, t0.AddSeconds(i)));
        }
        Assert.False(guard.IsAlarmActive(t0.AddSeconds(20)));

        // Clean Core-7 FX losses at 0.70 confidence: each adds (0.70 - 0.0 - 0.08) = +0.62 -> 7 losses = 4.34 >= 4.0
        bool triggered = false;
        for (int i = 0; i < 7; i++)
        {
            triggered = guard.RecordVerifiedFxOutcome("EURUSD", isOtc: false, mlSignedProb: 0.70, wasWin: false, t0.AddSeconds(30 + i));
        }

        Assert.True(triggered);
        Assert.True(guard.IsAlarmActive(t0.AddSeconds(40)));
        Assert.True(guard.IsAlarmActive(t0.AddSeconds(335)));
        Assert.False(guard.IsAlarmActive(t0.AddSeconds(337)));
    }

    [Fact]
    public async Task MetaCalibrated_UsesFloorNotRound_AndRespectsCusumAlarmCap()
    {
        var engine = new ConfluenceMatrixEngine(null!, null!);
        var ta = new TaSignal(0.2, 0.6, 52.0, 1.1, 0.5, 0.0002, 20.0);
        var smc = new SmcSignal("", "", "", "", "");
        var state = new StateSignal("STABLE", 0.0, 0.0);
        var mtf = new ConfluenceMatrixResult(0.9, false, 1, "High", "MTF", new() { ["M1"] = "BUY" }, "BUY");

        // 0.648 must floor to 64% (NOT round up to 65%) for MetaCalibrated neural_quant
        var mlBorderline = new MlSignal("BUY", 0.648, 0.65, "neural_quant_v10", 1, 0.648, MetaCalibrated: true);
        var decBorder = await engine.EvaluateMatrixAsync(
            "EURUSD", "s15", isSubMinute: true, conflictPenalty: 1.0,
            ta, smc, mlBorderline, state, mtf, 0, 1.0, null, 50.0,
            new MatrixMicroContext(CusumRegimeAlarm: false));
        Assert.Equal(64, decBorder.Probability);

        // 0.700 with active CUSUM alarm must be capped at 63%
        var mlStrong = new MlSignal("BUY", 0.70, 0.65, "neural_quant_v10", 1, 0.70, MetaCalibrated: true);
        var decAlarm = await engine.EvaluateMatrixAsync(
            "EURUSD", "s15", isSubMinute: true, conflictPenalty: 1.0,
            ta, smc, mlStrong, state, mtf, 0, 1.0, null, 50.0,
            new MatrixMicroContext(CusumRegimeAlarm: true));
        Assert.Equal(CusumRegimeGuard.AlarmMaxProbabilityPct, decAlarm.Probability);
        Assert.Contains("CUSUM Regime Guard", decAlarm.CombinedReasoningText);

        // Synthetic OTC must always be capped at <= 52% even if ML or TA returns higher confidence
        var decOtc = await engine.EvaluateMatrixAsync(
            "EURUSD_OTC", "s15", isSubMinute: true, conflictPenalty: 1.0,
            ta, smc, mlStrong, state, mtf, 0, 1.0, null, 50.0,
            new MatrixMicroContext(IsOtc: true));
        Assert.True(decOtc.Probability <= 52, $"Expected OTC cap <= 52%, got {decOtc.Probability}%");
        Assert.Contains("OTC", decOtc.CombinedReasoningText);
    }

    [Fact]
    public void AutoTradingScanner_AnalysisAsset_DoesNotAppendOtcToWeekdayPoKeys()
    {
        string asset = ValutaBot.MiniApp.Services.AutoTradingScannerService.AnalysisAsset("EURUSD_PO");
        Assert.Equal("EURUSD", asset);
        Assert.DoesNotContain("OTC", asset, StringComparison.OrdinalIgnoreCase);
    }
}
