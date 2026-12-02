using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ValutaBot.MiniApp.Services;

/// <summary>
/// Lightweight, zero-dependency Economic Calendar cache (ForexFactory weekly JSON feed).
/// Supplies real-time `MinutesToNews` for High-Impact macro events (NFP, CPI, FOMC, ECB, BOE, etc.)
/// so the adaptive entry policy can tighten EV thresholds around scheduled volatility shocks.
/// </summary>
public sealed class EconomicCalendarService : BackgroundService
{
    private const string FeedUrl = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
    private static readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(8) };

    public sealed record NewsEvent(string Currency, string Title, string Impact, DateTime UtcTime);

    private static volatile NewsEvent[] _events = Array.Empty<NewsEvent>();
    private static DateTime _lastSuccessUtc = DateTime.MinValue;
    private readonly ILogger<EconomicCalendarService> _logger;

    public EconomicCalendarService(ILogger<EconomicCalendarService> logger)
    {
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Initial non-blocking delay so startup stays instant
        try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken); }
        catch (OperationCanceledException) { return; }

        while (!stoppingToken.IsCancellationRequested)
        {
            await RefreshAsync(stoppingToken);
            try { await Task.Delay(TimeSpan.FromHours(4), stoppingToken); }
            catch (OperationCanceledException) { break; }
        }
    }

    internal async Task RefreshAsync(CancellationToken ct = default)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, FeedUrl);
            req.Headers.TryAddWithoutValidation("User-Agent", "ValutaBot/1.0");
            using var resp = await _http.SendAsync(req, ct);
            if (!resp.IsSuccessStatusCode)
            {
                _logger.LogDebug("[EconomicCalendar] Feed returned HTTP {Status}", (int)resp.StatusCode);
                return;
            }
            string json = await resp.Content.ReadAsStringAsync(ct);
            var parsed = ParseFeedJson(json);
            if (parsed.Length > 0)
            {
                _events = parsed;
                _lastSuccessUtc = DateTime.UtcNow;
                _logger.LogInformation("[EconomicCalendar] Loaded {Count} High-Impact macro events.", parsed.Length);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex)
        {
            _logger.LogDebug("[EconomicCalendar] Refresh skipped: {Msg}", ex.Message);
        }
    }

    internal static NewsEvent[] ParseFeedJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json)) return Array.Empty<NewsEvent>();
        var list = new List<NewsEvent>();
        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.ValueKind != JsonValueKind.Array) return Array.Empty<NewsEvent>();

        foreach (var el in doc.RootElement.EnumerateArray())
        {
            string impact = el.TryGetProperty("impact", out var imp) ? (imp.GetString() ?? "") : "";
            if (!impact.Equals("High", StringComparison.OrdinalIgnoreCase)) continue;

            string country = el.TryGetProperty("country", out var c) ? (c.GetString() ?? "").ToUpperInvariant() : "";
            string title = el.TryGetProperty("title", out var t) ? (t.GetString() ?? "") : "";
            string dateStr = el.TryGetProperty("date", out var d) ? (d.GetString() ?? "") : "";
            if (string.IsNullOrEmpty(country) || string.IsNullOrEmpty(dateStr)) continue;

            if (DateTimeOffset.TryParse(dateStr, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dto))
            {
                list.Add(new NewsEvent(country, title, impact, dto.UtcDateTime));
            }
        }
        return list.ToArray();
    }

    /// <summary>
    /// For testing or manual overrides, injects a deterministic event list.
    /// </summary>
    internal static void SetEventsForTest(NewsEvent[] events) => _events = events ?? Array.Empty<NewsEvent>();

    /// <summary>
    /// Returns minutes until the nearest High-Impact news event affecting either currency of `asset`
    /// within [-3 .. +180] minutes (0 = happening now or within 1 minute; -1 = no nearby event).
    /// </summary>
    public static int GetMinutesToNearestHighImpactNews(string? asset, DateTime utcNow)
    {
        var snapshot = _events;
        if (snapshot.Length == 0 || string.IsNullOrWhiteSpace(asset))
            return -1;

        string clean = asset.ToUpperInvariant()
            .Replace("/", "")
            .Replace("_OTC", "")
            .Replace("_PO", "")
            .Trim();
        if (clean.Length < 6)
            return -1;

        string baseCcy = clean[..3];
        string quoteCcy = clean.Substring(3, 3);
        if (quoteCcy == "USD" && clean.EndsWith("USDT", StringComparison.Ordinal))
            quoteCcy = "USD";

        DateTime normNow = utcNow.Kind == DateTimeKind.Utc ? utcNow : utcNow.ToUniversalTime();
        int bestMin = int.MaxValue;
        for (int i = 0; i < snapshot.Length; i++)
        {
            var ev = snapshot[i];
            if (!ev.Currency.Equals(baseCcy, StringComparison.OrdinalIgnoreCase) &&
                !ev.Currency.Equals(quoteCcy, StringComparison.OrdinalIgnoreCase))
                continue;

            double diffMin = (ev.UtcTime - normNow).TotalMinutes;
            if (diffMin >= -3.0 && diffMin <= 180.0)
            {
                int rounded = diffMin <= 0.0 ? 0 : (int)Math.Ceiling(diffMin);
                if (rounded < bestMin)
                    bestMin = rounded;
            }
        }
        return bestMin == int.MaxValue ? -1 : bestMin;
    }
}
