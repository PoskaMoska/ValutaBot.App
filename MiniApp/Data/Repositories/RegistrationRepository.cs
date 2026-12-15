using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Dapper;
using ValutaBot.MiniApp;

namespace ValutaBot.App.MiniApp.Data.Repositories
{
    public static class RegistrationRepository
    {
        public static async Task<long> GetRegistrationsCountAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return 0;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM registrations", commandTimeout: 8));
        }

        public sealed record RegistrationSummaryCounts(long TotalRegs, long TotalFtd, double TotalDepositsUsd);

        public static async Task<RegistrationSummaryCounts> GetRegistrationSummaryCountsAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return new RegistrationSummaryCounts(0, 0, 0.0);

            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                var row = await conn.QueryFirstOrDefaultAsync<RegistrationSummaryCounts>(@"
                    SELECT COUNT(*) AS TotalRegs,
                           COUNT(*) FILTER (WHERE has_deposited = TRUE OR deposit_amount > 0) AS TotalFtd,
                           COALESCE(SUM(deposit_amount), 0)::double precision AS TotalDepositsUsd
                    FROM registrations", commandTimeout: 8);
                return row ?? new RegistrationSummaryCounts(0, 0, 0.0);
            });
        }

        public static async Task<List<TelegramBotService.PocketRegistration>> GetLatestRegistrationsAsync(int limit = 15)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return new List<TelegramBotService.PocketRegistration>();
            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                var result = await conn.QueryAsync<TelegramBotService.PocketRegistration>(
                    @"SELECT chat_id as ChatId, pocket_id as PocketId, has_registered as HasRegistered, has_deposited as HasDeposited, deposit_amount as DepositAmount,
                             trial_started_at as TrialStartedAt, trial_ends_at as TrialEndsAt,
                             reminder_day2_sent as ReminderDay2Sent, reminder_day2_48h_sent as ReminderDay248hSent, reminder_day3_sent as ReminderDay3Sent, trial_expired_sent as TrialExpiredSent
                      FROM registrations ORDER BY pocket_id DESC LIMIT @limit",
                    new { limit }, commandTimeout: 8);
                return result.ToList();
            });
        }

        public static async Task<TelegramBotService.PocketRegistration?> GetPocketRegistrationAsync(string pocketId)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return null;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.QueryFirstOrDefaultAsync<TelegramBotService.PocketRegistration>(
                    @"SELECT chat_id as ChatId, pocket_id as PocketId, has_registered as HasRegistered, has_deposited as HasDeposited, deposit_amount as DepositAmount,
                             trial_started_at as TrialStartedAt, trial_ends_at as TrialEndsAt,
                             reminder_day2_sent as ReminderDay2Sent, reminder_day2_48h_sent as ReminderDay248hSent, reminder_day3_sent as ReminderDay3Sent, trial_expired_sent as TrialExpiredSent
                      FROM registrations WHERE pocket_id = @pocketId",
                    new { pocketId }, commandTimeout: 8));
        }

        public static async Task<TelegramBotService.PocketRegistration?> GetRegistrationByChatIdAsync(long chatId)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return null;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.QueryFirstOrDefaultAsync<TelegramBotService.PocketRegistration>(
                    @"SELECT chat_id as ChatId, pocket_id as PocketId, has_registered as HasRegistered, has_deposited as HasDeposited, deposit_amount as DepositAmount,
                             trial_started_at as TrialStartedAt, trial_ends_at as TrialEndsAt,
                             reminder_day2_sent as ReminderDay2Sent, reminder_day2_48h_sent as ReminderDay248hSent, reminder_day3_sent as ReminderDay3Sent, trial_expired_sent as TrialExpiredSent
                      FROM registrations WHERE chat_id = @chatId ORDER BY has_deposited DESC, trial_ends_at DESC NULLS LAST LIMIT 1",
                    new { chatId }, commandTimeout: 8));
        }

        public static async Task<List<TelegramBotService.PocketRegistration>> GetActiveTrialsForRemindersAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return new List<TelegramBotService.PocketRegistration>();
            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                var result = await conn.QueryAsync<TelegramBotService.PocketRegistration>(
                    @"SELECT chat_id as ChatId, pocket_id as PocketId, has_registered as HasRegistered, has_deposited as HasDeposited, deposit_amount as DepositAmount,
                             trial_started_at as TrialStartedAt, trial_ends_at as TrialEndsAt,
                             reminder_day2_sent as ReminderDay2Sent, reminder_day2_48h_sent as ReminderDay248hSent, reminder_day3_sent as ReminderDay3Sent, trial_expired_sent as TrialExpiredSent
                      FROM registrations 
                      WHERE has_deposited = FALSE 
                        AND chat_id > 0 
                        AND trial_started_at IS NOT NULL 
                        AND trial_ends_at IS NOT NULL", commandTimeout: 8);
                return result.ToList();
            });
        }

        public static async Task SaveRegistrationAsync(TelegramBotService.PocketRegistration reg)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                await conn.ExecuteAsync(@"
                    INSERT INTO registrations (chat_id, pocket_id, has_registered, has_deposited, deposit_amount, trial_started_at, trial_ends_at, reminder_day2_sent, reminder_day2_48h_sent, reminder_day3_sent, trial_expired_sent)
                    VALUES (@ChatId, @PocketId, @HasRegistered, @HasDeposited, @DepositAmount, @TrialStartedAt, @TrialEndsAt, @ReminderDay2Sent, @ReminderDay248hSent, @ReminderDay3Sent, @TrialExpiredSent)
                    ON CONFLICT (pocket_id) DO UPDATE SET
                        chat_id = CASE WHEN EXCLUDED.chat_id > 0 THEN EXCLUDED.chat_id ELSE registrations.chat_id END,
                        has_registered = EXCLUDED.has_registered OR registrations.has_registered,
                        has_deposited = EXCLUDED.has_deposited,
                        deposit_amount = EXCLUDED.deposit_amount,
                        trial_started_at = COALESCE(EXCLUDED.trial_started_at, registrations.trial_started_at),
                        trial_ends_at = COALESCE(EXCLUDED.trial_ends_at, registrations.trial_ends_at),
                        reminder_day2_sent = EXCLUDED.reminder_day2_sent OR registrations.reminder_day2_sent,
                        reminder_day2_48h_sent = EXCLUDED.reminder_day2_48h_sent OR registrations.reminder_day2_48h_sent,
                        reminder_day3_sent = EXCLUDED.reminder_day3_sent OR registrations.reminder_day3_sent,
                        trial_expired_sent = EXCLUDED.trial_expired_sent OR registrations.trial_expired_sent
                ", new { 
                    reg.ChatId, 
                    reg.PocketId, 
                    reg.HasRegistered, 
                    reg.HasDeposited, 
                    reg.DepositAmount,
                    reg.TrialStartedAt,
                    reg.TrialEndsAt,
                    reg.ReminderDay2Sent,
                    reg.ReminderDay248hSent,
                    reg.ReminderDay3Sent,
                    reg.TrialExpiredSent 
                }, commandTimeout: 8);
            });
        }
    }
}
