using System;

namespace ValutaBot.MiniApp;

/// <summary>
/// Centralized RU / UK / EN localization for Telegram bot chat messages and keyboards.
/// Auto-detects from Telegram user language_code on first contact and respects manual overrides.
/// </summary>
public static class BotI18n
{
    public static string NormalizeExplicit(string? code)
    {
        if (string.IsNullOrWhiteSpace(code)) return "ru";
        string c = code.Trim().ToLowerInvariant();
        if (c == "uk" || c == "ua") return "uk";
        if (c == "en") return "en";
        return "ru";
    }

    public static string NormalizeFromTelegramCode(string? tgLanguageCode)
    {
        if (string.IsNullOrWhiteSpace(tgLanguageCode)) return "ru";
        string c = tgLanguageCode.Trim().ToLowerInvariant();
        if (c.StartsWith("uk", StringComparison.Ordinal)) return "uk";
        if (c.StartsWith("ru", StringComparison.Ordinal)
            || c.StartsWith("be", StringComparison.Ordinal)
            || c.StartsWith("kk", StringComparison.Ordinal))
            return "ru";
        return "en";
    }

    public static string BtnOpenApp(string lang) => lang switch
    {
        "uk" => "📊 Відкрити TradeAI",
        "en" => "📊 Open TradeAI",
        _ => "📊 Открыть TradeAI"
    };

    public static string BtnTrainer(string lang) => lang switch
    {
        "uk" => "🎓 Тренажер (без ризику)",
        "en" => "🎓 Trainer (risk-free)",
        _ => "🎓 Тренажёр (без риска)"
    };

    public static string BtnHelp(string lang) => lang switch
    {
        "uk" => "❓ Інструкція як користуватись ботом",
        "en" => "❓ How to use the bot",
        _ => "❓ Инструкция как пользоваться ботом"
    };

    public static string BtnLang(string lang) => lang switch
    {
        "uk" => "🌐 Мова (UA)",
        "en" => "🌐 Language (EN)",
        _ => "🌐 Язык (RU)"
    };

    public static bool IsHelpButtonText(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        string t = text.Trim();
        return t == "❓ Инструкция"
            || t == "❓ Инструкция как пользоваться ботом"
            || t == "❓ Інструкція як користуватись ботом"
            || t == "❓ How to use the bot";
    }

    public static bool IsLangButtonText(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        string t = text.Trim();
        return t.StartsWith("🌐 ", StringComparison.Ordinal);
    }

    public static string BtnRegister(string lang) => lang switch
    {
        "uk" => "1️⃣ Зареєструватися на Pocket Option",
        "en" => "1️⃣ Register on Pocket Option",
        _ => "1️⃣ Зарегистрироваться на Pocket Option"
    };

    public static string BtnCheckReg(string lang) => lang switch
    {
        "uk" => "✅ Я зареєструвався, відкрити доступ",
        "en" => "✅ I registered, unlock access",
        _ => "✅ Я зарегистрировался, открыть доступ"
    };

    public static string BtnCheckDepAgain(string lang) => lang switch
    {
        "uk" => "💵 Перевірити депозит знову",
        "en" => "💵 Check deposit again",
        _ => "💵 Проверить депозит снова"
    };

