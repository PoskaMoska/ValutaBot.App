using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Hosting;
using ValutaBot.App.MiniApp.Data.Repositories;
using ValutaBot.MiniApp.Services;
using Dapper;
using Npgsql;

namespace ValutaBot.MiniApp;

public class PendingTradeVerificationService : BackgroundService
{
    private static readonly TimeSpan _checkInterval = TimeSpan.FromSeconds(5);
    // 5 concurrent verification tasks bounds pool consumption while handling 100+ trades/sec
    private static readonly SemaphoreSlim _verificationSemaphore = new(5);
    // Short-lived cache of trades awaiting broker candle flush to prevent Head-of-Line blocking
    private static readonly ConcurrentDictionary<string, DateTime> _awaitingCandleUntil = new();

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try { await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken); }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }

        await using var leaderLock = new PostgresDistributedLock("valutabot_trade_verifier_leader");
        await leaderLock.WaitAcquireAsync(TimeSpan.FromSeconds(3), stoppingToken);
        if (stoppingToken.IsCancellationRequested) return;

        // Сброс зависших блокировок только после подтвержденного получения статуса Leader
        try
        {
            await TradeRepository.ResetAllOrphanedClaimsAsync();
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[PendingVerifier] Initial claim reset warning: {ex.Message}");
        }

        BotLogger.Info("[PendingVerifier] Started as active leader. Sweeping pending trades every 5s for strict grid verification.");
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                if (!leaderLock.IsHeld)
                {
                    if (!await leaderLock.TryAcquireAsync(stoppingToken))
                    {
                        await leaderLock.WaitAcquireAsync(TimeSpan.FromSeconds(3), stoppingToken);
                    }
                }

                try { await SweepExpiredTradesAsync(stoppingToken); }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
                catch (Exception ex) { BotLogger.Warn($"[PendingVerifier] Sweep error: {ex.Message}"); }

                try
                {
                    DateTime refTime = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
                        ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
                        : DateTime.UtcNow;
                    await WeekendShadowExperimentService.VerifyPendingWeekendExperimentsAsync(refTime, stoppingToken);
                    await PaperTradingService.VerifyPendingPaperTradesAsync(refTime, stoppingToken);
                    await UserSignalTrackingService.VerifyPendingUserSignalsAsync(refTime, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
                catch (Exception ex) { BotLogger.Warn($"[WeekendExp/PaperVerifier] Sweep error: {ex.Message}"); }

                await Task.Delay(_checkInterval, stoppingToken);
            }
        }
        finally
        {
            if (leaderLock.IsHeld)
            {
                try
                {
                    await TradeRepository.ResetAllOrphanedClaimsAsync();
                    BotLogger.Info("[PendingVerifier] Gracefully released all claimed_at locks on service shutdown.");
                }
                catch (Exception ex)
                {
                    BotLogger.Warn($"[PendingVerifier] Failed to release claims on shutdown: {ex.Message}");
                }
            }
            _awaitingCandleUntil.Clear();
            await leaderLock.ReleaseAsync();
        }
    }

    private static async Task SweepExpiredTradesAsync(CancellationToken ct)
    {
        var nowUtc = DateTime.UtcNow;
        foreach (var kvp in _awaitingCandleUntil)
        {
            if (kvp.Value < nowUtc) _awaitingCandleUntil.TryRemove(kvp.Key, out _);
        }
        if (_awaitingCandleUntil.Count > 1000) _awaitingCandleUntil.Clear();

        List<SignalTracker.PredictionRecord> expired;
        DateTime currentRefTime = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        // Передаем активные ключи _awaitingCandleUntil, чтобы база НЕ клеймила ожидающие свечей сделки
        var activeAwaitingIds = _awaitingCandleUntil.Where(kvp => kvp.Value > nowUtc).Select(kvp => kvp.Key).ToList();
        try 
        { 
            expired = await TradeRepository.GetPendingTradesToVerifyAsync(
                currentRefTime.AddSeconds(-4), 
                limit: 30, 
                excludeIds: activeAwaitingIds); 
        }
        catch (Exception ex) 
        { 
            BotLogger.Warn($"[PendingVerifier] Could not load pending trades: {ex.Message}"); 
            return; 
        }

        if (expired.Count == 0) return;

        var tasks = new List<Task>();

        foreach (var record in expired)
        {
            if (ct.IsCancellationRequested) break;

            tasks.Add(Task.Run(async () =>
            {
                bool acquired = false;
                try
                {
                    await _verificationSemaphore.WaitAsync(ct).ConfigureAwait(false);
                    acquired = true;
                    await VerifyTradeAsync(record, ct);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    await TradeRepository.ReleasePendingTradeClaimAsync(record.Id);
                }
                catch (Exception ex)
                {
                    BotLogger.Warn($"[PendingVerifier] Failed to verify {record.Id}: {ex.Message}");
                    await TradeRepository.ReleasePendingTradeClaimAsync(record.Id);
                }
                finally
                {
                    if (acquired)
                    {
                        _verificationSemaphore.Release();
                    }
                }
            }, CancellationToken.None));
        }
        
        try
        {
            await Task.WhenAll(tasks.Select(t => t.ContinueWith(_ => Task.CompletedTask)));
        }
        catch { }
    }

    private static async Task VerifyTradeAsync(SignalTracker.PredictionRecord record, CancellationToken ct = default)
    {
        // 1. ПЕРВООЧЕРЕДНАЯ ВАЛИДАЦИЯ EntryPrice (исключает деление на 0 в MFE/MAE и PnL)
        if (record.EntryPrice <= 1e-8 || double.IsNaN(record.EntryPrice) || double.IsInfinity(record.EntryPrice))
        {
            BotLogger.Warn($"[PendingVerifier] Invalid EntryPrice {record.EntryPrice} for trade {record.Id} — discarding.");
            await TradeRepository.DeletePendingTradeAsync(record.Id);
            _awaitingCandleUntil.TryRemove(record.Id, out _);
            return;
        }

        double? exitPrice = null;
        bool dbFailed = false;
        string verifyInterval = "s5"; 
        
        DateTime currentRefTime = PriceFeed.UsePocketOption && PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
            ? PocketOptionWebSocketStream.GetBrokerTimeUtc()
            : DateTime.UtcNow;
        double physicalSecondsOverdue = (DateTime.UtcNow - record.VerifyAt.ToUniversalTime()).TotalSeconds;

        DateTime createdUtc = record.CreatedAt.Kind == DateTimeKind.Utc ? record.CreatedAt : record.CreatedAt.ToUniversalTime();
        DateTime verifyUtc = record.VerifyAt.Kind == DateTimeKind.Utc ? record.VerifyAt : record.VerifyAt.ToUniversalTime();
        long s5Ticks = TimeSpan.FromSeconds(5).Ticks;
        DateTime createdBucket = new DateTime(createdUtc.Ticks - (createdUtc.Ticks % s5Ticks), DateTimeKind.Utc);
        DateTime targetGrid = new DateTime(verifyUtc.Ticks - (verifyUtc.Ticks % s5Ticks), DateTimeKind.Utc);
        if (targetGrid <= createdBucket) targetGrid = createdBucket.AddSeconds(5);

        // Settle on Pocket Option OTC candle stream ("{ASSET}_PO").
        string cleanAsset = PriceFeed.CandleKey(record.Asset);

        try
        {
            await ValutaBot.App.MiniApp.Data.DbConnectionFactory.WithRetryAsync(async conn =>
            {
                exitPrice = await FindStrictS5ClosePriceAsync(
                    conn, cleanAsset, targetGrid, includeWeekendArchiveFallback: false, ct);

                // Calculate excursion (MFE / MAE) during trade lifetime [createdBucket, targetGrid] via Index Seek on UNIQUE(asset, interval, open_time)
                if (exitPrice.HasValue && exitPrice.Value > 1e-8 && !double.IsNaN(exitPrice.Value) && !double.IsInfinity(exitPrice.Value))
                {
                    try
                    {
                        var exc = await conn.QueryFirstOrDefaultAsync<(double? max_high, double? min_low)>(new CommandDefinition(@"
                            SELECT MAX(high_price) as max_high, MIN(low_price) as min_low
                            FROM subminute_candles
                            WHERE asset = @Asset
                              AND interval = @Interval
                              AND open_time >= @CreatedUtc
                              AND open_time <= @TargetUtc
                        ", new { 
                            Asset = cleanAsset, 
                            Interval = verifyInterval, 
                            CreatedUtc = createdBucket, 
                            TargetUtc = targetGrid 
                        }, cancellationToken: ct, commandTimeout: 8));

                        double exitVal = exitPrice.Value;
                        double excMax = exc.max_high.HasValue && !double.IsNaN(exc.max_high.Value) && !double.IsInfinity(exc.max_high.Value) 
                            ? exc.max_high.Value 
                            : exitVal;
                        double excMin = exc.min_low.HasValue && !double.IsNaN(exc.min_low.Value) && !double.IsInfinity(exc.min_low.Value) 
                            ? exc.min_low.Value 
                            : exitVal;
                        double maxH = Math.Max(excMax, Math.Max(exitVal, record.EntryPrice));
                        double minL = Math.Min(excMin, Math.Min(exitVal, record.EntryPrice));

                        if (!string.IsNullOrEmpty(record.Direction) && record.Direction.EndsWith("BUY"))
                        {
                            record.MaxFavorableBps = Math.Round((maxH - record.EntryPrice) / record.EntryPrice * 10000.0, 2);
                            record.MaxAdverseBps = Math.Round((record.EntryPrice - minL) / record.EntryPrice * 10000.0, 2);
                        }
                        else if (!string.IsNullOrEmpty(record.Direction) && record.Direction.EndsWith("PUT"))
                        {
                            record.MaxFavorableBps = Math.Round((record.EntryPrice - minL) / record.EntryPrice * 10000.0, 2);
                            record.MaxAdverseBps = Math.Round((maxH - record.EntryPrice) / record.EntryPrice * 10000.0, 2);
                        }
                    }
                    catch (Exception exMfe)
                    {
                        BotLogger.Warn($"[PendingVerifier] MFE/MAE calculation warning: {exMfe.Message}");
                    }
                }
            }, ct);
            dbFailed = false;
        }
        catch (Exception ex)
        {
            dbFailed = true;
            BotLogger.Warn($"[PendingVerifier] DB fetch failed: {ex.Message}");
        }

        // Fast-path In-Memory fallback: if DB writer is buffering ticks (micro-batching lag 250-400ms),
        // OR if DB fetch failed/timed out, inspect the real-time in-memory ring buffer directly.
        if (!exitPrice.HasValue || exitPrice.Value <= 1e-8 || double.IsNaN(exitPrice.Value) || double.IsInfinity(exitPrice.Value))
        {
            try
            {
                var recentCandles = await RealtimeTickCollector.GetRecentCandles(cleanAsset, verifyInterval, 10);
                if (recentCandles != null && recentCandles.Length > 0)
                {
                    var match = recentCandles.FirstOrDefault(c =>
                        Math.Abs((c.Timestamp.AddSeconds(5) - targetGrid).TotalSeconds) <= 2.5);
                    if (match != null && match.Close > 1e-8 && !double.IsNaN(match.Close) && !double.IsInfinity(match.Close))
                    {
                        exitPrice = match.Close;
                        dbFailed = false; // Successfully resolved via fast-path ring buffer!
                    }
                }
            }
            catch (Exception exCollector)
            {
                BotLogger.Warn($"[PendingVerifier] In-memory RealtimeTickCollector lookup error: {exCollector.Message}");
            }
        }

        if (!exitPrice.HasValue || exitPrice.Value <= 1e-8 || double.IsNaN(exitPrice.Value) || double.IsInfinity(exitPrice.Value))
        {
            if (dbFailed)
            {
                // Освобождаем claimed_at, чтобы сделка сразу повторилась на следующем тике с новым коннектом
                await TradeRepository.ReleasePendingTradeClaimAsync(record.Id);
                _awaitingCandleUntil.TryRemove(record.Id, out _);
                return;
            }

            if (physicalSecondsOverdue >= 120)
            {
                // SRE-FIX: Do NOT silently delete the trade! Archive into trade_outcomes with cancelled status
                // to maintain audit trail and dataset integrity across container restarts/gaps.
                BotLogger.Warn($"[PendingVerifier] REBOOT/GAP TIMEOUT: trade {record.Id} ({record.Asset}/{record.Timeframe}) lacked s5 candles during downtime. Archiving outcome.");

                var staleOutcome = new TradeOutcomeRecord
                {
                    Id = record.Id,
                    Asset = record.Asset,
                    Timeframe = record.Timeframe,
                    Direction = record.Direction,
                    Probability = record.Probability,
                    EntryPrice = record.EntryPrice,
                    ExitPrice = record.EntryPrice,
                    PnlBps = 0.0,
                    WasWin = null, // Cancelled / unresolved due to downtime
                    ReasoningText = "CANCELLED_DUE_TO_CONTAINER_REBOOT_OR_FEED_DOWNTIME",
                    CreatedAt = record.CreatedAt.ToString("o"),
                    VerifiedAt = DateTime.UtcNow.ToString("o"),
                    TaDirection = record.SourceDirections.GetValueOrDefault("TechAnalysis", "NEUTRAL"),
                    MlDirection = record.SourceDirections.GetValueOrDefault("NeuralBrain", record.SourceDirections.GetValueOrDefault("LIGHTGBM", "NEUTRAL")),
                    SmcDirection = record.SourceDirections.GetValueOrDefault("SMC", "NEUTRAL"),
                    DynamicHorizon = record.DynamicHorizon,
                    MarketRegime = record.MarketRegime,
                    VelocityRegime = record.VelocityRegime,
                    AtrAtSignal = record.AtrAtSignal,
                    AdxAtSignal = record.AdxAtSignal,
                    RsiAtSignal = record.RsiAtSignal,
                    HigherTfAligned = record.HigherTfAligned,
                    MinutesToNews = record.MinutesToNews,
                    FeaturesJson = record.FeaturesJson,
                    SmcBosDir = record.SmcBosDir,
                    SmcHasOb = record.SmcHasOb,
                    SmcHasFvg = record.SmcHasFvg,
                    OfDeltaRatio = record.OfDeltaRatio,
                    OfState = record.OfState,
                    TaTelemetry = record.TaTelemetry,
                    MlTelemetry = record.MlTelemetry,
                    SmcTelemetry = record.SmcTelemetry,
                    CrowdSentiment = record.CrowdSentiment,
                    Payout = record.Payout
                };

                await TradeRepository.SaveTradeOutcomeAsync(staleOutcome, record.Id);
                _awaitingCandleUntil.TryRemove(record.Id, out _);
            }
            else
            {
                // Broker candle is in transit (WebSocket latency or DB flush delay).
                // Protect fidelity: wait for the correct expiry candle rather than picking an older bar!
                _awaitingCandleUntil[record.Id] = DateTime.UtcNow.AddSeconds(3);
                await TradeRepository.DeferPendingTradeClaimAsync(record.Id, seconds: 3);
            }
            return;
        }

        _awaitingCandleUntil.TryRemove(record.Id, out _);

        // Guard: NEUTRAL / SHADOW_NEUTRAL сигнал не несёт обучающей информации
        if (record.Direction is "NEUTRAL" or "SHADOW_NEUTRAL")
        {
            BotLogger.Warn($"[PendingVerifier] {record.Direction} direction for {record.Id} — skipping, deleting.");
            await TradeRepository.DeletePendingTradeAsync(record.Id);
            return;
        }

        double rawPriceDiff = (exitPrice.Value - record.EntryPrice) / record.EntryPrice;
        bool isExactDoji = Math.Abs(rawPriceDiff) < 1e-8; // entry == exit
        
        record.ExitPrice = exitPrice.Value;
        
        bool isBuy = !string.IsNullOrEmpty(record.Direction) && record.Direction.EndsWith("BUY");
        bool isPut = !string.IsNullOrEmpty(record.Direction) && record.Direction.EndsWith("PUT");

        if (record.Direction is "HOLD" or "SHADOW_HOLD") 
        {
            record.WasCorrect = null; // Neutral HOLD sample
            record.PnlBps = 0.0;
        } 
        else if (isExactDoji)
        {
            // POCKET OPTION AT-THE-MONEY (ATM) TIE RULE:
            // In binary options on Pocket Option, an exact tie (Entry == Exit) refunds the stake (neither win nor loss).
            // WasCorrect MUST be null for BUY and PUT contracts, with PnL = 0 bps.
            record.WasCorrect = null;
            record.PnlBps = 0.0;
        }
        else 
        {
            record.WasCorrect = (isBuy && exitPrice.Value > record.EntryPrice)
                             || (isPut && exitPrice.Value < record.EntryPrice);

            // Financial PnL Invariant:
            // BUY: Profit when Exit > Entry
            // PUT: Profit when Exit < Entry (rawPriceDiff is negative, so pnl = -rawPriceDiff * 10000)
            double effectivePnlDiff = isPut ? -rawPriceDiff : rawPriceDiff;
            record.PnlBps = Math.Round(effectivePnlDiff * 10000.0, 2);
        }

        if (record.WasCorrect.HasValue && record.Direction is "BUY" or "PUT")
        {
            PairRegimeMemory.RecordOutcome(record.Asset, record.Timeframe, record.WasCorrect.Value);
        }

        if (record.WasCorrect.HasValue && record.Direction is "BUY" or "PUT" or "SHADOW_BUY" or "SHADOW_PUT")
        {
            CusumRegimeGuard.Shared.RecordVerifiedFxOutcome(
                record.Asset,
                record.IsOtc,
                record.MlProb,
                record.WasCorrect.Value,
                DateTime.UtcNow);
        }

        // Rule 1 Click-Delay Telemetry: capture exact broker prices at +1s/+2s/+3s/+5s after signal
        // from the in-memory tick ring buffer to measure real-world user reaction decay without DB overhead.
        if (isBuy || isPut)
        {
            EnrichClickDelayTelemetry(record, isBuy, exitPrice.Value);
        }

        await TradeOutcomeTracker.OnTradeVerifiedAsync(record);
        // Note: SaveTradeOutcomeAsync already deletes pending trade by ID atomically in the same SQL batch

        string resultStr = record.WasCorrect.HasValue 
            ? (record.WasCorrect.Value ? "WIN" : "LOSS") 
            : (isExactDoji ? "TIE(REFUND)" : "HOLD");
        BotLogger.Info($"[PendingVerifier] {record.Id}: {record.Direction} {record.Asset}/{record.Timeframe} -> {resultStr} @ {exitPrice.Value} (Target: {record.VerifyAt:HH:mm:ss}, PnL: {record.PnlBps:+#0.00;-#0.00;0.00} bps)");
    }

    private static void EnrichClickDelayTelemetry(SignalTracker.PredictionRecord record, bool isBuy, double baseExitPrice)
    {
        try
        {
            var createdUtc = record.CreatedAt.Kind == DateTimeKind.Utc ? record.CreatedAt : record.CreatedAt.ToUniversalTime();
            var verifyUtc = record.VerifyAt.Kind == DateTimeKind.Utc ? record.VerifyAt : record.VerifyAt.ToUniversalTime();
            if (verifyUtc <= createdUtc) return;

            var delays = new Dictionary<string, object>(8);
            int[] lags = [1, 2, 3, 5];
            foreach (int lag in lags)
            {
                if (createdUtc.AddSeconds(lag) >= verifyUtc) continue;
                var delayedEntry = RealtimeTickCollector.TryGetTickPriceAtOrBefore(record.Asset, createdUtc.AddSeconds(lag), maxAgeSeconds: 6.0);
                if (!delayedEntry.HasValue || delayedEntry.Value <= 1e-8) continue;

                // Fixed-expiry PnL (same expiry timestamp as signal)
                double fixedDiff = (baseExitPrice - delayedEntry.Value) / delayedEntry.Value;
                if (Math.Abs(fixedDiff) >= 1e-8)
                {
                    bool fixedWin = isBuy ? baseExitPrice > delayedEntry.Value : baseExitPrice < delayedEntry.Value;
                    delays[$"fix_{lag}s"] = fixedWin ? 1 : 0;
                }
                // Rolling-expiry PnL (PO style: entry = T0+lag, expiry = VerifyAt+lag, when tick already arrived)
                if (DateTime.UtcNow >= verifyUtc.AddSeconds(lag))
                {
                    var delayedExit = RealtimeTickCollector.TryGetTickPriceAtOrBefore(record.Asset, verifyUtc.AddSeconds(lag), maxAgeSeconds: 6.0);
                    if (delayedExit.HasValue && delayedExit.Value > 1e-8)
                    {
                        double rollDiff = (delayedExit.Value - delayedEntry.Value) / delayedEntry.Value;
                        if (Math.Abs(rollDiff) >= 1e-8)
                        {
                            bool rollWin = isBuy ? delayedExit.Value > delayedEntry.Value : delayedExit.Value < delayedEntry.Value;
                            delays[$"roll_{lag}s"] = rollWin ? 1 : 0;
                        }
                    }
                }
            }

            if (delays.Count == 0) return;

            var root = string.IsNullOrWhiteSpace(record.MlTelemetry)
                ? new Dictionary<string, object?>()
                : (System.Text.Json.JsonSerializer.Deserialize<Dictionary<string, object?>>(record.MlTelemetry) ?? new Dictionary<string, object?>());
            root["click_delay"] = delays;
            record.MlTelemetry = System.Text.Json.JsonSerializer.Serialize(root);
        }
        catch
        {
            // Best-effort telemetry: never block trade verification
        }
    }

    internal static async Task<double?> FindStrictS5ClosePriceAsync(
        NpgsqlConnection conn,
        string candleAsset,
        DateTime targetGridUtc,
        bool includeWeekendArchiveFallback = false,
        CancellationToken ct = default)
    {
        DateTime grid = targetGridUtc.Kind == DateTimeKind.Utc ? targetGridUtc : targetGridUtc.ToUniversalTime();
        DateTime minUtc = grid.AddSeconds(-15);
        DateTime maxUtc = grid.AddSeconds(5);

        const string primarySql = @"
            SELECT close_price
            FROM (
                SELECT close_price, open_time
                FROM subminute_candles
                WHERE asset = @Asset AND interval = 's5'
                  AND open_time >= @MinUtc
                  AND open_time <= @MaxUtc
                ORDER BY open_time DESC
                LIMIT 5
            ) sub
            WHERE open_time + INTERVAL '5 seconds' >= @TargetGrid - INTERVAL '1500 milliseconds'
              AND open_time + INTERVAL '5 seconds' <= @TargetGrid + INTERVAL '3000 milliseconds'
            ORDER BY ABS(EXTRACT(EPOCH FROM (open_time + INTERVAL '5 seconds' - @TargetGrid))) ASC
            LIMIT 1;";

        var price = await conn.QueryFirstOrDefaultAsync<double?>(new CommandDefinition(primarySql, new
        {
            Asset = candleAsset,
            MinUtc = minUtc,
            MaxUtc = maxUtc,
            TargetGrid = grid
        }, cancellationToken: ct, commandTimeout: 8));

        if ((price == null || price.Value <= 1e-8) && includeWeekendArchiveFallback)
        {
            const string archiveSql = @"
                SELECT close_price
                FROM (
                    SELECT close_price, open_time
                    FROM weekend_otc_candles
                    WHERE asset = @Asset AND interval = 's5'
                      AND open_time >= @MinUtc
                      AND open_time <= @MaxUtc
                    ORDER BY open_time DESC
                    LIMIT 5
                ) sub
                WHERE open_time + INTERVAL '5 seconds' >= @TargetGrid - INTERVAL '1500 milliseconds'
                  AND open_time + INTERVAL '5 seconds' <= @TargetGrid + INTERVAL '3000 milliseconds'
                ORDER BY ABS(EXTRACT(EPOCH FROM (open_time + INTERVAL '5 seconds' - @TargetGrid))) ASC
                LIMIT 1;";

            price = await conn.QueryFirstOrDefaultAsync<double?>(new CommandDefinition(archiveSql, new
            {
                Asset = candleAsset,
                MinUtc = minUtc,
                MaxUtc = maxUtc,
                TargetGrid = grid
            }, cancellationToken: ct, commandTimeout: 8));
        }

        return price;
    }
}
