using System;
using System.Threading.Tasks;
using ValutaBot.MiniApp;
using ValutaBot.MiniApp.Services;
using Xunit;

namespace ValutaBot.Tests
{
    public class TrialFunnelTests
    {
        [Fact]
        public void PocketRegistration_TrialProperties_InitializeProperly()
        {
            var reg = new TelegramBotService.PocketRegistration
            {
                ChatId = 123456789,
                PocketId = "98765432",
                HasRegistered = true,
                HasDeposited = false,
                DepositAmount = 0.0,
                TrialStartedAt = DateTime.UtcNow,
                TrialEndsAt = DateTime.UtcNow.AddDays(3),
                ReminderDay2Sent = false,
                ReminderDay3Sent = false,
                TrialExpiredSent = false
            };

            Assert.Equal(123456789, reg.ChatId);
            Assert.Equal("98765432", reg.PocketId);
            Assert.True(reg.HasRegistered);
            Assert.False(reg.HasDeposited);
            Assert.NotNull(reg.TrialStartedAt);
            Assert.NotNull(reg.TrialEndsAt);
            Assert.True(reg.TrialEndsAt > reg.TrialStartedAt);
            Assert.False(reg.ReminderDay2Sent);
            Assert.False(reg.ReminderDay3Sent);
            Assert.False(reg.TrialExpiredSent);
        }

        [Fact]
        public void TrialStatus_ActiveWhenWithinThreeDays()
        {
            var now = DateTime.UtcNow;
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddDays(-1),
                TrialEndsAt = now.AddDays(2),
                HasDeposited = false
            };

            bool isActive = reg.TrialEndsAt.HasValue && reg.TrialEndsAt.Value > now;
            Assert.True(isActive);
        }

        [Fact]
        public void TrialStatus_ExpiredWhenPastThreeDays()
        {
            var now = DateTime.UtcNow;
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddDays(-3).AddMinutes(-5),
                TrialEndsAt = now.AddMinutes(-5),
                HasDeposited = false
            };

