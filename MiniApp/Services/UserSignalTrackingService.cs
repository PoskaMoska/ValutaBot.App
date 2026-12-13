using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Dapper;
using ValutaBot.App.MiniApp.Data;

namespace ValutaBot.MiniApp.Services;

/// <summary>
/// Tracks directional signals explicitly requested by each Telegram user in the MiniApp (/api/analyze),
/// verifies their real outcomes against Pocket Option prices after expiry, and computes truthful
/// per-user winrate and pair breakdowns for trial reminders.
/// </summary>
public static class UserSignalTrackingService
{
    private static readonly ConcurrentDictionary<string, long> _dedupSw = new(StringComparer.OrdinalIgnoreCase);
    private static readonly SemaphoreSlim _verifyLock = new(1, 1);
    private static volatile bool _schemaInitialized = false;

    public sealed record UserPairStat(string Pair, double WinRate, int Count, int Wins);
    public sealed record UserTradingStats(
        bool HasStats,
        double OverallWinRate,
        int DecisiveSignals,
        int TotalSignals,
        UserPairStat[] Pairs);

    private sealed class PendingUserSignalRow
    {
        public long Id { get; set; }
        public long ChatId { get; set; }
        public string Asset { get; set; } = "";
        public string Timeframe { get; set; } = "";
        public string Direction { get; set; } = "";
        public double EntryPrice { get; set; }
        public DateTime VerifyAt { get; set; }
    }

    public static async Task InitializeAsync()
    {
        if (_schemaInitialized || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
            return;

        try
        {
            await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                await conn.ExecuteAsync(@"
                    CREATE TABLE IF NOT EXISTS user_signal_history (
                        id BIGSERIAL PRIMARY KEY,
                        chat_id BIGINT NOT NULL,
                        asset TEXT NOT NULL,
                        timeframe TEXT NOT NULL,
                        direction TEXT NOT NULL,
                        probability DOUBLE PRECISION NOT NULL,
                        entry_price DOUBLE PRECISION NOT NULL,
                        exit_price DOUBLE PRECISION NULL,
                        result TEXT NULL,
                        created_at TIMESTAMPTZ NOT NULL,
                        verify_at TIMESTAMPTZ NOT NULL,
                        verified_at TIMESTAMPTZ NULL,
                        market_mode TEXT NOT NULL DEFAULT 'OTC'
                    );
                    ALTER TABLE user_signal_history
                        ADD COLUMN IF NOT EXISTS market_mode TEXT NOT NULL DEFAULT 'OTC';
                    CREATE INDEX IF NOT EXISTS idx_user_signal_history_pending
                        ON user_signal_history (verify_at) WHERE result IS NULL;
                    CREATE INDEX IF NOT EXISTS idx_user_signal_history_user_time
                        ON user_signal_history (chat_id, created_at DESC);
                ", commandTimeout: 15);
            });
            _schemaInitialized = true;
            BotLogger.Info("[UserSignals] user_signal_history table initialized.");
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[UserSignals] Schema initialization warning: {ex.Message}");
        }
    }

    internal static int TimeframeToSeconds(string timeframe)
    {
        string tf = (timeframe ?? "").Trim().ToLowerInvariant();
        return tf switch
        {
            "s5" or "5s" => 5,
            "s10" or "10s" => 10,
            "s15" or "15s" => 15,
            "s30" or "30s" => 30,
            "m1" or "1m" or "1min" => 60,
            "m2" or "2m" => 120,
            "m3" or "3m" => 180,
            "m5" or "5m" or "5min" => 300,
            "m15" or "15m" or "15min" => 900,
            "m30" or "30m" => 1800,
            "h1" or "1h" => 3600,
            _ => 60
        };
    }

