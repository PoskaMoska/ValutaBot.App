using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Dapper;
using Microsoft.Extensions.Hosting;
using ValutaBot.App.MiniApp.Data;

namespace ValutaBot.MiniApp;

/// <summary>
/// Accumulates live m1 OHLCV candles from subminute_candles into historical_candles.
/// Runs every 65 seconds on weekdays (Mon-Fri, market hours UTC).
/// Caps each asset at 100,000 rows — oldest rows are deleted FIFO.
/// Keeps weekend OTC proxy data always fresh without any external API calls.
/// </summary>
public class HistoricalCandleAccumulatorService : BackgroundService
{
    private static readonly string[] BaseAssets = PriceFeed.TrackedForexPairs;
    private static readonly string[] Assets = BaseAssets.Select(PriceFeed.CandleKey).ToArray();
    private const int MaxCandlesPerAsset = 100_000;
    private const string Interval = "1m";
    private const int MaxStartupCatchupHours = 48;
    private DateTime _lastRollupMinuteUtc = DateTime.MinValue;
    private DateTime _lastFifoPruneUtc = DateTime.MinValue;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        BotLogger.Info("[HistoricalAccumulator] Started. Accumulating live m1 candles into historical_candles with strict grid snap.");

        // One-time startup catch-up: fill any multi-hour gap (up to 48h) directly from subminute_candles (s5)
        try
        {
            await CatchUpRecentGapsAsync(stoppingToken);
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[HistoricalAccumulator] Startup catch-up notice: {ex.Message}");
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            var now = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
                ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
                : DateTime.UtcNow;
            var targetClosedMinute = TruncateToMinute(now);
            var wakeUpAt = targetClosedMinute.AddMinutes(1).AddSeconds(5);
            var delay = wakeUpAt - now; // Wake up at 05 seconds past the minute to ensure s5 are flushed
            
            if (delay > TimeSpan.Zero) 
            {
                try { await Task.Delay(delay, stoppingToken); }
                catch (TaskCanceledException) { break; }
            }

            if (stoppingToken.IsCancellationRequested) break;

            try
            {
                now = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
                    ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
                    : DateTime.UtcNow;
                // OTC/PO trades 24/7; Forex is Mon-Fri market hours only
                bool isWeekday = PriceFeed.UsePocketOption || (now.DayOfWeek >= DayOfWeek.Monday && now.DayOfWeek <= DayOfWeek.Friday);
                bool isMarketOpen = PriceFeed.UsePocketOption || !(now.DayOfWeek == DayOfWeek.Friday && now.Hour >= 22);

                if (isWeekday && isMarketOpen)
                {
                    await RealtimeTickCollector.FlushAsync(stoppingToken);
                    DateTime startMinute = _lastRollupMinuteUtc == DateTime.MinValue || (targetClosedMinute - _lastRollupMinuteUtc) > TimeSpan.FromMinutes(15) || targetClosedMinute < _lastRollupMinuteUtc ? targetClosedMinute : _lastRollupMinuteUtc.AddMinutes(1);
                    for (var min = startMinute; min <= targetClosedMinute; min = min.AddMinutes(1))
                    {
                        await FlushAndSaveAsync(min);
                        _lastRollupMinuteUtc = min;
                    }

                    // Hourly conditional FIFO prune (replaces expensive 6x/min OFFSET 100000 sort)
                    if (DateTime.UtcNow - _lastFifoPruneUtc >= TimeSpan.FromHours(1))
                    {
                        await PruneFifoCapAsync(stoppingToken);
                        _lastFifoPruneUtc = DateTime.UtcNow;
                    }
                }
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[HistoricalAccumulator] Error: {ex.Message}");
            }
        }
    }

    private static async Task CatchUpRecentGapsAsync(CancellationToken ct)
    {
        if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;

        await using var conn = await DbConnectionFactory.OpenConnectionAsync(ct);
        DateTime nowTrunc = TruncateToMinute(DateTime.UtcNow);
        DateTime floorUtc = nowTrunc.AddHours(-MaxStartupCatchupHours);
        int totalBackfilled = 0;

        foreach (var asset in Assets)
        {
            try
            {
                DateTime? maxExisting = await conn.ExecuteScalarAsync<DateTime?>(
                    "SELECT MAX(open_time) FROM historical_candles WHERE asset = @Asset AND interval = @Interval;",
                    new { Asset = asset, Interval });

                DateTime startUtc = maxExisting.HasValue
                    ? (maxExisting.Value.Kind == DateTimeKind.Utc ? maxExisting.Value : maxExisting.Value.ToUniversalTime()).AddMinutes(1)
                    : floorUtc;
                if (startUtc < floorUtc) startUtc = floorUtc;
                if (startUtc >= nowTrunc) continue;

                int inserted = await conn.ExecuteAsync(@"
                    WITH s5 AS (
                        SELECT
                            date_trunc('minute', open_time) AS min_time,
                            open_time,
                            open_price,
                            high_price,
                            low_price,
                            close_price,
                            volume
                        FROM subminute_candles
                        WHERE asset = @Asset
                          AND interval = 's5'
                          AND open_time >= @StartUtc
                          AND open_time <  @EndUtc
                          AND open_price > 0 AND close_price > 0
                          AND high_price > 0 AND low_price > 0
                          AND high_price <= @MaxPrice
                    ),
                    agg AS (
                        SELECT DISTINCT ON (min_time)
                            min_time AS open_time,
                            FIRST_VALUE(open_price)  OVER (PARTITION BY min_time ORDER BY open_time ASC)  AS open,
                            MAX(high_price)          OVER (PARTITION BY min_time)                         AS high,
                            MIN(low_price)           OVER (PARTITION BY min_time)                         AS low,
                            FIRST_VALUE(close_price) OVER (PARTITION BY min_time ORDER BY open_time DESC) AS close,
                            SUM(GREATEST(volume, 0)) OVER (PARTITION BY min_time)                         AS volume
                        FROM s5
                        ORDER BY min_time, open_time ASC
                    )
                    INSERT INTO historical_candles (asset, interval, open_time, open, high, low, close, volume)
                    SELECT @Asset, @Interval, open_time, open, high, low, close, volume
                    FROM agg
                    WHERE high >= low
                    ON CONFLICT (asset, interval, open_time) DO NOTHING;",
                    new
                    {
                        Asset = asset,
                        Interval,
                        StartUtc = startUtc,
                        EndUtc = nowTrunc,
                        MaxPrice = PriceFeed.MaxAllowedPrice
                    }, commandTimeout: 30);

                totalBackfilled += inserted;
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[HistoricalAccumulator] Catch-up {asset}: {ex.Message}");
            }
        }

        if (totalBackfilled > 0)
        {
            BotLogger.Info($"[HistoricalAccumulator] Startup catch-up backfilled {totalBackfilled} missing 1m candles from subminute_candles.");
        }
    }

    private static async Task PruneFifoCapAsync(CancellationToken ct)
    {
        if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;

        await using var conn = await DbConnectionFactory.OpenConnectionAsync(ct);
        foreach (var asset in Assets)
        {
            try
            {
                DateTime? cutoffTime = await conn.ExecuteScalarAsync<DateTime?>(@"
                    SELECT open_time FROM historical_candles
                    WHERE asset = @Asset AND interval = @Interval
                    ORDER BY open_time DESC
                    OFFSET @MaxCandles LIMIT 1;",
                    new { Asset = asset, Interval, MaxCandles = MaxCandlesPerAsset }, commandTimeout: 15);

                if (cutoffTime.HasValue)
                {
                    await conn.ExecuteAsync(@"
                        DELETE FROM historical_candles
                        WHERE asset = @Asset AND interval = @Interval AND open_time <= @CutoffTime;",
                        new { Asset = asset, Interval, CutoffTime = cutoffTime.Value }, commandTimeout: 30);
                }
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[HistoricalAccumulator] FIFO prune {asset}: {ex.Message}");
            }
        }
    }

    private static async Task FlushAndSaveAsync(DateTime closedMinute)
    {
        await using var conn = await DbConnectionFactory.OpenConnectionAsync();

        int totalSaved = 0;

        foreach (var asset in Assets)
        {
            try
            {
                DateTime minStartUtc = closedMinute.Kind == DateTimeKind.Utc ? closedMinute : closedMinute.ToUniversalTime();
                // Aggregate s5 candles from the closed minute into one m1 candle
                var s5Rows = (await conn.QueryAsync<dynamic>(@"
                    SELECT open_price, high_price, low_price, close_price, volume
                    FROM subminute_candles
                    WHERE asset = @Asset
                      AND interval = 's5'
                      AND open_time >= @MinStart
                      AND open_time <  @MinEnd
                    ORDER BY open_time ASC
                ", new
                {
                    Asset    = asset,
                    MinStart = minStartUtc,
                    MinEnd   = minStartUtc.AddMinutes(1)
                })).AsList();

                if (s5Rows.Count == 0) continue;

                double open   = (double)s5Rows[0].open_price;
                double close  = (double)s5Rows[s5Rows.Count - 1].close_price;
                double high   = double.MinValue;
                double low    = double.MaxValue;
                double volume = 0;

                foreach (var r in s5Rows)
                {
                    double h = (double)r.high_price;
                    double l = (double)r.low_price;
                    double v = (double)r.volume;
                    if (h > high && h <= PriceFeed.MaxAllowedPrice) high = h;
                    if (l < low && l > 0) low = l;
                    if (v > 0 && !double.IsNaN(v) && !double.IsInfinity(v)) volume += v;
                }

                if (open <= 0 || open > PriceFeed.MaxAllowedPrice || close <= 0 || close > PriceFeed.MaxAllowedPrice || high < low)
                    continue;

                // ON CONFLICT DO NOTHING — safe to re-run without duplicating
                int affected = await conn.ExecuteAsync(@"
                    INSERT INTO historical_candles (asset, interval, open_time, open, high, low, close, volume)
                    VALUES (@Asset, @Interval, @OpenTime, @Open, @High, @Low, @Close, @Volume)
                    ON CONFLICT (asset, interval, open_time) DO NOTHING
                ", new
                {
                    Asset    = asset,
                    Interval,
                    OpenTime = minStartUtc,
                    Open     = open,
                    High     = high,
                    Low      = low,
                    Close    = close,
                    Volume   = volume
                });

                if (affected <= 0) continue;

                totalSaved++;
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[HistoricalAccumulator] {asset}: {ex.Message}");
            }
        }

        if (totalSaved > 0)
            BotLogger.Info($"[HistoricalAccumulator] +{totalSaved} m1 candles saved for {closedMinute:HH:mm} UTC.");
    }

    private static DateTime TruncateToMinute(DateTime dt)
        => new(dt.Year, dt.Month, dt.Day, dt.Hour, dt.Minute, 0, DateTimeKind.Utc);
}