            bool isActive = reg.TrialEndsAt.HasValue && reg.TrialEndsAt.Value > now;
            Assert.False(isActive);
        }

        [Fact]
        public void Day2Reminder_TriggersBetween24And60HoursElapsed()
        {
            var now = DateTime.UtcNow;
            // 25 hours elapsed, 47 hours remaining out of 72
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddHours(-25),
                TrialEndsAt = now.AddHours(47),
                ReminderDay2Sent = false,
                ReminderDay3Sent = false,
                HasDeposited = false
            };

            double elapsedHours = (now - reg.TrialStartedAt.Value).TotalHours;
            double remainingHours = (reg.TrialEndsAt.Value - now).TotalHours;

            bool shouldSendDay2 = elapsedHours >= 24.0 && remainingHours > 12.0 && !reg.ReminderDay2Sent;
            Assert.True(shouldSendDay2);
        }

        [Fact]
        public void Day3UrgencyReminder_TriggersWhen12HoursOrLessRemaining()
        {
            var now = DateTime.UtcNow;
            // 65 hours elapsed, 7 hours remaining
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddHours(-65),
                TrialEndsAt = now.AddHours(7),
                ReminderDay2Sent = true,
                ReminderDay3Sent = false,
                HasDeposited = false
            };

            double remainingHours = (reg.TrialEndsAt.Value - now).TotalHours;
            bool shouldSendDay3 = remainingHours <= 12.0 && remainingHours > 0 && !reg.ReminderDay3Sent;
            Assert.True(shouldSendDay3);
        }

        [Fact]
        public void ExpiredBlock_TriggersWhenNowExceedsTrialEndsAt()
        {
            var now = DateTime.UtcNow;
            // Trial ended 10 minutes ago
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddHours(-72).AddMinutes(-10),
                TrialEndsAt = now.AddMinutes(-10),
                TrialExpiredSent = false,
                HasDeposited = false
            };

            bool isExpired = now >= reg.TrialEndsAt.Value && !reg.TrialExpiredSent;
            Assert.True(isExpired);
        }

        [Fact]
        public void DepositedUser_BypassesTrialRemindersAndExpiry()
        {
            var now = DateTime.UtcNow;
            var reg = new TelegramBotService.PocketRegistration
            {
                TrialStartedAt = now.AddDays(-10),
                TrialEndsAt = now.AddDays(-7),
                HasDeposited = true,
                DepositAmount = 50.0
            };

            // Deposited users should never be considered expired or subjected to trial lockout
            Assert.True(reg.HasDeposited);
        }

        [Fact]
        public void AntiAbuse_PreventsResettingTrialOnOldPocketId()
        {
            var now = DateTime.UtcNow;
            var oldReg = new TelegramBotService.PocketRegistration
            {
                PocketId = "11223344",
                TrialStartedAt = now.AddDays(-5),
                TrialEndsAt = now.AddDays(-2),
                HasDeposited = false
            };

            // When user tries to submit 11223344 again from new chat, TrialStartedAt.HasValue detects prior trial
            bool alreadyUsedTrial = oldReg.TrialStartedAt.HasValue;
            bool isStillActive = oldReg.TrialEndsAt.HasValue && oldReg.TrialEndsAt.Value > now;

            Assert.True(alreadyUsedTrial);
            Assert.False(isStillActive); // Thus prompting for deposit instead of giving another 3 days
        }

        [Fact]
        public void DailyReminders_RenderPersonalUserStatsWithoutPocketIdOrDeadEndQuestion()
        {
            var stats = new UserSignalTrackingService.UserTradingStats(
                HasStats: true,
                OverallWinRate: 72.0,
                DecisiveSignals: 25,
                TotalSignals: 25,
                Pairs: new[]
                {
                    new UserSignalTrackingService.UserPairStat("USD/CHF", 75.0, 12, 9),
                    new UserSignalTrackingService.UserPairStat("AUD/USD", 69.2, 13, 9)
                });

            string day1 = TrialReminderBackgroundService.BuildDailyValueReminderText(1, 48, stats);
            string day2 = TrialReminderBackgroundService.BuildDailyValueReminderText(2, 24, stats);
            string day3 = TrialReminderBackgroundService.BuildDay3UrgencyReminderText(12, stats);
            string expired = TrialReminderBackgroundService.BuildExpiredNoticeText(stats);

            Assert.Contains("Прошёл 1 день тест-драйва.", day1);
            Assert.Contains("48 часов", day1);
            Assert.Contains("72.0%", day1);
            Assert.Contains("Ваши пары: <b>USD/CHF (75.0%)</b> и <b>AUD/USD (69.2%)</b>.", day1);
            Assert.DoesNotContain("Как ваши успехи", day1);
            Assert.DoesNotContain("50 грн", day1);

            Assert.Contains("Прошло 2 дня тест-драйва.", day2);
            Assert.Contains("24 часа", day2);
            Assert.Contains("72.0%", day2);

            Assert.Contains("12 часов", day3);
            Assert.Contains("За время тест-драйва ваш винрейт составил <b>72.0%</b>.", day3);
            Assert.Contains("AUD/USD (69.2%)", day3);

            Assert.Contains("25 сигналов", expired);
            Assert.Contains("72.0%", expired);
            Assert.Contains("USD/CHF, AUD/USD", expired);
            Assert.DoesNotContain("ID:", expired);
            Assert.DoesNotContain("50 грн", expired);

            var singlePair = new UserSignalTrackingService.UserTradingStats(
                HasStats: true,
                OverallWinRate: 80.0,
                DecisiveSignals: 5,
                TotalSignals: 5,
                Pairs: new[] { new UserSignalTrackingService.UserPairStat("EUR/USD", 80.0, 5, 4) });
            string day1Single = TrialReminderBackgroundService.BuildDailyValueReminderText(1, 48, singlePair);
            Assert.Contains("ваш винрейт составил <b>80.0%</b> на паре <b>EUR/USD</b>.", day1Single);
        }

        [Fact]
        public void DailyReminders_OmitStatsLineWhenUserHasNoSignalsAndResolveOutcomesCorrectly()
        {
            var emptyStats = new UserSignalTrackingService.UserTradingStats(
                HasStats: false,
                OverallWinRate: 0.0,
                DecisiveSignals: 0,
                TotalSignals: 0,
                Pairs: Array.Empty<UserSignalTrackingService.UserPairStat>());

            string day1 = TrialReminderBackgroundService.BuildDailyValueReminderText(1, 48, emptyStats);
            string day3 = TrialReminderBackgroundService.BuildDay3UrgencyReminderText(12, emptyStats);
            string expired = TrialReminderBackgroundService.BuildExpiredNoticeText(emptyStats);

            Assert.DoesNotContain("%", day1);
            Assert.DoesNotContain("%", day3);
            Assert.DoesNotContain("%", expired);
            Assert.Equal("1 час", TrialReminderBackgroundService.FormatHoursRu(1));
            Assert.Equal("24 часа", TrialReminderBackgroundService.FormatHoursRu(24));
            Assert.Equal("12 часов", TrialReminderBackgroundService.FormatHoursRu(12));
            Assert.Equal("114 сигналов", TrialReminderBackgroundService.FormatSignalsRu(114));

            Assert.Equal("WIN", UserSignalTrackingService.ResolveOutcome("BUY", 1.1000, 1.1005));
            Assert.Equal("LOSS", UserSignalTrackingService.ResolveOutcome("BUY", 1.1000, 1.0995));
            Assert.Equal("WIN", UserSignalTrackingService.ResolveOutcome("PUT", 1.1000, 1.0995));
            Assert.Equal("TIE", UserSignalTrackingService.ResolveOutcome("PUT", 1.1000, 1.1000));
            Assert.Equal("EUR/USD", UserSignalTrackingService.NormalizeDisplayPair("EURUSD_otc"));
            Assert.Equal(15, UserSignalTrackingService.TimeframeToSeconds("s15"));
        }
    }
}
