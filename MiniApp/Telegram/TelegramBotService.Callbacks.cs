using ValutaBot.App.MiniApp.Data.Repositories;
using System;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;

namespace ValutaBot.MiniApp;

public partial class TelegramBotService
{
    private static async Task HandleCallback(string token, string queryId, long chatId, string data, int messageId, string username, string webAppUrl)
    {

        if (data.StartsWith("set_lang_", StringComparison.Ordinal))
        {
            string requested = data["set_lang_".Length..];
            string saved = await UserRepository.SetUserLanguageAsync(chatId, requested);
            await AnswerCallbackQuery(token, queryId, BotI18n.LanguageChangedPlain(saved));

            bool isAdmin = await UserRepository.IsAdminAsync(chatId);
            bool isAllowed = await IsUserAllowed(chatId);
            if (isAdmin)
            {
                await SendMessage(token, chatId, BotI18n.LanguageChanged(saved));
                await SendAdminWelcome(token, chatId, webAppUrl);
            }
            else if (isAllowed)
            {
                await SendMessage(token, chatId, BotI18n.LanguageChanged(saved));
                await SendUserWelcome(token, chatId, webAppUrl);
            }
            else
            {
                await EditOrSendGatedWelcome(token, chatId, messageId, webAppUrl);
            }
            return;
        }

        string lang = await UserRepository.GetUserLanguageAsync(chatId);

        if (data == "cancel_id")
        {
            UserStates.TryRemove(chatId, out _);
            await AnswerCallbackQuery(token, queryId, BotI18n.CancelToast(lang));
            await EditOrSendGatedWelcome(token, chatId, messageId, webAppUrl);
            return;
        }

        if (data == "check_reg")
        {
            bool isAllowed = await IsUserAllowed(chatId);

            if (isAllowed)
            {
                await AnswerCallbackQuery(token, queryId, BotI18n.AlreadyAllowedToast(lang));
                await SendUserWelcome(token, chatId, webAppUrl);
                return;
            }

            SetUserState(chatId, UserState.AwaitingId);
            await AnswerCallbackQuery(token, queryId, BotI18n.EnterIdToast(lang));
            var cancelKeyboard = new
            {
                inline_keyboard = new object[]
                {
                    new object[]
                    {
                        new { text = BotI18n.BtnCancel(lang), callback_data = "cancel_id" }
                    }
                }
            };
            await SendMessageWithKeyboard(token, chatId, BotI18n.AskPocketId(lang), cancelKeyboard);
        }
        else if (data.StartsWith("check_dep_"))
        {
            string pocketId = data.Replace("check_dep_", "");
            
            // Answer callback query quickly
            await AnswerCallbackQuery(token, queryId, BotI18n.CheckingDepositToast(lang));
            
            bool hasDeposited = false;
            var reg = await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.GetPocketRegistrationAsync(pocketId);
            if (reg != null)
            {
                // SECURITY: Prevent Pocket ID hijacking via crafted callback data
                if (reg.ChatId > 0 && reg.ChatId != chatId)
                {
                    BotLogger.Warn($"[Security 🛡️] Chat {chatId} attempted to claim Pocket ID {pocketId} belonging to chat {reg.ChatId}");
                    await SendMessage(token, chatId, BotI18n.PocketIdTaken(lang));
                    return;
                }

                hasDeposited = HasMetDepositThreshold(reg);
                reg.ChatId = chatId;
                await ValutaBot.App.MiniApp.Data.Repositories.RegistrationRepository.SaveRegistrationAsync(reg);
            }
            
            if (hasDeposited)
            {
                await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.AddAllowedUserAsync(chatId);
                await SendMessage(token, chatId, BotI18n.DepositConfirmedPermanent(lang));
                await SendUserWelcome(token, chatId, webAppUrl);
            }
            else
            {
                var retryKeyboard = new
                {
                    inline_keyboard = new object[]
                    {
                        new object[]
                        {
                            new { text = BotI18n.BtnCheckDepAgain(lang), callback_data = $"check_dep_{pocketId}" }
                        }
                    }
                };
                string minDisp = System.Net.WebUtility.HtmlEncode(GetMinDepositDisplay());
                await SendMessageWithKeyboard(token, chatId, BotI18n.DepositNotFound(lang, minDisp), retryKeyboard);
            }
        }
        else if (data.StartsWith("approve_"))
        {
            bool isSenderAdmin;
            isSenderAdmin = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.IsAdminAsync(chatId);

            if (!isSenderAdmin)
            {
                await AnswerCallbackQuery(token, queryId, "❌ У вас нет прав для одобрения заявок.");
                return;
            }

            if (!long.TryParse(data.Replace("approve_", ""), out long userChatId))
            {
                await AnswerCallbackQuery(token, queryId, "❌ Неверный формат ID.");
                return;
            }
            await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.AddAllowedUserAsync(userChatId);

            UserSubmittedIds.TryRemove(userChatId, out var pocketId);
            await AnswerCallbackQuery(token, queryId, "Заявка одобрена!");

            // Notify user
            string targetLang = await UserRepository.GetUserLanguageAsync(userChatId);
            await SendMessage(token, userChatId, BotI18n.AccessApproved(targetLang));
            await SendUserWelcome(token, userChatId, webAppUrl);

            // Edit admin message
            string userDisplay = string.IsNullOrEmpty(username) ? $"ID {userChatId}" : $"@{username}";
            string updatedText = $"✅ <b>Заявка ОДОБРЕНА</b>\n\n" +
                                 $"👤 Пользователь: {userDisplay} (Chat ID: <code>{userChatId}</code>)\n" +
                                 $"🆔 Pocket Option ID: <code>{pocketId ?? "Не указан"}</code>";
            
            await EditMessageText(token, chatId, messageId, updatedText);
        }
        else if (data.StartsWith("decline_"))
        {
            bool isSenderAdmin;
            isSenderAdmin = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.IsAdminAsync(chatId);

            if (!isSenderAdmin)
            {
                await AnswerCallbackQuery(token, queryId, "❌ У вас нет прав для отклонения заявок.");
                return;
            }

            if (!long.TryParse(data.Replace("decline_", ""), out long userChatId))
            {
                await AnswerCallbackQuery(token, queryId, "❌ Неверный формат ID.");
                return;
            }

            UserStates.TryRemove(userChatId, out _);
            UserSubmittedIds.TryRemove(userChatId, out var pocketId);
            await AnswerCallbackQuery(token, queryId, "Заявка отклонена!");

            // Notify user
            string targetLang = await UserRepository.GetUserLanguageAsync(userChatId);
            await SendMessage(token, userChatId, BotI18n.AccessDeclined(targetLang));
            await SendGatedWelcome(token, userChatId);

            // Edit admin message
            string userDisplay = string.IsNullOrEmpty(username) ? $"ID {userChatId}" : $"@{username}";
            string updatedText = $"❌ <b>Заявка ОТКЛОНЕНА</b>\n\n" +
                                 $"👤 Пользователь: {userDisplay} (Chat ID: <code>{userChatId}</code>)\n" +
                                 $"🆔 Pocket Option ID: <code>{pocketId ?? "Не указан"}</code>";

            await EditMessageText(token, chatId, messageId, updatedText);
        }

    }
}
