using System;
using ValutaBot.MiniApp.Features.MarketAnalysis;
using ValutaBot.MiniApp.Services;
using Xunit;

namespace ValutaBot.Tests;

public class EconomicCalendarServiceTests
{
    [Fact]
    public void ParseFeedJson_FiltersOnlyHighImpactEvents()
    {
        string json = """
        [
          {"title": "Non-Farm Employment Change", "country": "USD", "date": "2026-12-04T13:30:00+00:00", "impact": "High"},
          {"title": "Minor Speech", "country": "EUR", "date": "2026-12-04T14:00:00+00:00", "impact": "Low"},
          {"title": "ECB Rate Decision", "country": "EUR", "date": "2026-12-04T13:15:00+00:00", "impact": "High"}
        ]
        """;

        var events = EconomicCalendarService.ParseFeedJson(json);
        Assert.Equal(2, events.Length);
        Assert.Equal("USD", events[0].Currency);
        Assert.Equal("EUR", events[1].Currency);
    }

    [Fact]
    public void GetMinutesToNearestHighImpactNews_MatchesPairCurrenciesAndWindow()
    {
        var baseTime = new DateTime(2026, 12, 4, 13, 20, 0, DateTimeKind.Utc);
        try
        {
            EconomicCalendarService.SetEventsForTest(new[]
            {
                new EconomicCalendarService.NewsEvent("USD", "NFP", "High", baseTime.AddMinutes(8)),
                new EconomicCalendarService.NewsEvent("JPY", "BOJ", "High", baseTime.AddMinutes(2)),
            });

            Assert.Equal(8, EconomicCalendarService.GetMinutesToNearestHighImpactNews("EURUSD_OTC", baseTime));
            Assert.Equal(2, EconomicCalendarService.GetMinutesToNearestHighImpactNews("USDJPY_PO", baseTime));
            Assert.Equal(-1, EconomicCalendarService.GetMinutesToNearestHighImpactNews("EURGBP", baseTime));
        }
        finally
        {
            EconomicCalendarService.SetEventsForTest(Array.Empty<EconomicCalendarService.NewsEvent>());
        }
    }

    [Fact]
    public void AdaptiveEntryPolicy_TightensMarginNearHighImpactNews()
    {
        var now = new DateTime(2026, 12, 4, 13, 25, 0, DateTimeKind.Utc);
        var normal = MarketAnalysisOrchestrator.EvaluateAdaptiveEntryPolicy(85, "s15", now, true, 0.62, 62, "RANGING_CHANNEL", minutesToNews: -1);
        var nearNews = MarketAnalysisOrchestrator.EvaluateAdaptiveEntryPolicy(85, "s15", now, true, 0.62, 62, "RANGING_CHANNEL", minutesToNews: 5);

        Assert.True(nearNews.Margin > normal.Margin);
        Assert.True(nearNews.RequiredExactPct > normal.RequiredExactPct);
    }
}
