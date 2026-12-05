using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Dapper;
using Microsoft.Extensions.Hosting;
using ValutaBot.App.MiniApp.Data;
using ValutaBot.App.MiniApp.Data.Repositories;

namespace ValutaBot.MiniApp.Services
{
    public class TrialReminderBackgroundService : BackgroundService
    {
        private readonly TimeSpan _checkInterval = TimeSpan.FromMinutes(10);

        protected override async Task ExecuteAsync(CancellationToken stoppingToken)
        {
            BotLogger.Info("[TrialReminder] Background service started. Monitoring 3-day trial funnels.");

            // Brief initial delay to ensure TelegramBotService and DB initialization are completed
            try
            {
                await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }

            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    await CheckAndSendRemindersAsync(stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    BotLogger.Error($"[TrialReminder] Error during trial reminders check: {ex.Message}", ex);
                }

                try
                {
                    await Task.Delay(_checkInterval, stoppingToken);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
            }
        }

        public async Task CheckAndSendRemindersAsync(CancellationToken ct = default)
        {
            string? token = TelegramNotifier.GetToken();
            if (string.IsNullOrEmpty(token)) return;

            var activeTrials = await RegistrationRepository.GetActiveTrialsForRemindersAsync();
            var now = DateTime.UtcNow;

            foreach (var reg in activeTrials)
            {
                if (ct.IsCancellationRequested) break;
                if (TelegramBotService.HasMetDepositThreshold(reg) || reg.ChatId <= 0 || !reg.TrialStartedAt.HasValue || !reg.TrialEndsAt.HasValue)
                    continue;

                bool messageAttempted = false;
                try
                {
                    // 1. Check Day 4 / Soft Expired Block
                    if (now >= reg.TrialEndsAt.Value && !reg.TrialExpiredSent)
                    {
                        messageAttempted = true;
                        bool sent = await SendExpiredNoticeAsync(token, reg);
                        if (sent)
                        {
                            reg.TrialExpiredSent = true;
                            reg.ReminderDay3Sent = true;
                            reg.ReminderDay248hSent = true;
                            reg.ReminderDay2Sent = true;
                            await RegistrationRepository.SaveRegistrationAsync(reg);
                        }
                        continue;
                    }

                    // If trial is already expired and notice was sent, skip
                    if (now >= reg.TrialEndsAt.Value)
                        continue;

                    double remainingHours = (reg.TrialEndsAt.Value - now).TotalHours;
                    double elapsedHours = (now - reg.TrialStartedAt.Value).TotalHours;

                    // 2. Check Day 3 Reminder (<= 12 hours remaining)
                    if (remainingHours <= 12.0 && !reg.ReminderDay3Sent)
                    {
                        messageAttempted = true;
                        bool sent = await SendDay3UrgencyReminderAsync(token, reg, now);
                        if (sent)
                        {
                            reg.ReminderDay3Sent = true;
                            reg.ReminderDay248hSent = true;
                            reg.ReminderDay2Sent = true; // Mark prior days to prevent late out-of-order sending
                            await RegistrationRepository.SaveRegistrationAsync(reg);
                        }
                        continue;
                    }

                    // 3. Check Day 2 Reminder (>= 48 hours elapsed, remaining > 12 hours)
                    if (elapsedHours >= 48.0 && remainingHours > 12.0 && !reg.ReminderDay248hSent)
                    {
                        messageAttempted = true;
                        bool sent = await SendDailyValueReminderAsync(token, reg, now, elapsedDays: 2);
                        if (sent)
                        {
                            reg.ReminderDay248hSent = true;
                            reg.ReminderDay2Sent = true;
                            await RegistrationRepository.SaveRegistrationAsync(reg);
                        }
                        continue;
                    }

                    // 4. Check Day 1 Reminder (>= 24 hours elapsed, < 48 hours elapsed, remaining > 12 hours)
                    if (elapsedHours >= 24.0 && remainingHours > 12.0 && !reg.ReminderDay2Sent)
                    {
                        messageAttempted = true;
                        bool sent = await SendDailyValueReminderAsync(token, reg, now, elapsedDays: 1);
                        if (sent)
                        {
                            reg.ReminderDay2Sent = true;
                            await RegistrationRepository.SaveRegistrationAsync(reg);
                        }
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    BotLogger.Warn($"[TrialReminder] Failed processing reminder for chatId {reg.ChatId} (PocketId: {reg.PocketId}): {ex.Message}");
                }
                finally
                {
                    if (messageAttempted)
                    {
                        try
                        {
                            await Task.Delay(40, ct); // Rate limit guard: <= 25 msg/s global (Telegram limit: 30 msg/s)
                        }
                        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
                    }
                }
            }
        }

        public sealed record PairWinRateStat(string Pair, double WinRate, int Count);
        public sealed record RecentMarketStats(bool HasStats, double OverallWinRate, int TotalSignals, PairWinRateStat[] TopPairs);

        internal static string BuildPersonalStatsLine(UserSignalTrackingService.UserTradingStats stats, string periodLabel)
        {
            if (!stats.HasStats || stats.DecisiveSignals <= 0)
                return string.Empty;

            var inv = System.Globalization.CultureInfo.InvariantCulture;
            string overall = stats.OverallWinRate.ToString("0.0", inv);

            if (stats.Pairs.Length == 1)
            {
                string p1 = System.Net.WebUtility.HtmlEncode(stats.Pairs[0].Pair);
                return $"{periodLabel} ваш винрейт составил <b>{overall}%</b> на паре <b>{p1}</b>.";
            }

            if (stats.Pairs.Length >= 2)
            {
                string p1 = System.Net.WebUtility.HtmlEncode(stats.Pairs[0].Pair);
                string w1 = stats.Pairs[0].WinRate.ToString("0.0", inv);
                string p2 = System.Net.WebUtility.HtmlEncode(stats.Pairs[1].Pair);
                string w2 = stats.Pairs[1].WinRate.ToString("0.0", inv);
                string pairsHeader = stats.Pairs.Length == 2 ? "Ваши пары" : "Ваши лучшие пары";
                return $"{periodLabel} ваш винрейт составил <b>{overall}%</b>. {pairsHeader}: <b>{p1} ({w1}%)</b> и <b>{p2} ({w2}%)</b>.";
            }

            return $"{periodLabel} ваш винрейт составил <b>{overall}%</b>.";
        }

        internal static string BuildDailyValueReminderText(
            int elapsedDays,
            int remainingHours,
            UserSignalTrackingService.UserTradingStats stats,
            string periodLabel = "За последние 24 часа")
        {
            string header = elapsedDays == 1
                ? "📊 <b>Прошёл 1 день тест-драйва.</b>"
                : $"📊 <b>Прошло {elapsedDays} дня тест-драйва.</b>";

            string statsLine = BuildPersonalStatsLine(stats, periodLabel);
            string statsBlock = string.IsNullOrEmpty(statsLine) ? "" : $"\n{statsLine}";
            string hoursText = FormatHoursRu(Math.Max(1, remainingHours));

            return
                $"{header}{statsBlock}\n\n" +
                $"Ваш бесплатный доступ действует ещё <b>{hoursText}</b>. Чтобы сохранить бота навсегда, достаточно пополнить счёт у брокера.";
        }

        internal static string BuildDay3UrgencyReminderText(
            int remainingHours,
            UserSignalTrackingService.UserTradingStats stats,
            string periodLabel = "За время тест-драйва")
        {
            string hoursText = FormatHoursRu(Math.Max(1, remainingHours));
            string statsLine = BuildPersonalStatsLine(stats, periodLabel);
            string statsBlock = string.IsNullOrEmpty(statsLine) ? "" : $"\n{statsLine}";

            return
                $"⏳ <b>До окончания пробного периода осталось {hoursText}.</b>{statsBlock}\n\n" +
                $"После этого доступ к сигналам будет приостановлен. Чтобы продолжить без пауз, пополните баланс у брокера и нажмите кнопку ниже.";
        }

        internal static string BuildExpiredNoticeText(UserSignalTrackingService.UserTradingStats stats)
        {
            string signalsContext = "";
            if (stats.TotalSignals > 0)
            {
                var inv = System.Globalization.CultureInfo.InvariantCulture;
                string countText = FormatSignalsRu(stats.TotalSignals);
                if (stats.HasStats && stats.DecisiveSignals > 0)
                {
                    string overall = stats.OverallWinRate.ToString("0.0", inv);
                    string pairsSuffix = stats.Pairs.Length > 0
                        ? $" (пары: <b>{string.Join(", ", stats.Pairs.Take(3).Select(p => System.Net.WebUtility.HtmlEncode(p.Pair)))}</b>)"
                        : "";
                    signalsContext = $"За время вашего 3-дневного тест-драйва вы получили <b>{countText}</b>, ваш винрейт — <b>{overall}%</b>{pairsSuffix}.\n\n";
                }
                else
                {
                    signalsContext = $"За время вашего 3-дневного тест-драйва вы получили <b>{countText}</b>.\n\n";
                }
            }

            return
                $"🔒 <b>Пробный период завершён — доступ к сигналам приостановлен.</b>\n\n" +
                signalsContext +
                $"Вернуть постоянный доступ можно в любой момент: пополните счёт у брокера и нажмите кнопку ниже.";
        }

        internal static string FormatHoursRu(int hours)
        {
            int abs = Math.Abs(hours);
            int mod100 = abs % 100;
            int mod10 = abs % 10;
            if (mod100 is >= 11 and <= 14) return $"{hours} часов";
            return mod10 switch
            {
                1 => $"{hours} час",
                2 or 3 or 4 => $"{hours} часа",
                _ => $"{hours} часов"
            };
        }

        internal static string FormatSignalsRu(int count)
        {
            int abs = Math.Abs(count);
            int mod100 = abs % 100;
            int mod10 = abs % 10;
            string formatted = count.ToString("N0", System.Globalization.CultureInfo.InvariantCulture).Replace(",", " ");
            if (mod100 is >= 11 and <= 14) return $"{formatted} сигналов";
            return mod10 switch
            {
                1 => $"{formatted} сигнал",
                2 or 3 or 4 => $"{formatted} сигнала",
                _ => $"{formatted} сигналов"
            };
        }

        private static async Task<bool> SendDailyValueReminderAsync(string token, TelegramBotService.PocketRegistration reg, DateTime now, int elapsedDays)
        {
            DateTime trialStart = reg.TrialStartedAt ?? now.AddHours(-24 * elapsedDays);
            DateTime last24hStart = now.AddHours(-24);
            DateTime primaryStart = last24hStart > trialStart ? last24hStart : trialStart;

            string periodLabel = "За последние 24 часа";
            var stats = await UserSignalTrackingService.GetUserStatsAsync(reg.ChatId, primaryStart, now);
            if (!stats.HasStats && primaryStart > trialStart)
            {
                stats = await UserSignalTrackingService.GetUserStatsAsync(reg.ChatId, trialStart, now);
                periodLabel = "За время тест-драйва";
            }

            int fallbackHours = elapsedDays == 1 ? 48 : 24;
            int remainingHours = reg.TrialEndsAt.HasValue ? Math.Max(1, (int)Math.Round((reg.TrialEndsAt.Value - now).TotalHours)) : fallbackHours;
            string text = BuildDailyValueReminderText(elapsedDays, remainingHours, stats, periodLabel);

            var keyboard = new
            {
                inline_keyboard = new object[]
                {
                    new object[]
                    {
                        new { text = "💵 Проверить депозит", callback_data = $"check_dep_{reg.PocketId}" }
                    }
                }
            };

            return await TelegramBotService.SendMessageWithKeyboard(token, reg.ChatId, text, keyboard);
        }

        private static async Task<bool> SendDay3UrgencyReminderAsync(string token, TelegramBotService.PocketRegistration reg, DateTime now)
        {
            DateTime trialStart = reg.TrialStartedAt ?? now.AddHours(-60);
            var stats = await UserSignalTrackingService.GetUserStatsAsync(reg.ChatId, trialStart, now);
            int remainingHours = reg.TrialEndsAt.HasValue ? Math.Max(1, (int)Math.Round((reg.TrialEndsAt.Value - now).TotalHours)) : 12;
            string text = BuildDay3UrgencyReminderText(remainingHours, stats, "За время тест-драйва");

            var keyboard = new
            {
                inline_keyboard = new object[]
                {
                    new object[]
                    {
                        new { text = "💵 Проверить депозит", callback_data = $"check_dep_{reg.PocketId}" }
                    }
                }
            };

            return await TelegramBotService.SendMessageWithKeyboard(token, reg.ChatId, text, keyboard);
        }

        private static async Task<bool> SendExpiredNoticeAsync(string token, TelegramBotService.PocketRegistration reg)
        {
            DateTime trialStart = reg.TrialStartedAt ?? DateTime.UtcNow.AddDays(-3);
            DateTime trialEnd = reg.TrialEndsAt ?? DateTime.UtcNow;
            var stats = await UserSignalTrackingService.GetUserStatsAsync(reg.ChatId, trialStart, trialEnd);
            string text = BuildExpiredNoticeText(stats);

            var keyboard = new
            {
                inline_keyboard = new object[]
                {
                    new object[]
                    {
                        new { text = "💳 Я пополнил — Активировать бота", callback_data = $"check_dep_{reg.PocketId}" }
                    }
                }
            };

            return await TelegramBotService.SendMessageWithKeyboard(token, reg.ChatId, text, keyboard);
        }

        public static async Task<RecentMarketStats> GetRecentMarketStatsAsync()
        {
            var empty = new RecentMarketStats(false, 0.0, 0, Array.Empty<PairWinRateStat>());
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return empty;

            try
            {
                using var conn = DbConnectionFactory.GetConnection();

                // Anchor the 24h window to the latest verified real weekday FX strong signal (>=60%, non-tie, non-OTC).
                // On weekdays this is the live trailing 24h; on weekends it cleanly reflects Friday's real session.
                var grouped = (await conn.QueryAsync<(string Asset, int Total, int Wins)>(@"
                    WITH latest AS (
                        SELECT MAX(created_at::timestamptz) AS max_ts
                        FROM trade_outcomes
                        WHERE direction IN ('BUY', 'PUT')
                          AND was_win IS NOT NULL
                          AND COALESCE(is_otc, FALSE) = FALSE
                          AND probability >= 60
                          AND entry_price != exit_price
                    )
                    SELECT asset AS Asset,
                           COUNT(*)::int AS Total,
                           SUM(CASE WHEN was_win THEN 1 ELSE 0 END)::int AS Wins
                    FROM trade_outcomes, latest
                    WHERE latest.max_ts IS NOT NULL
                      AND created_at::timestamptz >= latest.max_ts - INTERVAL '24 hours'
                      AND created_at::timestamptz <= latest.max_ts
                      AND direction IN ('BUY', 'PUT')
                      AND was_win IS NOT NULL
                      AND COALESCE(is_otc, FALSE) = FALSE
                      AND probability >= 60
                      AND entry_price != exit_price
                    GROUP BY asset", commandTimeout: 10)).ToList();

                int total = grouped.Sum(g => g.Total);
                if (total < 20)
                    return empty;

                int wins = grouped.Sum(g => g.Wins);
                double overallWinRate = Math.Round((double)wins / total * 100.0, 1);

                // Normalize asset names (e.g. EURUSD / EUR/USD) before selecting top-2 pairs with >= 15 verified signals
                var topPairs = grouped
                    .GroupBy(g => FormatPair(g.Asset))
                    .Select(g => new
                    {
                        Pair = g.Key,
                        Count = g.Sum(x => x.Total),
                        Wins = g.Sum(x => x.Wins)
                    })
                    .Where(x => x.Count >= 15)
                    .Select(x => new PairWinRateStat(x.Pair, Math.Round((double)x.Wins / x.Count * 100.0, 1), x.Count))
                    .OrderByDescending(x => x.WinRate)
                    .ThenByDescending(x => x.Count)
                    .Take(2)
                    .ToArray();

                return new RecentMarketStats(true, overallWinRate, total, topPairs);
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[TrialFunnel] Error querying market stats: {ex.Message}");
                return empty;
            }
        }

        public static async Task<int> GetTradeCountBetweenAsync(DateTime? start, DateTime? end)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()) || !start.HasValue)
                return 0;

            try
            {
                using var conn = DbConnectionFactory.GetConnection();
                string startStr = start.Value.ToString("o");
                string endStr = (end ?? DateTime.UtcNow).ToString("o");
                return (int)await conn.ExecuteScalarAsync<long>(
                    @"SELECT COUNT(*)
                      FROM trade_outcomes
                      WHERE created_at::timestamptz >= @startStr::timestamptz
                        AND created_at::timestamptz <= @endStr::timestamptz
                        AND direction IN ('BUY', 'PUT')
                        AND was_win IS NOT NULL
                        AND COALESCE(is_otc, FALSE) = FALSE
                        AND probability >= 60
                        AND entry_price != exit_price",
                    new { startStr, endStr }, commandTimeout: 10);
            }
            catch
            {
                return 0;
            }
        }

        private static string FormatPair(string asset)
        {
            if (string.IsNullOrEmpty(asset)) return "EUR/USD";
            string clean = asset.Replace("_OTC", "", StringComparison.OrdinalIgnoreCase)
                                .Replace("_PO", "", StringComparison.OrdinalIgnoreCase)
                                .Trim();
            if (clean.Contains("/")) return clean;
            if (clean.Length >= 6) return $"{clean.Substring(0, 3)}/{clean.Substring(3, 3)}";
            return clean;
        }
    }
}
