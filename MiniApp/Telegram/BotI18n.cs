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

    public static string BtnOpenApp(string lang) => "📈 TradeAI";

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
        "uk" => "2️⃣ Я зареєструвався — відкрити доступ",
        "en" => "2️⃣ I registered — unlock access",
        _ => "2️⃣ Я зарегистрировался — открыть доступ"
    };

    public static string BtnRetryId(string lang) => lang switch
    {
        "uk" => "🔄 Ввести ID ще раз",
        "en" => "🔄 Enter ID again",
        _ => "🔄 Ввести ID ещё раз"
    };

    public static string BtnCancel(string lang) => lang switch
    {
        "uk" => "← Скасувати",
        "en" => "← Cancel",
        _ => "← Отмена"
    };

    public static string BtnCheckDepAgain(string lang) => lang switch
    {
        "uk" => "💵 Перевірити депозит знову",
        "en" => "💵 Check deposit again",
        _ => "💵 Проверить депозит снова"
    };

    public static string GatedWelcome(string lang, string promoCode, string minDisp = "50 грн") => lang switch
    {
        "uk" => "🤖 <b>TradeAI — AI аналіз графіків Pocket Option</b>\n" +
                "Нейромережа аналізує живі котирування в реальному часі та підказує напрямок (<b>ВГОРУ / ВНИЗ</b>) і ймовірність у %.\n\n" +
                "🎓 <b>Спробуйте безкоштовний тренажер прямо зараз</b> — без реєстрації та ризику!\n\n" +
                "<b>Як відкрити безстроковий доступ до TradeAI (1 хв):</b>\n" +
                "1. Зареєструйтеся на Pocket Option за нашим посиланням\n" +
                $"2. Поповніть баланс від <b>{minDisp}</b> і натисніть «Я зареєструвався»\n\n" +
                $"💎 Промокод <code>{promoCode}</code> дає <b>+60% бонус</b> (діє при поповненні від $50).",
        "en" => "🤖 <b>TradeAI — AI Pocket Option Chart Analysis</b>\n" +
                "Our neural network analyzes live quotes in real time and suggests direction (<b>UP / DOWN</b>) with win probability %.\n\n" +
                "🎓 <b>Try the free interactive trainer right now</b> — no registration, zero risk!\n\n" +
                "<b>How to unlock lifetime access to TradeAI (1 min):</b>\n" +
                "1. Register on Pocket Option via our link\n" +
                $"2. Fund your account from <b>{minDisp}</b> and tap \"I registered\"\n\n" +
                $"💎 Promo code <code>{promoCode}</code> gives a <b>+60% bonus</b> (on deposits from $50).",
        _ => "🤖 <b>TradeAI — AI анализ графиков Pocket Option</b>\n" +
             "Нейросеть анализирует живые котировки в реальном времени и подсказывает направление (<b>ВВЕРХ / ВНИЗ</b>) и вероятность в %.\n\n" +
             "🎓 <b>Попробуйте бесплатный тренажёр прямо сейчас</b> — без регистрации и риска!\n\n" +
             "<b>Как открыть бессрочный доступ к TradeAI (1 мин):</b>\n" +
             "1. Зарегистрируйтесь на Pocket Option по нашей ссылке\n" +
             $"2. Пополните баланс от <b>{minDisp}</b> и нажмите «Я зарегистрировался»\n\n" +
             $"💎 Промокод <code>{promoCode}</code> даёт <b>+60% бонус</b> (действует при пополнении от $50)."
    };

    public static string UserWelcome(string lang) => lang switch
    {
        "uk" => "✅ <b>Доступ відкрито!</b>\n\n" +
                "• Натисніть <b>📈 TradeAI</b> внизу чату, щоб запустити AI-аналізатор.\n" +
                "• Якщо ви новачок — пройдіть <b>🎓 Тренажер</b> (10 хв) і почніть з демо-рахунку.",
        "en" => "✅ <b>Access unlocked!</b>\n\n" +
                "• Tap <b>📈 TradeAI</b> at the bottom of the chat to launch the AI analyzer.\n" +
                "• New to trading? Try <b>🎓 Trainer</b> (10 min) and start on a demo account.",
        _ => "✅ <b>Доступ открыт!</b>\n\n" +
             "• Нажмите <b>📈 TradeAI</b> внизу чата, чтобы запустить AI-анализатор.\n" +
             "• Если вы новичок — пройдите <b>🎓 Тренажёр</b> (10 мин) и начните с демо-счёта."
    };

    public static string HelpText(string lang) => lang switch
    {
        "uk" => "📖 <b>Інструкція з використання TradeAI:</b>\n\n" +
                "1. Натисніть кнопку <b>📈 TradeAI</b> внизу екрана.\n" +
                "2. Оберіть валютну пару та таймфрейм (синхронно з Pocket Option).\n" +
                "3. Натисніть аналіз на <b>зеленому світлофорі (0:00)</b> — бот видасть напрямок (ВГОРУ / ВНИЗ) і ймовірність у %.\n\n" +
                "🎓 Порада новачкам: пройдіть <b>Тренажер</b> у меню — він за 10 хв навчить читати графік і не ловити пастки.",
        "en" => "📖 <b>How to use TradeAI:</b>\n\n" +
                "1. Tap <b>📈 TradeAI</b> at the bottom of the screen.\n" +
                "2. Pick your currency pair and timeframe (matching Pocket Option).\n" +
                "3. Run analysis on the <b>green traffic light (0:00)</b> — the bot gives direction (UP / DOWN) and probability %.\n\n" +
                "🎓 Tip for beginners: try the <b>Trainer</b> in the menu — in 10 min it teaches you to read charts and avoid traps.",
        _ => "📖 <b>Инструкция по использованию TradeAI:</b>\n\n" +
             "1. Нажмите кнопку <b>📈 TradeAI</b> внизу экрана.\n" +
             "2. Выберите валютную пару и таймфрейм (как в Pocket Option).\n" +
             "3. Запускайте анализ на <b>зелёном светофоре (0:00)</b> — бот покажет направление (ВВЕРХ / ВНИЗ) и вероятность в %.\n\n" +
             "🎓 Совет новичкам: пройдите <b>Тренажёр</b> в меню — он за 10 мин научит читать график и отсеивать ловушки."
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
                "✅ Після підтвердження реєстрації та депозиту вам одразу відкриється безстроковий доступ!",
        "en" => "✍️ <b>Please enter your Pocket Option account ID.</b>\n\n" +
                "You can find it in your Pocket Option profile (a 7–10 digit number).\n\n" +
                "✅ Once your registration and deposit are confirmed, lifetime access unlocks automatically!",
        _ => "✍️ <b>Пожалуйста, введите ваш ID аккаунта Pocket Option.</b>\n\n" +
             "Вы можете найти его в личном кабинете Pocket Option (это число из 7-10 цифр в вашем профиле).\n\n" +
             "✅ После подтверждения регистрации и депозита вам сразу откроется бессрочный доступ!"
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

    public static string RegistrationNeedsDeposit(string lang, string safePocketId, string minDisp) => lang switch
    {
        "uk" => $"✅ <b>Реєстрацію підтверджено (ID: <code>{safePocketId}</code>)!</b>\n\n" +
                $"Щоб відкрити безстроковий доступ до бойового AI-аналізатора, поповніть баланс Pocket Option щонайменше на <b>{minDisp}</b> та натисніть кнопку перевірки нижче.",
        "en" => $"✅ <b>Registration confirmed (ID: <code>{safePocketId}</code>)!</b>\n\n" +
                $"To unlock lifetime access to the live AI analyzer, fund your Pocket Option balance with at least <b>{minDisp}</b> and tap the button below.",
        _ => $"✅ <b>Регистрация подтверждена (ID: <code>{safePocketId}</code>)!</b>\n\n" +
             $"Чтобы открыть бессрочный доступ к боевому AI-анализатору, пополните баланс Pocket Option минимум на <b>{minDisp}</b> и нажмите кнопку проверки ниже."
    };

    public static string PartialDeposit(string lang, double totalUsd, string minDisp, double minUsd) => lang switch
    {
        "uk" => $"ℹ️ <b>Зафіксовано поповнення ${totalUsd:F2}.</b>\n\n" +
                $"Для відкриття безстрокового доступу мінімальний сумарний депозит — <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
                "Поповніть баланс на суму, якої не вистачає, та натисніть кнопку перевірки нижче.",
        "en" => $"ℹ️ <b>Deposit of ${totalUsd:F2} recorded.</b>\n\n" +
                $"Minimum total deposit for lifetime access is <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
                "Please top up the remaining amount and tap the check button below.",
        _ => $"ℹ️ <b>Зафиксировано пополнение ${totalUsd:F2}.</b>\n\n" +
             $"Для открытия бессрочного доступа минимальный суммарный депозит — <b>{minDisp}</b> (≈ ${minUsd:F2}). " +
             "Допополните баланс на недостающую сумму и нажмите кнопку проверки ниже."
    };

    public static string PocketIdNotFound(string lang) => lang switch
    {
        "uk" => "❌ <b>Ваш ID поки не знайдено в базі реєстрацій.</b>\n\n" +
                "Переконайтеся, що ви зареєструвалися саме за нашим посиланням.\n" +
                "Якщо ви щойно створили акаунт, брокеру потрібно 1–2 хвилини на синхронізацію — натисніть <b>«Ввести ID ще раз»</b> нижче.",
        "en" => "❌ <b>Your ID wasn't found in our registration database yet.</b>\n\n" +
                "Make sure you registered via our referral link.\n" +
                "If you just created your account, the broker may need 1–2 minutes to sync — tap <b>\"Enter ID again\"</b> below.",
        _ => "❌ <b>Ваш ID пока не найден в базе регистраций.</b>\n\n" +
             "Убедитесь, что вы зарегистрировались именно по нашей ссылке.\n" +
             "Если вы только что создали аккаунт, брокеру нужно 1–2 минуты на синхронизацию — нажмите <b>«Ввести ID ещё раз»</b> ниже."
    };

    public static string InvalidPocketIdFormat(string lang) => lang switch
    {
        "uk" => "❌ <b>Невірний формат ID.</b>\n\nНатисніть <b>«Ввести ID ще раз»</b> нижче та надішліть тільки цифри вашого Pocket Option ID (7–10 цифр із профілю).",
        "en" => "❌ <b>Invalid ID format.</b>\n\nTap <b>\"Enter ID again\"</b> below and send only the digits of your Pocket Option ID (7–10 digits from your profile).",
        _ => "❌ <b>Неверный формат ID.</b>\n\nНажмите <b>«Ввести ID ещё раз»</b> ниже и отправьте только цифры вашего Pocket Option ID (7–10 цифр из профиля)."
    };

    public static string CancelToast(string lang) => lang switch
    {
        "uk" => "Скасовано",
        "en" => "Cancelled",
        _ => "Отменено"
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

    public static string LanguageChangedPlain(string lang) => lang switch
    {
        "uk" => "Мову змінено на Українську 🇺🇦",
        "en" => "Language changed to English 🇬🇧",
        _ => "Язык изменён на Русский 🇷🇺"
    };
}
