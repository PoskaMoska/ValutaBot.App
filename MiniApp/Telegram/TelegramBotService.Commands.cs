using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using ValutaBot.App.MiniApp.Telegram.Commands;

namespace ValutaBot.MiniApp;

public partial class TelegramBotService
{
    private static async Task HandleMessage(string token, long chatId, string text, string username, string webAppUrl)
    {
        try
        {
            await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.AddAllUserAsync(chatId);

            string cleanText = text.Trim();
            string rawCmd = cleanText.Split(' ')[0];
            int atIdx = rawCmd.IndexOf('@');
            string command = (atIdx >= 0 ? rawCmd[..atIdx] : rawCmd).ToLowerInvariant();

            bool isAdmin = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.IsAdminAsync(chatId);

            await CommandDispatcher.DispatchAsync(chatId, command, cleanText, isAdmin, token, webAppUrl);
        }
        catch (Exception ex)
        {
            BotLogger.Error($"[TG Bot] Error handling message for chatId {chatId}", ex);
        }
    }

    internal static string GetReferralPromoCode()
    {
        string? envCode = Environment.GetEnvironmentVariable("REFERRAL_PROMO_CODE")?.Trim();
        return string.IsNullOrWhiteSpace(envCode) ? "JUF204" : envCode;
    }

    internal static string BuildReferralUrl(long chatId)
    {
        string promoCode = Uri.EscapeDataString(GetReferralPromoCode());
        string? envBase = Environment.GetEnvironmentVariable("REFERRAL_BASE_URL")?.Trim();
        if (!string.IsNullOrWhiteSpace(envBase))
        {
            string sep = envBase.Contains('?') ? "&" : "?";
            return $"{envBase}{sep}subid={chatId}&subid1={chatId}&sub_id1={chatId}";
        }

        return $"https://po-ru4.click/register?utm_campaign=852286&utm_source=affiliate&utm_medium=sr&a=Tlu0RchTyPcFYj&al=1818999&ac=signal&cid=997455&code={promoCode}&subid={chatId}&subid1={chatId}&sub_id1={chatId}";
    }

    internal static async Task SendLanguageSelector(string token, long chatId)
    {
        string lang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
        var inlineKeyboard = new
        {
            inline_keyboard = new object[]
            {
                new object[]
                {
                    new { text = "🇷🇺 Русский", callback_data = "set_lang_ru" },
                    new { text = "🇺🇦 Українська", callback_data = "set_lang_uk" },
                    new { text = "🇬🇧 English", callback_data = "set_lang_en" }
                }
            }
        };
        await SendMessageWithKeyboard(token, chatId, BotI18n.ChooseLanguagePrompt(lang), inlineKeyboard);
    }

    internal static string GetTrainerWebAppUrl(string baseUrl, long chatId, string botToken, string lang = "ru")
    {
        string cleanBase = string.IsNullOrWhiteSpace(baseUrl) ? _webAppUrl : baseUrl;
        int qIdx = cleanBase.IndexOf('?');
        if (qIdx >= 0) cleanBase = cleanBase[..qIdx];
        string trainerBase = $"{cleanBase.TrimEnd('/')}/trainer.html";
        string signedUrl = GetCustomWebAppUrl(trainerBase, chatId, botToken);
        string normLang = (lang ?? "ru").Trim().ToLowerInvariant() switch
        {
            "uk" or "ua" => "uk",
            "en" => "en",
            _ => "ru"
        };
        return $"{signedUrl}&lang={normLang}";
    }

    internal static (string Text, object Keyboard) BuildGatedWelcomePayload(string token, long chatId, string lang, string? webAppUrl = null)
    {
        string promoCode = System.Net.WebUtility.HtmlEncode(GetReferralPromoCode());
        string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
        string text = BotI18n.GatedWelcome(lang, promoCode, minDisp);
        string trainerUrl = GetTrainerWebAppUrl(string.IsNullOrWhiteSpace(webAppUrl) ? _webAppUrl : webAppUrl, chatId, token, lang);

        var inlineKeyboard = new
        {
            inline_keyboard = new object[]
            {
                new object[]
                {
                    new { text = BotI18n.BtnTrainer(lang), web_app = new { url = trainerUrl } }
                },
                new object[]
                {
                    new { text = BotI18n.BtnRegister(lang), url = BuildReferralUrl(chatId) }
                },
                new object[]
                {
                    new { text = BotI18n.BtnCheckReg(lang), callback_data = "check_reg" }
                },
                new object[]
                {
                    new { text = "🇷🇺 RU", callback_data = "set_lang_ru" },
                    new { text = "🇺🇦 UA", callback_data = "set_lang_uk" },
                    new { text = "🇬🇧 EN", callback_data = "set_lang_en" }
                }
            }
        };

        return (text, inlineKeyboard);
    }