    internal static string ResolveOutcome(string direction, double entryPrice, double exitPrice)
    {
        if (entryPrice <= 1e-8 || exitPrice <= 1e-8 || !double.IsFinite(entryPrice) || !double.IsFinite(exitPrice))
            return "TIE";

        double rawDiff = (exitPrice - entryPrice) / entryPrice;
        if (Math.Abs(rawDiff) < 1e-8)
            return "TIE";

        bool isWin = (string.Equals(direction, "BUY", StringComparison.OrdinalIgnoreCase) && exitPrice > entryPrice)
                  || (string.Equals(direction, "PUT", StringComparison.OrdinalIgnoreCase) && exitPrice < entryPrice);
        return isWin ? "WIN" : "LOSS";
    }

    internal static string ResolveMarketMode(string? asset)
    {
        if (string.IsNullOrWhiteSpace(asset)) return "OTC";
        return (asset.Contains("OTC", StringComparison.OrdinalIgnoreCase)
             || asset.Contains("ОТС", StringComparison.OrdinalIgnoreCase))
            ? "OTC"
            : "FX";
    }

    internal static string NormalizeDisplayPair(string asset)
    {
        string baseAsset = PriceFeed.BaseAsset(asset ?? "");
        if (string.IsNullOrWhiteSpace(baseAsset)) return "EUR/USD";
        if (baseAsset.Contains('/')) return baseAsset;
        if (baseAsset.Length >= 6) return $"{baseAsset[..3]}/{baseAsset[3..6]}";
        return baseAsset;
    }

