using System.Threading.Tasks;
using ValutaBot.MiniApp;

namespace ValutaBot.App.MiniApp.Telegram.Commands
{
    public class HelpCommand : ITelegramCommand
    {
        public bool CanHandle(long chatId, string command, string cleanText)
        {
            return command == "/help" || BotI18n.IsHelpButtonText(cleanText);
        }

        public async Task ExecuteAsync(long chatId, string command, string cleanText, bool isAdmin, string token, string webAppUrl)
        {
            string lang = await ValutaBot.App.MiniApp.Data.Repositories.UserRepository.GetUserLanguageAsync(chatId);
            string helpText = BotI18n.HelpText(lang);
            if (isAdmin)
            {
                await TelegramBotService.SendMessageWithKeyboard(token, chatId, helpText, TelegramBotService.BuildAdminReplyKeyboard(token, chatId, webAppUrl));
            }
            else if (await TelegramBotService.IsUserAllowed(chatId))
            {
                await TelegramBotService.SendMessageWithKeyboard(token, chatId, helpText, TelegramBotService.BuildUserReplyKeyboard(token, chatId, webAppUrl, lang));
            }
            else
            {
                await TelegramBotService.SendMessage(token, chatId, helpText);
            }
        }
    }
}
