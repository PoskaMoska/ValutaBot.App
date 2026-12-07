using System;
using System.Collections.Concurrent;
using System.Linq;

namespace ValutaBot.MiniApp.Services;

/// <summary>
/// Zero-overhead in-memory cache of the latest scanner/analysis confidence per (asset, timeframe).
/// Powers the subtle green-dot indicator in the MiniApp pair selector (pairs currently >= 60%
/// with positive expected value against live broker payout) without any extra ML or DB queries.
/// </summary>
public static class HotPairCache
{
    public sealed record HotPairSnapshot(
        string Asset,
        string Timeframe,
        string Direction,
        int Probability,
        double PayoutPct,
        bool IsOtc,
        DateTime UpdatedUtc);

    private static readonly ConcurrentDictionary<string, HotPairSnapshot> _latest =
        new(StringComparer.OrdinalIgnoreCase);

    internal static string NormalizeAsset(string asset)
    {
        return PriceFeed.BaseAsset(asset ?? "").Trim().ToUpperInvariant();
    }

    internal static string NormalizeTf(string timeframe)
    {
        string tf = TimeframeNormalizer.Normalize(timeframe ?? "m1").Trim().ToLowerInvariant();
        return tf == "1min" ? "m1" : tf;
    }

    public static void Record(
        string asset,
        string timeframe,
        string direction,
        int probability,
        double payoutPct,
        bool isOtc,
        DateTime? nowUtc = null)
    {
        string baseAsset = NormalizeAsset(asset);
        if (string.IsNullOrWhiteSpace(baseAsset)) return;
        string tf = NormalizeTf(timeframe);
        string dir = (direction ?? "NEUTRAL").Trim().ToUpperInvariant();
        DateTime ts = nowUtc ?? DateTime.UtcNow;

        _latest[$"{baseAsset}:{tf}"] = new HotPairSnapshot(
            baseAsset,
            tf,
            dir,
            Math.Clamp(probability, 0, 99),
            double.IsFinite(payoutPct) && payoutPct > 0 ? Math.Clamp(payoutPct, 50.0, 99.0) : 82.0,
            isOtc,
            ts);
    }

    public static string[] GetHotAssets(
        string timeframe,
        int minProbPct = PaperTradingService.MinWeekdaySimProbabilityPct,
        double maxAgeSeconds = 120.0,
        DateTime? nowUtc = null)
    {
        string tf = NormalizeTf(timeframe);
        DateTime now = nowUtc ?? DateTime.UtcNow;
        return _latest.Values
            .Where(s =>
                string.Equals(s.Timeframe, tf, StringComparison.OrdinalIgnoreCase)
                && !s.IsOtc
                && (s.Direction is "BUY" or "PUT")
                && (now - s.UpdatedUtc).TotalSeconds <= maxAgeSeconds
                && PaperTradingService.EvaluatePositiveEvGate(s.Probability, s.PayoutPct, minProbPct).Passed)
            .OrderByDescending(s => s.Probability)
            .Select(s => s.Asset)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToArray();
    }

    internal static void ClearForTests() => _latest.Clear();
}
