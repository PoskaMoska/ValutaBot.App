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

    public static async Task ProcessPostback(long chatId, string pocketId, string status, double deposit)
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
        
        bool isRegEvent = status == "register" || status == "reg" || status == "lead" || status == "registration";
        bool isDepEvent = status == "deposit" || deposit > 0;
        bool isNewRegistration = !reg.HasRegistered && (isRegEvent || isDepEvent);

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
                await SendMessage(token, reg.ChatId, "🎉 <b>Депозит подтвержден. Бессрочный доступ открыт!</b>");
                await SendUserWelcome(token, reg.ChatId, _webAppUrl);
            }
        }
        else if (isNewRegistration && reg.ChatId > 0 && !HasMetDepositThreshold(reg) && !reg.TrialStartedAt.HasValue)
        {
            reg.TrialStartedAt = DateTime.UtcNow;
            reg.TrialEndsAt = DateTime.UtcNow.AddDays(3);
            InvalidateUserCache(reg.ChatId);
            string? token = TelegramNotifier.GetToken();
            if (!string.IsNullOrEmpty(token))
            {
                string safePocketId = System.Net.WebUtility.HtmlEncode(reg.PocketId ?? "");
                string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
                string trialWelcomeText = 
                    $"🎉 <b>Добро пожаловать!</b> Вам открыт полный доступ к боту на 3 дня (ID: <code>{safePocketId}</code>).\n\n" +
                    $"После пробного периода бессрочный доступ открывается при пополнении баланса Pocket Option от <b>{minDisp}</b>.\n\n" +
                    "Рекомендуем протестировать первые сигналы на демо-счёте брокера, чтобы освоиться с таймфреймами и стратегией Smart Money. Удачных сделок!";

                await SendMessage(token, reg.ChatId, trialWelcomeText);
                await SendUserWelcome(token, reg.ChatId, _webAppUrl);
            }
        }
        else if (isDepEvent && deposit > 0 && !unlockedPermanentNow && reg.ChatId > 0)
        {
            string? token = TelegramNotifier.GetToken();
            if (!string.IsNullOrEmpty(token))
            {
                string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
                await SendMessage(token, reg.ChatId,
                    $"ℹ️ <b>Зафиксировано пополнение ${reg.DepositAmount:F2}.</b>\n\n" +
                    $"Для открытия бессрочного доступа минимальный суммарный депозит — <b>{minDisp}</b> (≈ ${minDepositUsd:F2}). " +
                    "Ваш 3-дневный пробный период при этом полностью сохраняется.");
            }
        }
        
        await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.SaveRegistrationAsync(reg);
    }
}
