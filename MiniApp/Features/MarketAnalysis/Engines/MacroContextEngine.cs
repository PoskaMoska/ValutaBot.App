using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Dapper;
using ValutaBot.App.MiniApp.Data;

namespace ValutaBot.MiniApp.Features.MarketAnalysis.Engines
{
    public record DayLevelAnchors(
        double DayHigh,
        double DayLow,
        double DayRangePositionPct,
        double DistToDayHighBps,
        double DistToDayLowBps,
        double AsianHigh,
        double AsianLow,
        double DistToAsianHighBps,
        double DistToAsianLowBps
    );

    public record DollarBasketMetrics(
        double DxyMomentum1mBps,
        double DxyMomentum5mBps,
        double BasketSyncScore,
        double DxyMomentum5sBps = 0.0,
        double DxyMomentum15sBps = 0.0,
        double DxyMomentum30sBps = 0.0,
        double BasketSync5sScore = 0.5,
        double PeerDxyMomentum1mBps = 0.0,
        double PeerDxyMomentum5mBps = 0.0,
        double BasketDispersion1mBps = 0.0,
        double TriangularDevBps = 0.0
    );

    /// <summary>
    /// Computes macro-market context:
    /// 1. Day-level liquidity anchors (PDH, PDL, Asian Range, Day Position) with in-memory TTL caching.
    /// 2. Synthetic Dollar Index (DXY) momentum and cross-pair synchronization across major currency pairs.
    /// </summary>
    public static class MacroContextEngine
    {
        private record DbAnchorsDto(double? day_high, double? day_low, double? asian_high, double? asian_low);
        // ── 1. Day-Level Anchors Cache ─────────────────────────────────────────────
        private static readonly ConcurrentDictionary<string, (DayLevelAnchors anchors, DateTime expiry)> _dayAnchorsCache = new();

