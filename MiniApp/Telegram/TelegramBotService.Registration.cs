using System;
using System.Threading.Tasks;

namespace ValutaBot.MiniApp;

public partial class TelegramBotService
{
    public class PocketRegistration
    {
        public long ChatId { get; set; }
        public string PocketId { get; set; } = "";
        public bool HasRegistered { get; set; }
        public bool HasDeposited { get; set; }
        public double DepositAmount { get; set; }
        public DateTime? TrialStartedAt { get; set; }
        public DateTime? TrialEndsAt { get; set; }
        public bool ReminderDay2Sent { get; set; }
        public bool ReminderDay248hSent { get; set; }
        public bool ReminderDay3Sent { get; set; }
        public bool TrialExpiredSent { get; set; }
    }

    /// <summary>
    /// Minimum cumulative deposit in USD required to unlock permanent access.
    /// Defaults to $1.20 (~50 UAH / 50 грн) since Pocket Partners {sumdep} is reported in USD.
    /// Override anytime via MIN_DEPOSIT_USD env var.
    /// </summary>
    internal static double GetMinDepositUsd()
    {
        string? raw = Environment.GetEnvironmentVariable("MIN_DEPOSIT_USD")?.Trim();
        if (!string.IsNullOrWhiteSpace(raw)
            && double.TryParse(raw, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double parsed)
            && double.IsFinite(parsed) && parsed > 0.0)
        {
            return parsed;
        }
        return 1.20;
    }

    internal static string GetMinDepositDisplay()
    {
        string? raw = Environment.GetEnvironmentVariable("MIN_DEPOSIT_DISPLAY")?.Trim();
        return string.IsNullOrWhiteSpace(raw) ? "50 грн" : raw;
    }

    internal static bool HasMetDepositThreshold(PocketRegistration? reg)
        => reg != null && reg.HasDeposited && reg.DepositAmount >= GetMinDepositUsd() - 1e-6;