    /// <summary>
    /// Records a directional signal requested by a specific user in MiniApp.
    /// Deduplicates rapid double-taps within 3 seconds for the same (chatId, asset, timeframe).
    /// </summary>
    public static async Task TryRecordUserSignalAsync(
        long chatId,
        string asset,
        string timeframe,
        string direction,
        double probabilityPct,
        double entryPrice,
        int expiryCandles)
    {
        if (chatId <= 0 || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
            return;

        string dir = (direction ?? "").Trim().ToUpperInvariant();
        if (dir is not ("BUY" or "PUT"))
            return;

        if (!double.IsFinite(entryPrice) || entryPrice <= 1e-8)
            return;

        string baseAsset = PriceFeed.BaseAsset(asset);
        if (string.IsNullOrWhiteSpace(baseAsset))
            return;

        string tfNorm = (timeframe ?? "m1").Trim().ToLowerInvariant();
        string marketMode = ResolveMarketMode(asset);
        string dedupKey = $"{chatId}:{baseAsset}:{tfNorm}:{marketMode}";
        long nowSw = System.Diagnostics.Stopwatch.GetTimestamp();
        long minIntervalTicks = (long)(3.0 * System.Diagnostics.Stopwatch.Frequency);

        if (_dedupSw.TryGetValue(dedupKey, out long lastSw) && (nowSw - lastSw) < minIntervalTicks)
            return;
        _dedupSw[dedupKey] = nowSw;
        if (_dedupSw.Count > 4096) _dedupSw.Clear();

        if (!_schemaInitialized)
            await InitializeAsync();

        int tfSecs = TimeframeToSeconds(tfNorm);
        int durationSecs = Math.Max(5, Math.Max(1, expiryCandles) * tfSecs);

        DateTime createdUtc = (PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue)
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        DateTime verifyUtc = createdUtc.AddSeconds(durationSecs);

        try
        {
            await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                await conn.ExecuteAsync(@"
                    INSERT INTO user_signal_history
                        (chat_id, asset, timeframe, direction, probability, entry_price, created_at, verify_at, market_mode)
                    VALUES
                        (@ChatId, @Asset, @Timeframe, @Direction, @Probability, @EntryPrice, @CreatedAt, @VerifyAt, @MarketMode);",
                    new
                    {
                        ChatId = chatId,
                        Asset = baseAsset,
                        Timeframe = tfNorm,
                        Direction = dir,
                        Probability = Math.Round(Math.Clamp(probabilityPct, 50.0, 99.0), 2),
                        EntryPrice = entryPrice,
                        CreatedAt = createdUtc,
                        VerifyAt = verifyUtc,
                        MarketMode = marketMode
                    }, commandTimeout: 6);
            });
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[UserSignals] Failed recording signal for chatId={chatId} {baseAsset}/{tfNorm}: {ex.Message}");
        }
    }

    /// <summary>
    /// Verifies expired pending user signals using live Pocket Option tick/s5 close prices.
    /// Invoked every 5 seconds by PendingTradeVerificationService.
    /// </summary>
    public static async Task VerifyPendingUserSignalsAsync(DateTime effectiveNowUtc, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
            return;

        if (!_schemaInitialized)
            await InitializeAsync();

        if (!await _verifyLock.WaitAsync(0, ct))
            return;

        try
        {
            List<PendingUserSignalRow> pending;
            try
            {
                pending = await DbConnectionFactory.WithRetryAsync(async conn =>
                {
                    var rows = await conn.QueryAsync<PendingUserSignalRow>(new CommandDefinition(@"
                        SELECT id AS Id,
                               chat_id AS ChatId,
                               asset AS Asset,
                               timeframe AS Timeframe,
                               direction AS Direction,
                               entry_price AS EntryPrice,
                               verify_at AS VerifyAt
                        FROM user_signal_history
                        WHERE result IS NULL
                          AND verify_at <= @Cutoff
                        ORDER BY verify_at ASC
                        LIMIT 50;",
                        new { Cutoff = effectiveNowUtc.AddSeconds(-2) },
                        cancellationToken: ct,
                        commandTimeout: 6));
                    return rows.ToList();
                }, ct);
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[UserSignals] Could not query pending user signals: {ex.Message}");
                return;
            }

            if (pending.Count == 0) return;

            long s5Ticks = TimeSpan.FromSeconds(5).Ticks;
            foreach (var row in pending)
            {
                if (ct.IsCancellationRequested) break;

                DateTime verifyUtc = row.VerifyAt.Kind == DateTimeKind.Utc
                    ? row.VerifyAt
                    : row.VerifyAt.ToUniversalTime();

                string candleAsset = PriceFeed.CandleKey(row.Asset);
                double? exitPrice = null;

                bool streamFlowingNow = PriceFeed.UsePocketOption &&
                    (PocketOptionWebSocketStream.TryGetLivePrice(candleAsset, out _, 3.0) ||
                     PocketOptionWebSocketStream.IsLiveStreamFlowing(3.0));

                if (RealtimeTickCollector.TryGetTickPriceAtOrBefore(candleAsset, verifyUtc, streamFlowingNow, out double tickExit))
                {
                    exitPrice = tickExit;
                }

                if (exitPrice == null || exitPrice.Value <= 1e-8)
                {
                    long nearestGridTicks = ((verifyUtc.Ticks + (s5Ticks / 2)) / s5Ticks) * s5Ticks;
                    DateTime targetGrid = new DateTime(nearestGridTicks, DateTimeKind.Utc);
                    try
                    {
                        exitPrice = await DbConnectionFactory.WithRetryAsync(
                            conn => PendingTradeVerificationService.FindStrictS5ClosePriceAsync(
                                conn, candleAsset, targetGrid, includeWeekendArchiveFallback: true, ct),
                            ct);
                    }
                    catch { }

                    if (exitPrice == null || exitPrice.Value <= 1e-8)
                    {
                        var recent = await RealtimeTickCollector.GetRecentCandles(candleAsset, "s5", 10);
                        var match = recent?.FirstOrDefault(c => Math.Abs((c.Timestamp.AddSeconds(5) - targetGrid).TotalSeconds) <= 2.5);
                        if (match != null && match.Close > 1e-8)
                        {
                            exitPrice = match.Close;
                        }
                    }
                }

                string result;
                double? settledExit = exitPrice;
                if (exitPrice == null || exitPrice.Value <= 1e-8)
                {
                    double overdueSec = (effectiveNowUtc - verifyUtc).TotalSeconds;
                    if (overdueSec < 180.0) continue;

                    result = "GAP";
                    settledExit = null;
                }
                else
                {
                    result = ResolveOutcome(row.Direction, row.EntryPrice, exitPrice.Value);
                }

                await DbConnectionFactory.WithRetryAsync(async conn =>
                {
                    await conn.ExecuteAsync(new CommandDefinition(@"
                        UPDATE user_signal_history
                        SET exit_price = @ExitPrice,
                            result = @Result,
                            verified_at = @VerifiedAt
                        WHERE id = @Id AND result IS NULL;",
                        new
                        {
                            row.Id,
                            ExitPrice = settledExit,
                            Result = result,
                            VerifiedAt = DateTime.UtcNow
                        }, cancellationToken: ct, commandTimeout: 6));
                }, ct);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex)
        {
            BotLogger.Warn($"[UserSignals] Verification sweep warning: {ex.Message}");
        }
        finally
        {
            _verifyLock.Release();
        }
    }

    /// <summary>
    /// Computes truthful personal trading stats for a specific user over [sinceUtc, untilUtc].
    /// </summary>
    public static async Task<UserTradingStats> GetUserStatsAsync(long chatId, DateTime sinceUtc, DateTime untilUtc)
    {
        var empty = new UserTradingStats(false, 0.0, 0, 0, Array.Empty<UserPairStat>());
        if (chatId <= 0 || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
            return empty;

        if (!_schemaInitialized)
            await InitializeAsync();

        try
        {
            using var conn = DbConnectionFactory.GetConnection();
            var rows = (await conn.QueryAsync<(string Asset, int Total, int Decisive, int Wins)>(@"
                SELECT asset AS Asset,
                       COUNT(*)::int AS Total,
                       COUNT(*) FILTER (WHERE result IN ('WIN', 'LOSS'))::int AS Decisive,
                       COUNT(*) FILTER (WHERE result = 'WIN')::int AS Wins
                FROM user_signal_history
                WHERE chat_id = @ChatId
                  AND created_at >= @SinceUtc
                  AND created_at <= @UntilUtc
                GROUP BY asset;",
                new
                {
                    ChatId = chatId,
                    SinceUtc = sinceUtc.Kind == DateTimeKind.Utc ? sinceUtc : sinceUtc.ToUniversalTime(),
                    UntilUtc = untilUtc.Kind == DateTimeKind.Utc ? untilUtc : untilUtc.ToUniversalTime()
                }, commandTimeout: 8)).ToList();

            int totalSignals = rows.Sum(r => r.Total);
            int decisive = rows.Sum(r => r.Decisive);
            if (decisive <= 0)
                return new UserTradingStats(false, 0.0, 0, totalSignals, Array.Empty<UserPairStat>());

            int wins = rows.Sum(r => r.Wins);
            double overallWinRate = Math.Round((double)wins / decisive * 100.0, 1);

            var pairs = rows
                .GroupBy(r => NormalizeDisplayPair(r.Asset))
                .Select(g => new
                {
                    Pair = g.Key,
                    Decisive = g.Sum(x => x.Decisive),
                    Wins = g.Sum(x => x.Wins)
                })
                .Where(x => x.Decisive > 0)
                .Select(x => new UserPairStat(
                    x.Pair,
                    Math.Round((double)x.Wins / x.Decisive * 100.0, 1),
                    x.Decisive,
                    x.Wins))
                .OrderByDescending(x => x.WinRate)
                .ThenByDescending(x => x.Count)
                .ToArray();

            return new UserTradingStats(true, overallWinRate, decisive, totalSignals, pairs);
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[UserSignals] Failed querying personal stats for chatId={chatId}: {ex.Message}");
            return empty;
        }
    }
}
