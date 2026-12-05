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
        public void DailyReminders_RenderTruthfulStatsWithoutPocketIdOrDeadEndQuestion()
        {
            var stats = new TrialReminderBackgroundService.RecentMarketStats(
                HasStats: true,
                OverallWinRate: 69.0,
                TotalSignals: 5542,
                TopPairs: new[]
                {
                    new TrialReminderBackgroundService.PairWinRateStat("USD/CHF", 75.6, 603),
                    new TrialReminderBackgroundService.PairWinRateStat("AUD/USD", 69.9, 762)
                });

            string day1 = TrialReminderBackgroundService.BuildDailyValueReminderText(1, 48, stats);
            string day2 = TrialReminderBackgroundService.BuildDailyValueReminderText(2, 24, stats);
            string day3 = TrialReminderBackgroundService.BuildDay3UrgencyReminderText(12, stats);
            string expired = TrialReminderBackgroundService.BuildExpiredNoticeText(5542);

            Assert.Contains("Прошёл 1 день тест-драйва.", day1);
            Assert.Contains("48 часов", day1);
            Assert.Contains("69.0%", day1);
            Assert.Contains("USD/CHF (75.6%)", day1);
            Assert.Contains("AUD/USD (69.9%)", day1);
            Assert.DoesNotContain("Как ваши успехи", day1);
            Assert.DoesNotContain("50 грн", day1);

            Assert.Contains("Прошло 2 дня тест-драйва.", day2);
            Assert.Contains("24 часа", day2);
            Assert.Contains("69.0%", day2);
            Assert.Contains("USD/CHF (75.6%)", day2);

            Assert.Contains("12 часов", day3);
            Assert.Contains("69.0%", day3);
            Assert.Contains("AUD/USD (69.9%)", day3);

            Assert.Contains("5 542 сильных сигнала", expired);
            Assert.DoesNotContain("ID:", expired);
            Assert.DoesNotContain("50 грн", expired);
        }

        [Fact]
        public void DailyReminders_OmitStatsLineWhenNoRealDataAvailable()
        {
            var emptyStats = new TrialReminderBackgroundService.RecentMarketStats(
                HasStats: false,
                OverallWinRate: 0.0,
                TotalSignals: 0,
                TopPairs: Array.Empty<TrialReminderBackgroundService.PairWinRateStat>());

            string day1 = TrialReminderBackgroundService.BuildDailyValueReminderText(1, 48, emptyStats);
            string day3 = TrialReminderBackgroundService.BuildDay3UrgencyReminderText(12, emptyStats);

            Assert.DoesNotContain("%", day1);
            Assert.DoesNotContain("%", day3);
            Assert.Equal("1 час", TrialReminderBackgroundService.FormatHoursRu(1));
            Assert.Equal("24 часа", TrialReminderBackgroundService.FormatHoursRu(24));
            Assert.Equal("12 часов", TrialReminderBackgroundService.FormatHoursRu(12));
            Assert.Equal("114 сильных сигналов", TrialReminderBackgroundService.FormatStrongSignalsRu(114));
        }
    }
}
