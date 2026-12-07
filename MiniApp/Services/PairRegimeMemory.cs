using System;
using System.Collections.Concurrent;
using System.Collections.Generic;

namespace ValutaBot.MiniApp.Services;

/// <summary>
/// Thread-safe, O(1) episodic short-term memory per (asset, timeframe).
/// Tracks the last N decisive verified real signals so the ML meta-calibrator gains
/// genuine self-awareness when a specific pair enters a hostile/cold regime (e.g. 0/3 losses in a row).
/// </summary>
public static class PairRegimeMemory
{
    public const int WindowSize = 5;
    private static readonly TimeSpan EntryTtl = TimeSpan.FromMinutes(30);

    public readonly record struct RegimeMemorySnapshot(
        int SampleCount,
        double RecentWinRate,
        int ConsecutiveLosses,
        bool IsColdStreak);

    private sealed class PairRing
    {
        public readonly object Sync = new();
        public readonly Queue<(bool Won, DateTime VerifiedUtc)> Entries = new(WindowSize + 1);
    }

    private static readonly ConcurrentDictionary<string, PairRing> _rings =
        new(StringComparer.OrdinalIgnoreCase);

    private static string BuildKey(string asset, string timeframe)
    {
        string clean = PriceFeed.BaseAsset(asset ?? "").Trim().ToUpperInvariant();
        string tf = TimeframeNormalizer.Normalize(timeframe ?? "m1").Trim().ToLowerInvariant();
        if (tf == "1min") tf = "m1";
        return $"{clean}:{tf}";
    }

    public static void RecordOutcome(string asset, string timeframe, bool won, DateTime? verifiedUtc = null)
    {
        if (string.IsNullOrWhiteSpace(asset)) return;
        string key = BuildKey(asset, timeframe);
        DateTime now = verifiedUtc ?? DateTime.UtcNow;
        var ring = _rings.GetOrAdd(key, _ => new PairRing());

        lock (ring.Sync)
        {
            ring.Entries.Enqueue((won, now));
            while (ring.Entries.Count > WindowSize)
            {
                ring.Entries.Dequeue();
            }
        }
    }

    public static RegimeMemorySnapshot GetSnapshot(string asset, string timeframe, DateTime? nowUtc = null)
    {
        if (string.IsNullOrWhiteSpace(asset))
            return new RegimeMemorySnapshot(0, 0.65, 0, false);

        string key = BuildKey(asset, timeframe);
        if (!_rings.TryGetValue(key, out var ring))
            return new RegimeMemorySnapshot(0, 0.65, 0, false);

        DateTime now = nowUtc ?? DateTime.UtcNow;
        DateTime cutoff = now - EntryTtl;

        lock (ring.Sync)
        {
            while (ring.Entries.Count > 0 && ring.Entries.Peek().VerifiedUtc < cutoff)
            {
                ring.Entries.Dequeue();
            }

            int n = ring.Entries.Count;
            if (n == 0)
                return new RegimeMemorySnapshot(0, 0.65, 0, false);

            int wins = 0;
            int consecLosses = 0;
            foreach (var (won, _) in ring.Entries)
            {
                if (won)
                {
                    wins++;
                    consecLosses = 0;
                }
                else
                {
                    consecLosses++;
                }
            }

            double wr = (double)wins / n;
            bool isCold = consecLosses >= 3;
            return new RegimeMemorySnapshot(n, Math.Round(wr, 4), consecLosses, isCold);
        }
    }

    internal static void ClearForTests() => _rings.Clear();
}