    internal static async Task SendGatedWelcome(string token, long chatId, string? webAppUrl = null)
    {
        string lang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
        var (text, inlineKeyboard) = BuildGatedWelcomePayload(token, chatId, lang, webAppUrl);
        await SendMessageWithKeyboard(token, chatId, text, inlineKeyboard);
    }

    internal static async Task EditOrSendGatedWelcome(string token, long chatId, int messageId, string? webAppUrl = null)
    {
        string lang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
        var (text, inlineKeyboard) = BuildGatedWelcomePayload(token, chatId, lang, webAppUrl);
        bool edited = messageId > 0 && await EditMessageTextWithKeyboard(token, chatId, messageId, text, inlineKeyboard);
        if (!edited)
        {
            await SendMessageWithKeyboard(token, chatId, text, inlineKeyboard);
        }
    }

    private static string GetCustomWebAppUrl(string baseUrl, long chatId, string botToken)
    {
        long authDate = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        string dataToSign = $"{chatId}:{authDate}";
        using var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(botToken));
        byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(dataToSign));
        string sign = Convert.ToHexString(hash).ToLowerInvariant();
        string separator = baseUrl.Contains("?") ? "&" : "?";
        return $"{baseUrl}{separator}custom_user_id={chatId}&custom_user_sign={sign}&auth_date={authDate}";
    }

    internal static object BuildUserReplyKeyboard(string token, long chatId, string webAppUrl, string lang = "ru")
    {
        string customUrl = GetCustomWebAppUrl(webAppUrl, chatId, token);
        string trainerUrl = GetTrainerWebAppUrl(webAppUrl, chatId, token, lang);
        return new
        {
            keyboard = new object[]
            {
                new object[]
                {
                    new { text = BotI18n.BtnOpenApp(lang), web_app = new { url = customUrl } }
                },
                new object[]
                {
                    new { text = BotI18n.BtnTrainer(lang), web_app = new { url = trainerUrl } }
                },
                new object[]
                {
                    new { text = BotI18n.BtnHelp(lang) },
                    new { text = BotI18n.BtnLang(lang) }
                }
            },
            resize_keyboard = true,
            is_persistent = true
        };
    }

    internal static object BuildAdminReplyKeyboard(string token, long chatId, string webAppUrl)
    {
        string customUrl = GetCustomWebAppUrl(webAppUrl, chatId, token);
        string trainerUrl = GetTrainerWebAppUrl(webAppUrl, chatId, token);
        return new
        {
            keyboard = new object[]
            {
                new object[]
                {
                    new { text = BotI18n.BtnOpenApp("ru"), web_app = new { url = customUrl } },
                    new { text = BotI18n.BtnTrainer("ru"), web_app = new { url = trainerUrl } }
                },
                new object[]
                {
                    new { text = "👑 Админка" },
                    new { text = "➕ Админ" },
                    new { text = "🚫 Доступ" }
                }
            },
            resize_keyboard = true,
            is_persistent = true
        };
    }

    internal static async Task SendUserWelcome(string token, long chatId, string webAppUrl)
    {
        _ = ResetChatMenuButton(token, chatId);
        string lang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
        await SendMessageWithKeyboard(token, chatId, BotI18n.UserWelcome(lang), BuildUserReplyKeyboard(token, chatId, webAppUrl, lang));
    }

    internal static async Task SendAdminWelcome(string token, long chatId, string webAppUrl)
    {
        _ = ResetChatMenuButton(token, chatId);
        string text = "👑 <b>Панель администратора TradeAI</b>";
        await SendMessageWithKeyboard(token, chatId, text, BuildAdminReplyKeyboard(token, chatId, webAppUrl));
    }

    public static async Task AutoApproveUser(long chatId)
    {
        string? token = TelegramNotifier.GetToken();
        if (string.IsNullOrEmpty(token)) return;

        await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.AddAllowedUserAsync(chatId);

        // Notify user
        string userLang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
        await SendMessage(token, chatId, BotI18n.AutoApproved(userLang));
        await SendUserWelcome(token, chatId, _webAppUrl);

        // Notify admins
        List<long> adminsToNotify = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetAdminChatIdsAsync();
        
        foreach (long adminId in adminsToNotify)
        {
            await SendMessage(token, adminId, $"🔔 <b>Автоматическое открытие доступа</b>\n\nПользователь с Chat ID: <code>{chatId}</code> успешно прошел регистрацию и пополнил депозит!");
        }
    }
}
