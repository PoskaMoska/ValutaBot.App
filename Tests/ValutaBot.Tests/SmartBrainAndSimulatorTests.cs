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
}