    public static async Task ProcessPostback(
        long chatId,
        string pocketId,
        string status,
        double deposit,
        IReadOnlyDictionary<string, string>? extraMeta = null)
    {
        if (string.IsNullOrEmpty(pocketId) || 
            pocketId.Contains("[") || pocketId.Contains("]") || 
            pocketId.Contains("{") || pocketId.Contains("}") || 
            pocketId.Equals("uid", StringComparison.OrdinalIgnoreCase))
        {
            Console.WriteLine($"[Postback] Ignored test postback with macro placeholder: pocketId={pocketId}");
            return;
        }

        var reg = await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.GetPocketRegistrationAsync(pocketId);
        if (reg == null)
        {
            reg = new PocketRegistration { PocketId = pocketId };
        }
        
        if (chatId > 0) reg.ChatId = chatId;

        bool wasRegisteredBefore = reg.HasRegistered;
        bool wasDepositedBefore = reg.HasDeposited || reg.DepositAmount > 0;
        double previousDepositTotal = reg.DepositAmount;
        
        bool isRegEvent = status == "register" || status == "reg" || status == "lead" || status == "registration";
        bool isDepEvent = status == "deposit" || deposit > 0;
        bool isNewRegistration = !wasRegisteredBefore && (isRegEvent || isDepEvent);

        if (isRegEvent)
        {
            reg.HasRegistered = true;
        }

        double minDepositUsd = GetMinDepositUsd();
        bool unlockedPermanentNow = false;
        if (isDepEvent)
        {
            reg.HasRegistered = true;
            if (deposit > 0 && double.IsFinite(deposit))
            {
                reg.DepositAmount += deposit;
            }
            if (reg.DepositAmount >= minDepositUsd - 1e-6)
            {
                reg.HasDeposited = true;
                unlockedPermanentNow = true;
            }
        }

        if (unlockedPermanentNow && reg.ChatId > 0)
        {
            await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.AddAllowedUserAsync(reg.ChatId);
            InvalidateUserCache(reg.ChatId);
            string? token = TelegramNotifier.GetToken();
            if (!string.IsNullOrEmpty(token))
            {
                string userLang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(reg.ChatId);
                await SendMessage(token, reg.ChatId, BotI18n.DepositConfirmedPermanent(userLang));
                await SendUserWelcome(token, reg.ChatId, _webAppUrl);
            }
        }
        else if (isNewRegistration && reg.ChatId > 0 && !HasMetDepositThreshold(reg))
        {
            InvalidateUserCache(reg.ChatId);
            string? token = TelegramNotifier.GetToken();
            if (!string.IsNullOrEmpty(token))
            {
                string userLang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(reg.ChatId);
                string safePocketId = System.Net.WebUtility.HtmlEncode(reg.PocketId ?? "");
                string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
                var depositKeyboard = new
                {
                    inline_keyboard = new object[]
                    {
                        new object[]
                        {
                            new { text = BotI18n.BtnCheckDepAgain(userLang), callback_data = $"check_dep_{reg.PocketId}" }
                        }
                    }
                };
                await SendMessageWithKeyboard(token, reg.ChatId, BotI18n.RegistrationNeedsDeposit(userLang, safePocketId, minDisp), depositKeyboard);
            }
        }
        else if (isDepEvent && deposit > 0 && !unlockedPermanentNow && reg.ChatId > 0)
        {
            string? token = TelegramNotifier.GetToken();
            if (!string.IsNullOrEmpty(token))
            {
                string userLang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(reg.ChatId);
                string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
                var depositKeyboard = new
                {
                    inline_keyboard = new object[]
                    {
                        new object[]
                        {
                            new { text = BotI18n.BtnCheckDepAgain(userLang), callback_data = $"check_dep_{reg.PocketId}" }
                        }
                    }
                };
                await SendMessageWithKeyboard(token, reg.ChatId, BotI18n.PartialDeposit(userLang, reg.DepositAmount, minDisp, minDepositUsd), depositKeyboard);
            }
        }
        
        await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.SaveRegistrationAsync(reg);

        // Rich admin alert for new referral registration, FTD, or repeat deposit (non-fatal)
        if (isDepEvent || isNewRegistration)
        {
            try
            {
                await NotifyAdminsAboutPostbackAsync(
                    reg,
                    status,
                    deposit,
                    isDepEvent,
                    wasDepositedBefore,
                    previousDepositTotal,
                    minDepositUsd,
                    extraMeta);
            }
            catch (Exception ex)
            {
                BotLogger.Warn($"[Postback] Admin notification failed (non-fatal): {ex.Message}");
            }
        }
    }

    private static async Task<string> TryGetTelegramUserDisplayAsync(long chatId)
    {
        if (chatId <= 0) return "не привязан";
        string? token = TelegramNotifier.GetToken();
        if (string.IsNullOrEmpty(token)) return $"<code>{chatId}</code>";

        try
        {
            using var cts = new System.Threading.CancellationTokenSource(TimeSpan.FromSeconds(4));
            var resp = await _httpClient.GetAsync($"https://api.telegram.org/bot{token}/getChat?chat_id={chatId}", cts.Token);
            if (!resp.IsSuccessStatusCode) return $"<code>{chatId}</code>";

            string body = await resp.Content.ReadAsStringAsync(cts.Token);
            using var doc = System.Text.Json.JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("ok", out var okEl) && okEl.GetBoolean()
                && doc.RootElement.TryGetProperty("result", out var res))
            {
                string first = res.TryGetProperty("first_name", out var fn) ? (fn.GetString() ?? "").Trim() : "";
                string last = res.TryGetProperty("last_name", out var ln) ? (ln.GetString() ?? "").Trim() : "";
                string uname = res.TryGetProperty("username", out var un) ? (un.GetString() ?? "").Trim() : "";
                string fullName = string.Join(" ", new[] { first, last }.Where(s => !string.IsNullOrEmpty(s)));

                var parts = new List<string>();
                if (!string.IsNullOrEmpty(fullName)) parts.Add(System.Net.WebUtility.HtmlEncode(fullName));
                if (!string.IsNullOrEmpty(uname)) parts.Add($"@{System.Net.WebUtility.HtmlEncode(uname)}");
                parts.Add($"<code>{chatId}</code>");
                return string.Join(" | ", parts);
            }
        }
        catch { }