    public static string GatedWelcome(string lang, string promoCode) => lang switch
    {
        "uk" => "🤖 <b>TradeAI — AI аналіз графіків</b>\n\n" +
                "🎓 <b>Спробуйте безкоштовний інтерактивний тренажер прямо зараз</b> — тренуйтесь на реальних графіках без реєстрації та ризику!\n\n" +
                "Щоб відкрити доступ до бойового AI-аналізатора:\n" +
                "1. Зареєструйтеся на Pocket Option\n" +
                "2. Натисніть «Я зареєструвався»\n\n" +
                "🎁 <b>Вам буде нараховано безкоштовний тест-драйв на 3 дні</b> для перевірки сигналів на демо-рахунку без ризику!\n" +
                $"💎 Промокод <code>{promoCode}</code> дає <b>+60% бонус</b> до депозиту (від $50).\n\n" +
                "Це займає 1 хвилину.",
        "en" => "🤖 <b>TradeAI — AI Chart Analysis</b>\n\n" +
                "🎓 <b>Try our free interactive trainer right now</b> — practice on real charts with zero risk and no registration required!\n\n" +
                "To unlock the live AI analyzer:\n" +
                "1. Register on Pocket Option\n" +
                "2. Tap \"I registered\"\n\n" +
                "🎁 <b>You will get a free 3-day test drive</b> to test signals on a demo account with zero risk!\n" +
                $"💎 Promo code <code>{promoCode}</code> gives a <b>+60% deposit bonus</b> (from $50).\n\n" +
                "Takes less than 1 minute.",
        _ => "🤖 <b>TradeAI — AI анализ графиков</b>\n\n" +
             "🎓 <b>Попробуйте бесплатный интерактивный тренажёр прямо сейчас</b> — тренируйтесь на реальных графиках без регистрации и риска!\n\n" +
             "Чтобы открыть доступ к боевому AI-анализатору:\n" +
             "1. Зарегистрироваться на Pocket Option\n" +
             "2. Нажать «Я зарегистрировался»\n\n" +
             "🎁 <b>Вам будет начислен бесплатный тест-драйв на 3 дня</b> для проверки сигналов на демо-счёте без риска!\n" +
             $"💎 Промокод <code>{promoCode}</code> даёт <b>+60% бонус</b> к депозиту (от $50).\n\n" +
             "Это занимает 1 минуту."
    };

    public static string UserWelcome(string lang) => lang switch
    {
        "uk" => "✅ <b>Доступ відкрито!</b>\n\nНатисніть кнопку <b>📊 Відкрити TradeAI</b> внизу чату, щоб запустити аналізатор.",
        "en" => "✅ <b>Access unlocked!</b>\n\nTap <b>📊 Open TradeAI</b> at the bottom of the chat to launch the analyzer.",
        _ => "✅ <b>Доступ открыт!</b>\n\nИспользуйте кнопку <b>📊 Открыть TradeAI</b> в меню внизу чата, чтобы запустить анализатор."
    };

    public static string HelpText(string lang) => lang switch
    {
        "uk" => "📖 <b>Інструкція з використання TradeAI:</b>\n\n" +
                "1. Натисніть кнопку <b>📊 Відкрити TradeAI</b> внизу екрана.\n" +
                "2. Оберіть потрібну валютну пару та таймфрейм.\n" +
                "3. Бот проаналізує ринок за допомогою нейромережі та індикаторів і видасть прогноз (ВГОРУ / ВНИЗ) з відсотком впевненості.",
        "en" => "📖 <b>How to use TradeAI:</b>\n\n" +
                "1. Tap <b>📊 Open TradeAI</b> at the bottom of the screen.\n" +
                "2. Select your currency pair and timeframe.\n" +
                "3. The bot analyzes the market using neural networks & indicators and gives a BUY / PUT forecast with confidence %.",
        _ => "📖 <b>Инструкция по использованию TradeAI:</b>\n\n" +
             "1. Нажмите кнопку <b>📊 Открыть TradeAI</b> внизу экрана.\n" +
             "2. Выберите интересующую валютную пару и таймфрейм.\n" +
             "3. Бот проанализирует рынок по техническим индикаторам, объемам и выдаст точный прогноз (BUY/PUT) с процентом уверенности."
    };

    public static string UnknownCommand(string lang) => lang switch
    {
        "uk" => "❓ <b>Невідома команда.</b>\nСкористайтеся кнопками меню або введіть /start.",
        "en" => "❓ <b>Unknown command.</b>\nUse the menu buttons or type /start.",
        _ => "❓ <b>Неизвестная команда.</b>\nВоспользуйтесь кнопками меню или введите /start."
    };

    public static string AlreadyAllowedToast(string lang) => lang switch
    {
        "uk" => "Доступ уже відкрито!",
        "en" => "Access is already unlocked!",
        _ => "Доступ уже открыт!"
    };