        public static async Task<DayLevelAnchors> GetDayLevelAnchorsAsync(string asset, double currentPrice)
        {
            string cleanAsset = ValutaBot.MiniApp.PriceFeed.BaseAsset(asset);
            string candleKey = ValutaBot.MiniApp.PriceFeed.CandleKey(cleanAsset);
            bool isOtc = ValutaBot.MiniApp.PriceFeed.UsePocketOption
                && ValutaBot.MiniApp.PocketOptionWebSocketStream.IsCurrentlyOtc(cleanAsset);
            string cacheKey = isOtc ? $"{candleKey}:otc" : $"{candleKey}:fx";
            var now = DateTime.UtcNow;

            if (_dayAnchorsCache.TryGetValue(cacheKey, out var cached) && now < cached.expiry)
            {
                // Update live distances using current live price
                double posPct = (cached.anchors.DayHigh > cached.anchors.DayLow)
                    ? Math.Clamp((currentPrice - cached.anchors.DayLow) / (cached.anchors.DayHigh - cached.anchors.DayLow), 0.0, 1.0)
                    : 0.5;
                double safeCurrentPrice = Math.Max(1e-6, currentPrice);
                double distHigh = Math.Round((cached.anchors.DayHigh - currentPrice) / safeCurrentPrice * 10000, 2);
                double distLow = Math.Round((currentPrice - cached.anchors.DayLow) / safeCurrentPrice * 10000, 2);
                double distAsiaH = cached.anchors.AsianHigh > 0 ? Math.Round((cached.anchors.AsianHigh - currentPrice) / safeCurrentPrice * 10000, 2) : 0.0;
                double distAsiaL = cached.anchors.AsianLow > 0 ? Math.Round((currentPrice - cached.anchors.AsianLow) / safeCurrentPrice * 10000, 2) : 0.0;

                return cached.anchors with {
                    DayRangePositionPct = Math.Round(posPct, 3),
                    DistToDayHighBps = distHigh,
                    DistToDayLowBps = distLow,
                    DistToAsianHighBps = distAsiaH,
                    DistToAsianLowBps = distAsiaL
                };
            }

            try
            {
                DateTime dayStartUtc = new DateTime(now.Year, now.Month, now.Day, 0, 0, 0, DateTimeKind.Utc);
                DateTime asianEndUtc = dayStartUtc.AddHours(8);

                using var conn = DbConnectionFactory.GetConnection();
                await conn.OpenAsync();

                var row = await conn.QueryFirstOrDefaultAsync<DbAnchorsDto>(@"
                    SELECT 
                        MAX(high_price) as day_high, 
                        MIN(low_price) as day_low,
                        MAX(CASE WHEN open_time < @AsianEnd THEN high_price ELSE NULL END) as asian_high,
                        MIN(CASE WHEN open_time < @AsianEnd THEN low_price ELSE NULL END) as asian_low
                    FROM subminute_candles 
                    WHERE asset = @Asset 
                      AND interval = '1min'
                      AND open_time >= @DayStart
                      AND is_otc = @IsOtc;
                ", new { Asset = candleKey, DayStart = dayStartUtc, AsianEnd = asianEndUtc, IsOtc = isOtc });

                double dayH = row?.day_high ?? currentPrice;
                double dayL = row?.day_low ?? currentPrice;
                double asiaH = row?.asian_high ?? 0.0;
                double asiaL = row?.asian_low ?? 0.0;

                if (dayH < currentPrice) dayH = currentPrice;
                if (dayL > currentPrice) dayL = currentPrice;

                double posPct = (dayH > dayL) ? Math.Clamp((currentPrice - dayL) / (dayH - dayL), 0.0, 1.0) : 0.5;
                double safePrice = Math.Max(1e-6, currentPrice);
                double distHigh = Math.Round((dayH - currentPrice) / safePrice * 10000, 2);
                double distLow = Math.Round((currentPrice - dayL) / safePrice * 10000, 2);
                double distAsiaH = asiaH > 0 ? Math.Round((asiaH - currentPrice) / safePrice * 10000, 2) : 0.0;
                double distAsiaL = asiaL > 0 ? Math.Round((currentPrice - asiaL) / safePrice * 10000, 2) : 0.0;

                var anchors = new DayLevelAnchors(
                    DayHigh: dayH,
                    DayLow: dayL,
                    DayRangePositionPct: Math.Round(posPct, 3),
                    DistToDayHighBps: distHigh,
                    DistToDayLowBps: distLow,
                    AsianHigh: asiaH,
                    AsianLow: asiaL,
                    DistToAsianHighBps: distAsiaH,
                    DistToAsianLowBps: distAsiaL
                );

                _dayAnchorsCache[cacheKey] = (anchors, now.AddSeconds(60));
                return anchors;
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[MacroContext] Day anchors fetch failed for {candleKey}: {ex.Message}");
                return new DayLevelAnchors(currentPrice, currentPrice, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
            }
        }

        // ── 2. Synthetic Dollar Basket Tracker ─────────────────────────────────────
        private static readonly ConcurrentDictionary<string, Queue<(DateTime time, double price)>> _priceHistory = new();
        private static readonly object _basketLock = new();

        public static void UpdatePrice(string asset, double price, DateTime timeUtc)
        {
            if (price <= 0) return;
            string clean = ValutaBot.MiniApp.PriceFeed.BaseAsset(asset);
            
            var queue = _priceHistory.GetOrAdd(clean, _ => new Queue<(DateTime, double)>());
            lock (_basketLock)
            {
                queue.Enqueue((timeUtc, price));
                // Prune records older than 10 minutes
                var cutoff = timeUtc.AddMinutes(-10);
                while (queue.Count > 0 && queue.Peek().time < cutoff)
                {
                    queue.Dequeue();
                }
            }
        }

        public static DollarBasketMetrics ComputeDollarBasketMetrics(DateTime? asOfUtc = null, string? excludeAsset = null)
        {
            var snapshots = new Dictionary<string, (DateTime time, double price)[]>(StringComparer.OrdinalIgnoreCase);
            string[] trackedPairs = { "EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF" };
            lock (_basketLock)
            {
                foreach (var pair in trackedPairs)
                {
                    if (_priceHistory.TryGetValue(pair, out var queue) && queue.Count >= 2)
                        snapshots[pair] = queue.ToArray();
                }
            }
            DateTime refNow = asOfUtc ?? (
                ValutaBot.MiniApp.PriceFeed.UsePocketOption && ValutaBot.MiniApp.PocketOptionWebSocketStream.LastBrokerTickUtc != DateTime.MinValue
                    ? ValutaBot.MiniApp.PocketOptionWebSocketStream.GetBrokerTimeUtc()
                    : DateTime.UtcNow);
            var metrics = ComputeMetricsFromSnapshots(refNow, snapshots, excludeAsset);
            if (!string.IsNullOrWhiteSpace(excludeAsset))
            {
                double triDev = ComputeTriangularCrossDevBps(excludeAsset, refNow);
                if (Math.Abs(triDev) > 1e-6)
                {
                    metrics = metrics with { TriangularDevBps = triDev };
                }
            }
            return metrics;
        }

        /// <summary>
        /// Computes real-time Triangular Cross Parity discrepancy (in bps, demeaned by rolling 5-min median)
        /// for EURJPY, GBPJPY, AUDJPY, and EURGBP against their two liquid USD legs.
        /// Positive value = cross is overpriced relative to synthetic legs (expect mean-reversion PUT).
        /// Negative value = cross is underpriced relative to synthetic legs (expect mean-reversion BUY).
        /// </summary>
        public static double ComputeTriangularCrossDevBps(string asset, DateTime refNow)
        {
            string clean = ValutaBot.MiniApp.PriceFeed.BaseAsset(asset);
            string legA, legB;
            bool divide;
            if (string.Equals(clean, "EURJPY", StringComparison.OrdinalIgnoreCase)) { legA = "EURUSD"; legB = "USDJPY"; divide = false; }
            else if (string.Equals(clean, "GBPJPY", StringComparison.OrdinalIgnoreCase)) { legA = "GBPUSD"; legB = "USDJPY"; divide = false; }
            else if (string.Equals(clean, "AUDJPY", StringComparison.OrdinalIgnoreCase)) { legA = "AUDUSD"; legB = "USDJPY"; divide = false; }
            else if (string.Equals(clean, "EURGBP", StringComparison.OrdinalIgnoreCase)) { legA = "EURUSD"; legB = "GBPUSD"; divide = true; }
            else return 0.0;

            (DateTime time, double price)[]? crossArr = null, aArr = null, bArr = null;
            lock (_basketLock)
            {
                if (_priceHistory.TryGetValue(clean, out var qC) && qC.Count >= 10) crossArr = qC.ToArray();
                if (_priceHistory.TryGetValue(legA, out var qA) && qA.Count >= 10) aArr = qA.ToArray();
                if (_priceHistory.TryGetValue(legB, out var qB) && qB.Count >= 10) bArr = qB.ToArray();
            }
            if (crossArr == null || aArr == null || bArr == null) return 0.0;

            static bool TryPriceAt((DateTime time, double price)[] arr, DateTime t, double maxStaleSec, out double price)
            {
                price = 0.0;
                int lo = 0, hi = arr.Length - 1, best = -1;
                while (lo <= hi)
                {
                    int mid = (lo + hi) >> 1;
                    if (arr[mid].time <= t) { best = mid; lo = mid + 1; }
                    else hi = mid - 1;
                }
                if (best < 0 || arr[best].price <= 0) return false;
                if ((t - arr[best].time).TotalSeconds > maxStaleSec) return false;
                price = arr[best].price;
                return true;
            }

            if (!TryPriceAt(crossArr, refNow, 12.0, out double pCross)
                || !TryPriceAt(aArr, refNow, 12.0, out double pA)
                || !TryPriceAt(bArr, refNow, 12.0, out double pB))
                return 0.0;

            double synthNow = divide ? (pA / pB) : (pA * pB);
            if (synthNow <= 0 || !double.IsFinite(synthNow)) return 0.0;
            double discNow = Math.Log(pCross / synthNow) * 10000.0;

            // Sample rolling 5-minute baseline (every 5 seconds, up to 60 points) to remove broker markup bias
            var samples = new List<double>(60);
            for (int sec = 5; sec <= 300; sec += 5)
            {
                DateTime ts = refNow.AddSeconds(-sec);
                if (TryPriceAt(crossArr, ts, 15.0, out double cS)
                    && TryPriceAt(aArr, ts, 15.0, out double aS)
                    && TryPriceAt(bArr, ts, 15.0, out double bS))
                {
                    double sS = divide ? (aS / bS) : (aS * bS);
                    if (sS > 0 && double.IsFinite(sS))
                        samples.Add(Math.Log(cS / sS) * 10000.0);
                }
            }
            if (samples.Count < 12) return 0.0;

            samples.Sort();
            double median = (samples.Count % 2 == 1)
                ? samples[samples.Count / 2]
                : 0.5 * (samples[samples.Count / 2 - 1] + samples[samples.Count / 2]);

            double dev = discNow - median;
            if (!double.IsFinite(dev)) return 0.0;
            return Math.Round(Math.Clamp(dev, -15.0, 15.0), 3);
        }

        internal static DollarBasketMetrics ComputeMetricsFromSnapshots(
            DateTime now,
            IReadOnlyDictionary<string, (DateTime time, double price)[]> snapshots,
            string? excludeAsset = null)
        {
            var cutoff5s = now.AddSeconds(-5);
            var cutoff15s = now.AddSeconds(-15);
            var cutoff30s = now.AddSeconds(-30);
            var cutoff1m = now.AddSeconds(-60);
            var cutoff5m = now.AddSeconds(-300);

            var usdReturns5s = new List<double>();
            var usdReturns15s = new List<double>();
            var usdReturns30s = new List<double>();
            var usdReturns1m = new List<double>();
            var usdReturns5m = new List<double>();
            var peerReturns1m = new List<double>();
            var peerReturns5m = new List<double>();

            string excludeBase = string.IsNullOrWhiteSpace(excludeAsset)
                ? string.Empty
                : ValutaBot.MiniApp.PriceFeed.BaseAsset(excludeAsset);

            // Major Dollar pairs: EURUSD, GBPUSD, AUDUSD (inverse USD), USDJPY, USDCAD, USDCHF (direct USD)
            string[] trackedPairs = { "EURUSD", "GBPUSD", "AUDUSD", "USDJPY", "USDCAD", "USDCHF" };

            static void AccumulateWindow((DateTime time, double price)[] arr, int endIdx, double currentPrice, DateTime cutoff, bool isUsdBase, List<double> target, List<double>? peerTarget = null)
            {
                for (int i = 0; i <= endIdx; i++)
                {
                    if (arr[i].time >= cutoff)
                    {
                        var item = arr[i];
                        if (item.price > 0 && currentPrice > 0)
                        {
                            double rawRet = (currentPrice - item.price) / item.price;
                            double signedRet = isUsdBase ? rawRet : -rawRet;
                            target.Add(signedRet);
                            peerTarget?.Add(signedRet);
                        }
                        break;
                    }
                }
            }

            static (double AvgBps, double Sync) SummarizeBasket(List<double> returns)
            {
                if (returns.Count == 0) return (0.0, 0.5);
                double avgBps = Math.Round(returns.Average() * 10000, 2);
                int dominantSign = Math.Sign(avgBps);
                double sync = 0.5;
                if (dominantSign != 0 && returns.Count > 1)
                {
                    int agreeing = returns.Count(r => Math.Sign(r) == dominantSign);
                    sync = Math.Round((double)agreeing / returns.Count, 2);
                }
                return (avgBps, sync);
            }

            foreach (var pair in trackedPairs)
            {
                if (!snapshots.TryGetValue(pair, out var arr) || arr.Length < 2) continue;

                int endIdx = arr.Length - 1;
                while (endIdx >= 0 && arr[endIdx].time > now)
                {
                    endIdx--;
                }
                if (endIdx < 1) continue;

                double currentPrice = arr[endIdx].price;
                bool isUsdBase = IsUsdBase(pair);
                bool isPeer = string.IsNullOrEmpty(excludeBase) || !string.Equals(pair, excludeBase, StringComparison.OrdinalIgnoreCase);

                AccumulateWindow(arr, endIdx, currentPrice, cutoff5s, isUsdBase, usdReturns5s);
                AccumulateWindow(arr, endIdx, currentPrice, cutoff15s, isUsdBase, usdReturns15s);
                AccumulateWindow(arr, endIdx, currentPrice, cutoff30s, isUsdBase, usdReturns30s);
                AccumulateWindow(arr, endIdx, currentPrice, cutoff1m, isUsdBase, usdReturns1m, isPeer ? peerReturns1m : null);
                AccumulateWindow(arr, endIdx, currentPrice, cutoff5m, isUsdBase, usdReturns5m, isPeer ? peerReturns5m : null);
            }

            if (usdReturns1m.Count == 0 && usdReturns5s.Count == 0)
            {
                return new DollarBasketMetrics(0.0, 0.0, 0.5);
            }

            var (dxy5s, sync5s) = SummarizeBasket(usdReturns5s);
            var (dxy15s, _) = SummarizeBasket(usdReturns15s);
            var (dxy30s, _) = SummarizeBasket(usdReturns30s);
            var (dxy1m, syncScore) = SummarizeBasket(usdReturns1m);
            var (dxy5m, _) = SummarizeBasket(usdReturns5m);

            double peerDxy1m = peerReturns1m.Count >= 3 ? Math.Round(peerReturns1m.Average() * 10000.0, 2) : dxy1m;
            double peerDxy5m = peerReturns5m.Count >= 3 ? Math.Round(peerReturns5m.Average() * 10000.0, 2) : dxy5m;
            double dispersion1m = 0.0;
            if (usdReturns1m.Count >= 2)
            {
                double meanBps = usdReturns1m.Average() * 10000.0;
                double variance = usdReturns1m.Average(r => { double d = r * 10000.0 - meanBps; return d * d; });
                dispersion1m = Math.Round(Math.Sqrt(Math.Max(variance, 0.0)), 2);
            }

            return new DollarBasketMetrics(dxy1m, dxy5m, syncScore, dxy5s, dxy15s, dxy30s, sync5s, peerDxy1m, peerDxy5m, dispersion1m);
        }

        private static bool IsUsdBase(string pair)
        {
            return pair.StartsWith("USD", StringComparison.OrdinalIgnoreCase);
        }
    }
}