        return $"<code>{chatId}</code>";
    }

    private static async Task NotifyAdminsAboutPostbackAsync(
        PocketRegistration reg,
        string status,
        double deposit,
        bool isDepEvent,
        bool wasDepositedBefore,
        double previousDepositTotal,
        double minDepositUsd,
        IReadOnlyDictionary<string, string>? extraMeta)
    {
        string safeUid = System.Net.WebUtility.HtmlEncode(reg.PocketId ?? "");
        string tgDisplay = await TryGetTelegramUserDisplayAsync(reg.ChatId);
        var counts = await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.GetRegistrationSummaryCountsAsync();

        string header = isDepEvent
            ? (wasDepositedBefore ? "💵 <b>ПОВТОРНЫЙ ДЕПОЗИТ!</b>" : "💰 <b>ПЕРВЫЙ ДЕПОЗИТ (FTD)!</b>")
            : "🆕 <b>НОВАЯ РЕГИСТРАЦИЯ ПО РЕФ-ССЫЛКЕ!</b>";

        var sb = new System.Text.StringBuilder();
        sb.AppendLine(header);
        sb.AppendLine($"• Pocket UID: <code>{safeUid}</code>");
        sb.AppendLine($"• Telegram: {tgDisplay}");

        if (isDepEvent)
        {
            if (deposit > 0)
                sb.AppendLine($"• Сумма пополнения: <b>+${deposit:F2}</b>");
            sb.AppendLine($"• Всего внесено клиентом: <b>${reg.DepositAmount:F2}</b>" +
                (wasDepositedBefore ? $" (было ${previousDepositTotal:F2})" : ""));

            if (reg.TrialStartedAt.HasValue)
            {
                var elapsed = DateTime.UtcNow - reg.TrialStartedAt.Value;
                if (elapsed.TotalMinutes >= 1)
                {
                    string spanText = elapsed.TotalDays >= 1
                        ? $"{(int)elapsed.TotalDays} дн. {elapsed.Hours} ч."
                        : $"{(int)elapsed.TotalHours} ч. {elapsed.Minutes} мин.";
                    sb.AppendLine($"• От регистрации до депозита: <b>{spanText}</b>");
                }
            }

            if (reg.HasDeposited)
            {
                sb.AppendLine("• Доступ: <b>✅ Бессрочный открыт</b>");
            }
            else
            {
                double rem = Math.Max(0, minDepositUsd - reg.DepositAmount);
                sb.AppendLine($"• Доступ: <b>⏳ До бессрочного не хватает ${rem:F2}</b>");
            }
        }
        else
        {
            if (reg.ChatId <= 0)
                sb.AppendLine("• Доступ: <b>ℹ️ Регистрация без Telegram ID</b>");
            else
                sb.AppendLine("• Доступ: <b>⏳ Зарегистрирован (ожидает депозит)</b>");
        }

        if (!string.IsNullOrWhiteSpace(status))
            sb.AppendLine($"• Событие: <code>{System.Net.WebUtility.HtmlEncode(status)}</code>");

        if (extraMeta != null && extraMeta.Count > 0)
        {
            var metaItems = new List<string>();
            foreach (var kv in extraMeta.OrderBy(k => k.Key, StringComparer.OrdinalIgnoreCase))
            {
                metaItems.Add($"{System.Net.WebUtility.HtmlEncode(kv.Key)}=<code>{System.Net.WebUtility.HtmlEncode(kv.Value)}</code>");
            }
            sb.AppendLine($"• Доп. данные: {string.Join(", ", metaItems)}");
        }

        sb.AppendLine($"• Время: <code>{DateTime.UtcNow:dd.MM.yyyy HH:mm:ss} UTC</code>");
        sb.Append($"📊 База: <b>{counts.TotalRegs}</b> рег | <b>{counts.TotalFtd}</b> FTD | депов: <b>${counts.TotalDepositsUsd:F2}</b>");

        await SendMessageToAdmins(sb.ToString());
    }
}