    public static string EnterIdToast(string lang) => lang switch
    {
        "uk" => "Введіть ваш ID",
        "en" => "Enter your ID",
        _ => "Введите ваш ID"
    };

    public static string AskPocketId(string lang) => lang switch
    {
        "uk" => "✍️ <b>Будь ласка, введіть ваш ID акаунта Pocket Option.</b>\n\n" +
                "Його можна знайти в особистому кабінеті Pocket Option (число з 7–10 цифр у профілі).\n\n" +
                "🎁 Після введення вам одразу відкриється 3 дні безкоштовного тест-драйву!",
        "en" => "✍️ <b>Please enter your Pocket Option account ID.</b>\n\n" +
                "You can find it in your Pocket Option profile (a 7–10 digit number).\n\n" +
                "🎁 Right after entering it, your free 3-day test drive will unlock!",
        _ => "✍️ <b>Пожалуйста, введите ваш ID аккаунта Pocket Option.</b>\n\n" +
             "Вы можете найти его в личном кабинете Pocket Option (это число из 7-10 цифр в вашем профиле).\n\n" +
             "🎁 После ввода вам сразу откроется 3 дня бесплатного тест-драйва!"
    };

    public static string CheckingDepositToast(string lang) => lang switch
    {
        "uk" => "Перевірка депозиту...",
        "en" => "Checking deposit...",
        _ => "Проверка депозита..."
    };

    public static string PocketIdTaken(string lang) => lang switch
    {
        "uk" => "❌ <b>Цей Pocket ID вже прив'язаний до іншого Telegram-акаунта.</b>",
        "en" => "❌ <b>This Pocket ID is already linked to another Telegram account.</b>",
        _ => "❌ <b>Этот Pocket ID уже привязан к другому Telegram-аккаунту.</b>"
    };

    public static string DepositConfirmedPermanent(string lang) => lang switch
    {
        "uk" => "🎉 <b>Депозит підтверджено. Безстроковий доступ відкрито!</b>",
        "en" => "🎉 <b>Deposit confirmed. Lifetime access unlocked!</b>",
        _ => "🎉 <b>Депозит подтвержден. Бессрочный доступ открыт!</b>"
    };

    public static string DepositNotFound(string lang, string minDisp) => lang switch
    {
        "uk" => $"❌ <b>Депозит від {minDisp} поки не знайдено.</b>\n\nПереконайтеся, що ви поповнили рахунок Pocket Option щонайменше на <b>{minDisp}</b>. Якщо ви вже внесли кошти, брокеру може знадобитися 1–2 хвилини для синхронізації. Спробуйте натиснути кнопку ще раз.",
        "en" => $"❌ <b>Deposit of {minDisp}+ not found yet.</b>\n\nPlease make sure you funded your Pocket Option account with at least <b>{minDisp}</b>. If you just deposited, it may take 1–2 minutes to sync. Tap the button again.",
        _ => $"❌ <b>Депозит от {minDisp} пока не обнаружен.</b>\n\nПожалуйста, убедитесь, что вы пополнили баланс на брокерском счете Pocket Option минимум на <b>{minDisp}</b>. Если вы уже внесли депозит, брокеру может потребоваться 1-2 минуты для синхронизации данных. Попробуйте нажать кнопку еще раз."
    };

