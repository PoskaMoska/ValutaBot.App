using System;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using ValutaBot.App.MiniApp.Data.Repositories;
using ValutaBot.MiniApp;

namespace ValutaBot.App.MiniApp.Telegram.Commands
{
    public class SubmitIdStateCommand : ITelegramCommand
    {
        public bool CanHandle(long chatId, string command, string cleanText)
        {
            return TelegramBotService.UserStates.TryGetValue(chatId, out var state) && state == TelegramBotService.UserState.AwaitingId;
        }

        public async Task ExecuteAsync(long chatId, string command, string cleanText, bool isAdmin, string token, string webAppUrl)
        {
            // RACE CONDITION FIX: Atomically claim the state and purge from memory
            bool claimed = TelegramBotService.UserStates.TryRemove(chatId, out var state) && state == TelegramBotService.UserState.AwaitingId;
            if (!claimed) return;
            var match = Regex.Match(cleanText, @"\d{7,10}");
            if (match.Success)
            {
                string pocketId = match.Value;
                string safePocketId = System.Net.WebUtility.HtmlEncode(pocketId);
                try
                {
                    TelegramBotService.UserSubmittedIds[chatId] = pocketId;
                    var reg = await RegistrationRepository.GetPocketRegistrationAsync(pocketId);

                    // SECURITY: Prevent Pocket ID hijacking via manual text submission
                    if (reg != null && reg.ChatId > 0 && reg.ChatId != chatId)
                    {
                        BotLogger.Warn($"[Security 🛡️] Chat {chatId} attempted to claim Pocket ID {pocketId} belonging to chat {reg.ChatId}");
                        await TelegramBotService.SendMessage(token, chatId, "❌ <b>Этот Pocket ID уже привязан к другому Telegram-аккаунту.</b>");
                        return;
                    }

                    bool foundReg = reg != null && (reg.HasRegistered || reg.HasDeposited);
                    bool hasDeposited = TelegramBotService.HasMetDepositThreshold(reg);

                    if (reg != null)
                    {
                        reg.ChatId = chatId;
                        await RegistrationRepository.SaveRegistrationAsync(reg);
                    }

                    if (foundReg && reg != null)
                    {
                        if (hasDeposited)
                        {
                            await UserRepository.AddAllowedUserAsync(chatId);
                            await TelegramBotService.SendMessage(token, chatId, "🎉 <b>Поздравляем! Ваш депозит подтвержден, открыт бессрочный доступ к TradeAI!</b>");
                            await TelegramBotService.SendUserWelcome(token, chatId, webAppUrl);
                        }
                        else
                        {
                            string lang = await UserRepository.GetUserLanguageAsync(chatId);
                            var depositKeyboard = new
                            {
                                inline_keyboard = new object[]
                                {
                                    new object[]
                                    {
                                        new { text = BotI18n.BtnCheckDepAgain(lang), callback_data = $"check_dep_{pocketId}" }
                                    }
                                }
                            };
                            string minDisp = System.Net.WebUtility.HtmlEncode(TelegramBotService.GetMinDepositDisplay());
                            await TelegramBotService.SendMessageWithKeyboard(
                                token,
                                chatId,
                                BotI18n.RegistrationNeedsDeposit(lang, safePocketId, minDisp),
                                depositKeyboard);
                        }
                    }
                    else
                    {
                        await TelegramBotService.SendMessage(token, chatId, "❌ <b>Ваш ID не найден в автоматической базе регистраций.</b>\n\n" +
                                                       "Пожалуйста, убедитесь, что вы зарегистрировались по нашей ссылке.\n\n" +
                                                       "Если вы только что прошли регистрацию, брокеру может потребоваться 1-2 минуты для синхронизации данных. Пожалуйста, подождите немного и введите ваш ID еще раз.");
                    }
                }
                finally
                {
                    // Guarantee removal from UserSubmittedIds even if DB/network throws
                    TelegramBotService.UserSubmittedIds.TryRemove(chatId, out _);
                }
            }
            else
            {
                await TelegramBotService.SendMessage(token, chatId, "❌ <b>Неверный формат ID.</b>\n\nПожалуйста, введите корректный ID аккаунта Pocket Option (это число из 7-10 цифр).");
            }
        }
    }
}
