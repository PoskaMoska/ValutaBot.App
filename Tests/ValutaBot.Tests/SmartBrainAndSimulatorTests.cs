using System;
using ValutaBot.MiniApp.Services;
using Xunit;

namespace ValutaBot.Tests;

public class SmartBrainAndSimulatorTests
{
    [Fact]
    public void PaperTrading_PositiveEvGate_RespectsConfidenceFloorAndLivePayout()
    {
        // Below 60% confidence floor -> rejected even at 92% payout
        var belowFloor = PaperTradingService.EvaluatePositiveEvGate(58, 92.0);
        Assert.False(belowFloor.Passed);

        // 60% at 82% payout: EV = 0.60 * 0.82 - 0.40 = +0.092 >= 0.025 -> accepted
        var goodEv = PaperTradingService.EvaluatePositiveEvGate(60, 82.0);
        Assert.True(goodEv.Passed);
        Assert.True(goodEv.ExpectedValue > 0.09);

        // 60% at 65% payout: EV = 0.60 * 0.65 - 0.40 = -0.010 < 0.025 -> rejected (negative EV!)
        var lowPayoutNegEv = PaperTradingService.EvaluatePositiveEvGate(60, 65.0);
        Assert.False(lowPayoutNegEv.Passed);
        Assert.True(lowPayoutNegEv.ExpectedValue < 0.0);

        // 64% at 65% payout: EV = 0.64 * 0.65 - 0.36 = +0.056 >= 0.025 -> accepted
        var lowPayoutHighConf = PaperTradingService.EvaluatePositiveEvGate(64, 65.0);
        Assert.True(lowPayoutHighConf.Passed);
    }

    [Fact]
    public void PaperTrading_WeekendSim_DisabledByDefaultUnlessOptedIn()
    {
        string? prev = Environment.GetEnvironmentVariable("ENABLE_WEEKEND_PAPER_SIM");
        try
        {
            Environment.SetEnvironmentVariable("ENABLE_WEEKEND_PAPER_SIM", null);
            Assert.False(PaperTradingService.IsWeekendSimEnabled());

            Environment.SetEnvironmentVariable("ENABLE_WEEKEND_PAPER_SIM", "true");
            Assert.True(PaperTradingService.IsWeekendSimEnabled());
        }
        finally
        {
            Environment.SetEnvironmentVariable("ENABLE_WEEKEND_PAPER_SIM", prev);
        }
    }

    [Fact]
    public void HotPairCache_ReturnsOnlyFreshPositiveEvWeekdayFxPairs()
    {
        HotPairCache.ClearForTests();
        var now = new DateTime(2026, 12, 7, 14, 0, 0, DateTimeKind.Utc);

        HotPairCache.Record("EUR/USD", "s5", "BUY", 66, 84.0, isOtc: false, nowUtc: now.AddSeconds(-10));
        HotPairCache.Record("USDCHF", "s5", "PUT", 71, 82.0, isOtc: false, nowUtc: now.AddSeconds(-5));
        HotPairCache.Record("GBPUSD", "s5", "BUY", 58, 88.0, isOtc: false, nowUtc: now.AddSeconds(-5)); // < 60%
        HotPairCache.Record("AUDUSD", "s5", "BUY", 60, 62.0, isOtc: false, nowUtc: now.AddSeconds(-5)); // negative EV
        HotPairCache.Record("USDJPY", "s5", "BUY", 70, 88.0, isOtc: true, nowUtc: now.AddSeconds(-5));  // OTC excluded
        HotPairCache.Record("USDCAD", "s5", "PUT", 68, 86.0, isOtc: false, nowUtc: now.AddSeconds(-200)); // stale

        var hot = HotPairCache.GetHotAssets("s5", nowUtc: now);
        Assert.Equal(new[] { "USDCHF", "EURUSD" }, hot);

        var hotM1 = HotPairCache.GetHotAssets("m1", nowUtc: now);
        Assert.Empty(hotM1);

        HotPairCache.ClearForTests();
    }

    [Fact]
    public void PairRegimeMemory_TracksColdStreakResetAndTtl()
    {
        PairRegimeMemory.ClearForTests();
        var t0 = new DateTime(2026, 12, 7, 15, 0, 0, DateTimeKind.Utc);

        // Empty defaults to neutral prior (0 samples, 0.65 WR, not cold)
        var init = PairRegimeMemory.GetSnapshot("EURUSD", "s5", t0);
        Assert.Equal(0, init.SampleCount);
        Assert.False(init.IsColdStreak);

        // 3 consecutive losses -> triggers episodic cold streak
        PairRegimeMemory.RecordOutcome("EUR/USD", "s5", false, t0.AddSeconds(10));
        PairRegimeMemory.RecordOutcome("EURUSD", "s5", false, t0.AddSeconds(20));
        PairRegimeMemory.RecordOutcome("EURUSD_PO", "s5", false, t0.AddSeconds(30));
        var cold = PairRegimeMemory.GetSnapshot("EURUSD", "s5", t0.AddSeconds(35));
        Assert.Equal(3, cold.SampleCount);
        Assert.Equal(3, cold.ConsecutiveLosses);
        Assert.True(cold.IsColdStreak);
        Assert.Equal(0.0, cold.RecentWinRate);

        // A win resets consecutive loss streak immediately
        PairRegimeMemory.RecordOutcome("EURUSD", "s5", true, t0.AddSeconds(40));
        var recovered = PairRegimeMemory.GetSnapshot("EURUSD", "s5", t0.AddSeconds(45));
        Assert.Equal(4, recovered.SampleCount);
        Assert.Equal(0, recovered.ConsecutiveLosses);
        Assert.False(recovered.IsColdStreak);
        Assert.Equal(0.25, recovered.RecentWinRate);

        // After 31 minutes, stale entries expire cleanly
        var expired = PairRegimeMemory.GetSnapshot("EURUSD", "s5", t0.AddMinutes(32));
        Assert.Equal(0, expired.SampleCount);
        Assert.False(expired.IsColdStreak);

        PairRegimeMemory.ClearForTests();
    }
}