    public static string TrialWelcome(string lang, string safePocketId, string minDisp) => lang switch
    {
        "uk" => $"🎉 <b>Ласкаво просимо!</b> Вам відкрито повний доступ до бота на 3 дні (ID: <code>{safePocketId}</code>).\n\n" +
                $"Після пробного періоду безстроковий доступ відкривається при поповненні балансу Pocket Option від <b>{minDisp}</b>.\n\n" +
                "Рекомендуємо протестувати перші сигнали на демо-рахунку брокера, щоб освоїтися з таймфреймами. Вдалих угод!",
        "en" => $"🎉 <b>Welcome!</b> Full 3-day trial access is now unlocked (ID: <code>{safePocketId}</code>).\n\n" +
                $"After the trial, lifetime access unlocks with a Pocket Option deposit of <b>{minDisp}+</b>.\n\n" +
                "We recommend testing your first signals on a demo account to get comfortable with timeframes. Good luck!",
        _ => $"🎉 <b>Добро пожаловать!</b> Вам открыт полный доступ к боту на 3 дня (ID: <code>{safePocketId}</code>).\n\n" +
             $"После пробного периода бессрочный доступ открывается при пополнении баланса Pocket Option от <b>{minDisp}</b>.\n\n" +
             "Рекомендуем протестировать первые сигналы на демо-счёте брокера, чтобы освоиться с таймфреймами и стратегией Smart Money. Удачных сделок!"
    };

    public static string PartialDeposit(string lang, double totalUsd, string minDisp, double minUsd) => lang switch
    {
        "uk" => $"ℹ️ <b>Зафіксовано поповнення ${totalUsd:F2}.</b>\n\n" +
                $"Для відкриття безстрокового доступу мінімальний сумарний депозит — <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
                "Ваш 3-денний пробний період при цьому повністю зберігається.",
        "en" => $"ℹ️ <b>Deposit of ${totalUsd:F2} recorded.</b>\n\n" +
                $"Minimum total deposit for lifetime access is <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
                "Your 3-day trial remains fully active.",
        _ => $"ℹ️ <b>Зафиксировано пополнение ${totalUsd:F2}.</b>\n\n" +
             $"Для открытия бессрочного доступа минимальный суммарный депозит — <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
             "Ваш 3-дневный пробный период при этом полностью сохраняется."
    };

    public static string AutoApproved(string lang) => lang switch
    {
        "uk" => "🎉 <b>Вітаємо! Ваш акаунт Pocket Option успішно підтверджено автоматично.</b>",
        "en" => "🎉 <b>Congratulations! Your Pocket Option account has been verified automatically.</b>",
        _ => "🎉 <b>Поздравляем! Ваш аккаунт Pocket Option успешно подтвержден автоматически.</b>"
    };

    public static string AccessApproved(string lang) => lang switch
    {
        "uk" => "🎉 <b>Вітаємо! Доступ до AI-аналізатора відкрито.</b>",
        "en" => "🎉 <b>Congratulations! Access to the AI analyzer is now open.</b>",
        _ => "🎉 <b>Поздравляем! Доступ к ИИ-анализатору открыт.</b>"
    };

    public static string AccessDeclined(string lang) => lang switch
    {
        "uk" => "❌ <b>Доступ відхилено.</b>\n\n" +
                "Реєстрацію з вказаним ID не знайдено за нашим реферальним посиланням.\n\n" +
                "Переконайтеся, що ви створили новий акаунт саме за нашим посиланням та ввели коректний ID.",
        "en" => "❌ <b>Access declined.</b>\n\n" +
                "No registration with this ID was found under our referral link.\n\n" +
                "Please make sure you created a new account via our link and entered the correct ID.",
        _ => "❌ <b>Доступ отклонен.</b>\n\n" +
             "Регистрация с указанным ID не найдена под нашей реферальной ссылкой.\n\n" +
             "Пожалуйста, убедитесь, что вы зарегистрировали новый аккаунт строго по нашей ссылке и ввели корректный ID."
    };

    public static string ChooseLanguagePrompt(string lang) => lang switch
    {
        "uk" => "🌐 <b>Оберіть мову інтерфейсу (чат + MiniApp):</b>",
        "en" => "🌐 <b>Choose your interface language (chat + MiniApp):</b>",
        _ => "🌐 <b>Выберите язык интерфейса (чат + MiniApp):</b>"
    };

    public static string LanguageChanged(string lang) => lang switch
    {
        "uk" => "✅ Мову змінено на <b>Українську 🇺🇦</b>",
        "en" => "✅ Language changed to <b>English 🇬🇧</b>",
        _ => "✅ Язык изменён на <b>Русский 🇷🇺</b>"
    };
}
