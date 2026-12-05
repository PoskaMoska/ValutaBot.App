using System;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Dapper;
using ValutaBot.App.MiniApp.Data;
using ValutaBot.App.MiniApp.Data.Repositories;
using ValutaBot.App.MiniApp.Telegram.Commands;
using ValutaBot.MiniApp;
using ValutaBot.MiniApp.Services;
using Xunit;
using Xunit.Abstractions;

namespace ValutaBot.Tests.EndToEnd;

public class ReferralFunnelE2ETests : IClassFixture<ValutaBotTestFactory>
{
    private readonly ValutaBotTestFactory _factory;
    private readonly ITestOutputHelper _output;

    public ReferralFunnelE2ETests(ValutaBotTestFactory factory, ITestOutputHelper output)
    {
        _factory = factory;
        _output = output;
    }

    private static string BuildSignedCustomInitData(long userId, string botToken)
    {
        long authDate = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(botToken));
        string sign = Convert.ToHexString(hmac.ComputeHash(Encoding.UTF8.GetBytes($"{userId}:{authDate}"))).ToLowerInvariant();
        return $"custom_user_id={userId}&custom_user_sign={sign}&auth_date={authDate}";
    }

    [Fact]
    public void DepositThreshold_DefaultsTo50UahEquivalentAndSupportsEnvOverride()
    {
        string? prevMin = Environment.GetEnvironmentVariable("MIN_DEPOSIT_USD");
        string? prevDisp = Environment.GetEnvironmentVariable("MIN_DEPOSIT_DISPLAY");
        try
        {
            Environment.SetEnvironmentVariable("MIN_DEPOSIT_USD", null);
            Environment.SetEnvironmentVariable("MIN_DEPOSIT_DISPLAY", null);

            Assert.Equal(1.20, TelegramBotService.GetMinDepositUsd(), precision: 2);
            Assert.Equal("50 грн", TelegramBotService.GetMinDepositDisplay());

            var below = new TelegramBotService.PocketRegistration { HasDeposited = true, DepositAmount = 0.50 };
            var zero = new TelegramBotService.PocketRegistration { HasDeposited = true, DepositAmount = 0.0 };
            var exact = new TelegramBotService.PocketRegistration { HasDeposited = true, DepositAmount = 1.20 };
            var above = new TelegramBotService.PocketRegistration { HasDeposited = true, DepositAmount = 10.0 };

            Assert.False(TelegramBotService.HasMetDepositThreshold(zero));
            Assert.False(TelegramBotService.HasMetDepositThreshold(below));
            Assert.True(TelegramBotService.HasMetDepositThreshold(exact));
            Assert.True(TelegramBotService.HasMetDepositThreshold(above));

            Environment.SetEnvironmentVariable("MIN_DEPOSIT_USD", "50");
            Assert.False(TelegramBotService.HasMetDepositThreshold(above));
            Assert.True(TelegramBotService.HasMetDepositThreshold(new TelegramBotService.PocketRegistration { HasDeposited = true, DepositAmount = 50.0 }));
        }
        finally
        {
            Environment.SetEnvironmentVariable("MIN_DEPOSIT_USD", prevMin);
            Environment.SetEnvironmentVariable("MIN_DEPOSIT_DISPLAY", prevDisp);
        }
    }

    [Fact]
    public void BuildReferralUrl_UsesSignalCampaignJuf204AndAllSubIdMacros()
    {
        string? prevPromo = Environment.GetEnvironmentVariable("REFERRAL_PROMO_CODE");
        string? prevBase = Environment.GetEnvironmentVariable("REFERRAL_BASE_URL");
        try
        {
            Environment.SetEnvironmentVariable("REFERRAL_PROMO_CODE", null);
            Environment.SetEnvironmentVariable("REFERRAL_BASE_URL", null);

            string url = TelegramBotService.BuildReferralUrl(777555333L);
            Assert.StartsWith("https://po-ru4.click/register?", url);
            Assert.Contains("a=Tlu0RchTyPcFYj", url);
            Assert.Contains("al=1818999", url);
            Assert.Contains("ac=signal", url);
            Assert.Contains("cid=997455", url);
            Assert.Contains("code=JUF204", url);
            Assert.Contains("subid=777555333", url);
            Assert.Contains("subid1=777555333", url);
            Assert.Contains("sub_id1=777555333", url);

            Environment.SetEnvironmentVariable("REFERRAL_PROMO_CODE", "JLJ367");
            string customPromoUrl = TelegramBotService.BuildReferralUrl(111222L);
            Assert.Contains("code=JLJ367", customPromoUrl);
            Assert.Contains("sub_id1=111222", customPromoUrl);
        }
        finally
        {
            Environment.SetEnvironmentVariable("REFERRAL_PROMO_CODE", prevPromo);
            Environment.SetEnvironmentVariable("REFERRAL_BASE_URL", prevBase);
        }
    }

    [Fact]
    public async Task PostbackEndpoint_EnforcesSecretValidationAndInputGuards()
    {
        string? prevSecret = Environment.GetEnvironmentVariable("POSTBACK_SECRET");
        try
        {
            using var client = _factory.CreateClient();

            // 1. Missing POSTBACK_SECRET -> 500 fail-closed
            Environment.SetEnvironmentVariable("POSTBACK_SECRET", null);
            var misconfResp = await client.GetAsync("/api/postback?secret=abc&pocketId=12345678&status=register");
            Assert.Equal(HttpStatusCode.InternalServerError, misconfResp.StatusCode);

            // 2. Wrong secret -> 401 Unauthorized
            Environment.SetEnvironmentVariable("POSTBACK_SECRET", "super_secret_funnel_test_key");
            var wrongResp = await client.GetAsync("/api/postback?secret=wrong_secret&pocketId=12345678&status=register");
            Assert.Equal(HttpStatusCode.Unauthorized, wrongResp.StatusCode);

            // 3. Missing pocketId -> 400 BadRequest
            var noIdResp = await client.GetAsync("/api/postback?secret=super_secret_funnel_test_key&status=register");
            Assert.Equal(HttpStatusCode.BadRequest, noIdResp.StatusCode);

            // 4. Valid secret with macro placeholder -> 200 OK (safely ignored without crashing)
            var macroResp = await client.GetAsync("/api/postback?secret=super_secret_funnel_test_key&pocketId=%7Buid%7D&chatId=0&status=register");
            Assert.Equal(HttpStatusCode.OK, macroResp.StatusCode);
        }
        finally
        {
            Environment.SetEnvironmentVariable("POSTBACK_SECRET", prevSecret);
        }
    }

    [Fact]
    public async Task FullFunnelLifecycle_AgainstLivePostgres_WhenExplicitlyEnabled()
    {
        // Only runs when explicitly enabled via RUN_LIVE_FUNNEL_E2E=true with a configured DATABASE_URL.
        if (!string.Equals(Environment.GetEnvironmentVariable("RUN_LIVE_FUNNEL_E2E"), "true", StringComparison.OrdinalIgnoreCase))
            return;
        if (string.IsNullOrWhiteSpace(DbConnectionFactory.GetConnectionString()))
            return;

        const long testChatId1 = 900999888777L;
        const long testChatId2 = 900999888778L;
        const string testPocketId1 = "999888777";
        const string testPocketId2 = "999888776";
        const string testSecret = "e2e_funnel_secret_2026";
        const string fakeBotToken = "123456789:TEST_LOCAL_ONLY_TOKEN_DO_NOT_SEND";

        string? prevSecret = Environment.GetEnvironmentVariable("POSTBACK_SECRET");
        string? prevBotToken = Environment.GetEnvironmentVariable("TELEGRAM_BOT_TOKEN");

        async Task CleanupAsync()
        {
            await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                await conn.ExecuteAsync("DELETE FROM registrations WHERE pocket_id IN (@p1, @p2)", new { p1 = testPocketId1, p2 = testPocketId2 });
                await conn.ExecuteAsync("DELETE FROM allowed_users WHERE chat_id IN (@c1, @c2)", new { c1 = testChatId1, c2 = testChatId2 });
                await conn.ExecuteAsync("DELETE FROM all_users WHERE chat_id IN (@c1, @c2)", new { c1 = testChatId1, c2 = testChatId2 });
                await conn.ExecuteAsync("DELETE FROM user_settings WHERE chat_id IN (@c1, @c2)", new { c1 = testChatId1, c2 = testChatId2 });
            });
            TelegramBotService.InvalidateUserCache(testChatId1);
            TelegramBotService.InvalidateUserCache(testChatId2);
            TelegramBotService.TryClearUserState(testChatId1);
            TelegramBotService.TryClearUserState(testChatId2);
        }

        try
        {
            await CleanupAsync();
            Environment.SetEnvironmentVariable("POSTBACK_SECRET", testSecret);
            Environment.SetEnvironmentVariable("TELEGRAM_BOT_TOKEN", fakeBotToken);

            using var client = _factory.CreateClient(new Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactoryClientOptions
            {
                HandleCookies = false
            });

            // STEP 1: Unregistered user is denied access in IsUserAllowed & /api/auth/session
            Assert.False(await TelegramBotService.IsUserAllowed(testChatId1));
            string initData1 = BuildSignedCustomInitData(testChatId1, fakeBotToken);
            using (var req = new HttpRequestMessage(HttpMethod.Post, "/api/auth/session"))
            {
                req.Headers.Add("X-Telegram-Init-Data", initData1);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);
                string body = await resp.Content.ReadAsStringAsync();
                Assert.Contains("ACCESS_DENIED", body);
            }
            _output.WriteLine("[PASS] Step 1: Unregistered user blocked with 401 ACCESS_DENIED");

            // STEP 2: Macro placeholder postback is ignored (not written to DB)
            var macroResp = await client.GetAsync($"/api/postback?secret={testSecret}&pocketId=[uid]&chatId={testChatId1}&status=register");
            Assert.Equal(HttpStatusCode.OK, macroResp.StatusCode);
            Assert.Null(await RegistrationRepository.GetPocketRegistrationAsync("[uid]"));
            _output.WriteLine("[PASS] Step 2: Macro placeholder [uid] safely ignored");

            // STEP 3: Real registration postback starts 3-day trial & grants immediate MiniApp access + session cookie
            var regResp = await client.GetAsync($"/api/postback?secret={testSecret}&pocketId={testPocketId1}&chatId={testChatId1}&status=register");
            Assert.Equal(HttpStatusCode.OK, regResp.StatusCode);

            var reg = await RegistrationRepository.GetPocketRegistrationAsync(testPocketId1);
            Assert.NotNull(reg);
            Assert.Equal(testChatId1, reg!.ChatId);
            Assert.True(reg.HasRegistered);
            Assert.False(reg.HasDeposited);
            Assert.NotNull(reg.TrialStartedAt);
            Assert.NotNull(reg.TrialEndsAt);
            double trialHours = (reg.TrialEndsAt!.Value - reg.TrialStartedAt!.Value).TotalHours;
            Assert.InRange(trialHours, 71.9, 72.1);

            Assert.True(await TelegramBotService.IsUserAllowed(testChatId1));

            string? sessionCookie = null;
            using (var req = new HttpRequestMessage(HttpMethod.Post, "/api/auth/session"))
            {
                req.Headers.Add("X-Telegram-Init-Data", initData1);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
                Assert.True(resp.Headers.TryGetValues("Set-Cookie", out var cookies));
                sessionCookie = cookies!.First(c => c.StartsWith(AuthService.SessionCookieName + "=")).Split(';')[0];
            }
            Assert.False(string.IsNullOrEmpty(sessionCookie));

            // Cookie-only request to /api/analyze succeeds during 3-day trial
            using (var req = new HttpRequestMessage(HttpMethod.Get, "/api/analyze?asset=EURUSD&timeframe=s5"))
            {
                req.Headers.Add("Cookie", sessionCookie);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
            }
            _output.WriteLine("[PASS] Step 3: Registration postback -> 3-day trial (72h) -> MiniApp + Cookie access granted");

            // STEP 4: Hijack protection — another Telegram user cannot claim testPocketId1
            TelegramBotService.SetUserState(testChatId2, TelegramBotService.UserState.AwaitingId);
            var submitCmd = new SubmitIdStateCommand();
            await submitCmd.ExecuteAsync(testChatId2, "", testPocketId1, false, fakeBotToken, "https://example.com");
            var regAfterHijack = await RegistrationRepository.GetPocketRegistrationAsync(testPocketId1);
            Assert.Equal(testChatId1, regAfterHijack!.ChatId);
            Assert.False(await TelegramBotService.IsUserAllowed(testChatId2));
            _output.WriteLine("[PASS] Step 4: Anti-hijack protection prevented Chat2 from stealing Chat1's Pocket ID");

            // STEP 5: TrialReminderBackgroundService live DB market stats & trade counter queries
            var recentStats = await TrialReminderBackgroundService.GetRecentMarketStatsAsync();
            Assert.True(recentStats.HasStats);
            Assert.InRange(recentStats.OverallWinRate, 1.0, 100.0);
            Assert.True(recentStats.TotalSignals > 0);
            Assert.NotEmpty(recentStats.TopPairs);
            int observedSignals = await TrialReminderBackgroundService.GetTradeCountBetweenAsync(DateTime.UtcNow.AddDays(-3), DateTime.UtcNow);
            Assert.True(observedSignals >= 0);
            string topPairsDesc = string.Join(", ", recentStats.TopPairs.Select(p => $"{p.Pair} ({p.WinRate:0.0}%)"));
            _output.WriteLine($"[PASS] Step 5: Trial reminder live stats OK (WR={recentStats.OverallWinRate:0.0}%, TopPairs={topPairsDesc}, 3d signals={observedSignals})");

            // STEP 6: Trial expiration automatically revokes MiniApp access & clears session cookie
            reg.TrialStartedAt = DateTime.UtcNow.AddDays(-3).AddMinutes(-5);
            reg.TrialEndsAt = DateTime.UtcNow.AddMinutes(-5);
            await RegistrationRepository.SaveRegistrationAsync(reg);
            TelegramBotService.InvalidateUserCache(testChatId1);

            Assert.False(await TelegramBotService.IsUserAllowed(testChatId1));
            using (var req = new HttpRequestMessage(HttpMethod.Post, "/api/auth/session"))
            {
                req.Headers.Add("Cookie", sessionCookie);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);
                Assert.True(resp.Headers.TryGetValues("Set-Cookie", out var clearedCookies));
                Assert.Contains(clearedCookies!, c => c.StartsWith(AuthService.SessionCookieName + "=;") || c.Contains("expires=Thu, 01 Jan 1970"));
            }

            // Anti-abuse: re-submitting same Pocket ID after expiry does NOT grant another 3 days
            TelegramBotService.SetUserState(testChatId1, TelegramBotService.UserState.AwaitingId);
            await submitCmd.ExecuteAsync(testChatId1, "", testPocketId1, false, fakeBotToken, "https://example.com");
            Assert.False(await TelegramBotService.IsUserAllowed(testChatId1));
            _output.WriteLine("[PASS] Step 6: Expired trial revoked access, cleared cookie, blocked trial re-claim");

            // STEP 7: Deposit postback (even with chatId=0!) preserves ChatId1, unlocks permanent access
            var depResp = await client.GetAsync($"/api/postback?secret={testSecret}&pocketId={testPocketId1}&chatId=0&status=deposit&deposit=50");
            Assert.Equal(HttpStatusCode.OK, depResp.StatusCode);

            var regDep = await RegistrationRepository.GetPocketRegistrationAsync(testPocketId1);
            Assert.NotNull(regDep);
            Assert.Equal(testChatId1, regDep!.ChatId); // chat_id=0 must NOT overwrite bound chat_id
            Assert.True(regDep.HasDeposited);
            Assert.Equal(50.0, regDep.DepositAmount, precision: 2);
            Assert.True(await UserRepository.IsUserAllowedAsync(testChatId1));
            Assert.True(await TelegramBotService.IsUserAllowed(testChatId1));

            using (var req = new HttpRequestMessage(HttpMethod.Post, "/api/auth/session"))
            {
                req.Headers.Add("X-Telegram-Init-Data", initData1);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
            }
            _output.WriteLine("[PASS] Step 7: Deposit postback (chatId=0) preserved binding & unlocked permanent access");

            // STEP 8: Edge case — Deposit-only postback (without prior register) + manual Pocket ID submission
            var depOnlyResp = await client.GetAsync($"/api/postback?secret={testSecret}&pocketId={testPocketId2}&chatId=0&status=deposit&deposit=25");
            Assert.Equal(HttpStatusCode.OK, depOnlyResp.StatusCode);
            TelegramBotService.SetUserState(testChatId2, TelegramBotService.UserState.AwaitingId);
            await submitCmd.ExecuteAsync(testChatId2, "", testPocketId2, false, fakeBotToken, "https://example.com");
            Assert.True(await UserRepository.IsUserAllowedAsync(testChatId2));
            Assert.True(await TelegramBotService.IsUserAllowed(testChatId2));
            _output.WriteLine("[PASS] Step 8: Deposit-only postback + manual ID bind unlocked permanent access");

            // STEP 9: Admin /reset revokes access permanently (cannot auto-resurrect from registrations)
            var adminCmd = new AdminAccessCommand();
            await adminCmd.ExecuteAsync(999L, "/reset", $"/reset {testChatId1}", isAdmin: true, fakeBotToken, "https://example.com");
            Assert.False(await UserRepository.IsUserAllowedAsync(testChatId1));
            Assert.False(await TelegramBotService.IsUserAllowed(testChatId1));
            using (var req = new HttpRequestMessage(HttpMethod.Post, "/api/auth/session"))
            {
                req.Headers.Add("X-Telegram-Init-Data", initData1);
                var resp = await client.SendAsync(req);
                Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);
            }
            _output.WriteLine("[PASS] Step 9: Admin /reset revoked permanent access immediately without resurrection");
        }
        finally
        {
            Environment.SetEnvironmentVariable("POSTBACK_SECRET", prevSecret);
            Environment.SetEnvironmentVariable("TELEGRAM_BOT_TOKEN", prevBotToken);
            await CleanupAsync();
        }
    }
}
