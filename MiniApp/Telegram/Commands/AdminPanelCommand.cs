using System;
using System.Threading.Tasks;
using ValutaBot.MiniApp;

namespace ValutaBot.App.MiniApp.Telegram.Commands
{
    public class AdminPanelCommand : ITelegramCommand
    {
        public bool CanHandle(long chatId, string command, string cleanText)
        {
            return command == "/admin" || cleanText == "👑 Админ-панель";
        }

        public async Task ExecuteAsync(long chatId, string command, string cleanText, bool isAdmin, string token, string webAppUrl)
        {
            if (!isAdmin)
            {
                await TelegramBotService.SendMessage(token, chatId, "❌ У вас нет прав для доступа к админ-панели.");
                return;
            }

            string baseUrl = string.IsNullOrWhiteSpace(webAppUrl)
                ? "https://valutabotapp-production-c06b.up.railway.app"
                : webAppUrl.TrimEnd('/');
            string adminUrl = $"{baseUrl}/admin";

            var inlineKeyboard = new
            {
                inline_keyboard = new[]
                {
                    new[]
                    {
                        new { text = "👑 Открыть Админ-панель", web_app = new { url = adminUrl } }
                    }
                }
            };
            string msg =
                "👑 <b>Админ-панель ValutaBot</b>\n\n" +
                "• Воронка конверсии и оборот людей (DAU/WAU)\n" +
                "• Живая лента кликов и действий пользователей\n" +
                "• Поиск по пользователям и Pocket ID\n\n" +
                $"🌐 Ссылка для ПК: <code>{adminUrl}</code>";

            await TelegramBotService.SendMessageWithKeyboard(token, chatId, msg, inlineKeyboard);
        }
    }
}
