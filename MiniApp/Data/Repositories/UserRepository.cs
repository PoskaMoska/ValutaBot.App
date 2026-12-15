using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Dapper;

namespace ValutaBot.App.MiniApp.Data.Repositories
{
    public static class UserRepository
    {
        private static readonly HashSet<long> SuperAdmins = GetSuperAdmins();

        private static HashSet<long> GetSuperAdmins()
        {
            var admins = new HashSet<long>();
            var envVar = Environment.GetEnvironmentVariable("ADMIN_CHAT_IDS");
            if (!string.IsNullOrWhiteSpace(envVar))
            {
                var parts = envVar.Split(new[] { ',', ' ' }, StringSplitOptions.RemoveEmptyEntries);
                foreach (var p in parts)
                {
                    if (long.TryParse(p, out long id))
                    {
                        admins.Add(id);
                    }
                }
            }
            return admins;
        }
        public static async Task<bool> IsUserAllowedAsync(long chatId)
        {
            if (SuperAdmins.Contains(chatId)) return true;
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return false;
            
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteScalarAsync<bool>(
                    "SELECT EXISTS(SELECT 1 FROM allowed_users WHERE chat_id = @chatId)", new { chatId }, commandTimeout: 8));
        }

        public static async Task<bool> IsAdminAsync(long chatId)
        {
            if (SuperAdmins.Contains(chatId)) return true;
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return false;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM admins WHERE chat_id = @chatId)", new { chatId }, commandTimeout: 8));
        }

        public static async Task<List<long>> GetAdminChatIdsAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return new List<long>();
            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                var result = await conn.QueryAsync<long>("SELECT chat_id FROM admins", commandTimeout: 8);
                return result.ToList();
            });
        }

        public static async Task<int> GetTotalUsersCountAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return 0;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                (int)await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM all_users", commandTimeout: 8));
        }

        public static async Task<int> GetAllowedUsersCountAsync()
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return 0;
            return await DbConnectionFactory.WithRetryAsync(async conn =>
                (int)await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM allowed_users", commandTimeout: 8));
        }

        public static async Task AddAllowedUserAsync(long chatId)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteAsync("INSERT INTO allowed_users (chat_id, created_at) VALUES (@chatId, @now) ON CONFLICT (chat_id) DO NOTHING", new { chatId, now = DateTime.UtcNow.ToString("o") }, commandTimeout: 8));
        }

        public static async Task AddAdminAsync(long chatId)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                await conn.ExecuteAsync("INSERT INTO admins (chat_id) VALUES (@chatId) ON CONFLICT (chat_id) DO NOTHING", new { chatId }, commandTimeout: 8);
                await conn.ExecuteAsync("INSERT INTO allowed_users (chat_id, created_at) VALUES (@chatId, @now) ON CONFLICT (chat_id) DO NOTHING", new { chatId, now = DateTime.UtcNow.ToString("o") }, commandTimeout: 8);
            });
        }

        public static async Task RemoveAdminAsync(long chatId)
        {
            if (SuperAdmins.Contains(chatId)) return; // Prevent removal of SuperAdmins
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteAsync("DELETE FROM admins WHERE chat_id = @chatId", new { chatId }, commandTimeout: 8));
        }

        public static async Task RemoveAllowedUserAsync(long chatId)
        {
            if (SuperAdmins.Contains(chatId)) return; // Prevent removal of SuperAdmins
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteAsync("DELETE FROM allowed_users WHERE chat_id = @chatId", new { chatId }, commandTimeout: 8));
        }

        public static async Task AddAllUserAsync(long chatId)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await DbConnectionFactory.WithRetryAsync(async conn =>
                await conn.ExecuteAsync("INSERT INTO all_users (chat_id, created_at) VALUES (@chatId, @now) ON CONFLICT (chat_id) DO NOTHING", new { chatId, now = DateTime.UtcNow.ToString("o") }, commandTimeout: 8));
        }

        private static readonly System.Collections.Concurrent.ConcurrentDictionary<long, string> _langCache = new();
        private static volatile bool _langSchemaReady = false;

        private static async Task EnsureLangSchemaAsync()
        {
            if (_langSchemaReady || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            try
            {
                await DbConnectionFactory.WithRetryAsync(async conn =>
                    await conn.ExecuteAsync("ALTER TABLE all_users ADD COLUMN IF NOT EXISTS lang TEXT NULL;", commandTimeout: 8));
                _langSchemaReady = true;
            }
            catch { }
        }

        public static async Task<string> GetUserLanguageAsync(long chatId)
        {
            if (chatId <= 0) return "ru";
            if (_langCache.TryGetValue(chatId, out var cached)) return cached;
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return "ru";

            try
            {
                await EnsureLangSchemaAsync();
                string? dbLang = await DbConnectionFactory.WithRetryAsync(async conn =>
                    await conn.ExecuteScalarAsync<string?>("SELECT lang FROM all_users WHERE chat_id = @chatId", new { chatId }, commandTimeout: 6));
                if (!string.IsNullOrWhiteSpace(dbLang))
                {
                    string norm = ValutaBot.MiniApp.BotI18n.NormalizeExplicit(dbLang);
                    _langCache[chatId] = norm;
                    return norm;
                }
            }
            catch { }
            return "ru";
        }

        public static async Task<string> EnsureDetectedLanguageAsync(long chatId, string? tgLangCode)
        {
            if (chatId <= 0) return ValutaBot.MiniApp.BotI18n.NormalizeFromTelegramCode(tgLangCode);
            if (_langCache.TryGetValue(chatId, out var cached)) return cached;

            string detected = ValutaBot.MiniApp.BotI18n.NormalizeFromTelegramCode(tgLangCode);
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
            {
                _langCache[chatId] = detected;
                return detected;
            }

            try
            {
                await EnsureLangSchemaAsync();
                string? existing = await DbConnectionFactory.WithRetryAsync(async conn =>
                    await conn.ExecuteScalarAsync<string?>("SELECT lang FROM all_users WHERE chat_id = @chatId", new { chatId }, commandTimeout: 6));
                if (!string.IsNullOrWhiteSpace(existing))
                {
                    string norm = ValutaBot.MiniApp.BotI18n.NormalizeExplicit(existing);
                    _langCache[chatId] = norm;
                    return norm;
                }

                await DbConnectionFactory.WithRetryAsync(async conn =>
                    await conn.ExecuteAsync(@"
                        INSERT INTO all_users (chat_id, created_at, lang)
                        VALUES (@chatId, @now, @lang)
                        ON CONFLICT (chat_id) DO UPDATE SET lang = COALESCE(all_users.lang, EXCLUDED.lang);",
                        new { chatId, now = DateTime.UtcNow.ToString("o"), lang = detected }, commandTimeout: 6));
                _langCache[chatId] = detected;
                return detected;
            }
            catch
            {
                return detected;
            }
        }

        public static async Task<string> SetUserLanguageAsync(long chatId, string lang)
        {
            string norm = ValutaBot.MiniApp.BotI18n.NormalizeExplicit(lang);
            if (chatId <= 0) return norm;
            _langCache[chatId] = norm;
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return norm;

            try
            {
                await EnsureLangSchemaAsync();
                await DbConnectionFactory.WithRetryAsync(async conn =>
                    await conn.ExecuteAsync(@"
                        INSERT INTO all_users (chat_id, created_at, lang)
                        VALUES (@chatId, @now, @lang)
                        ON CONFLICT (chat_id) DO UPDATE SET lang = EXCLUDED.lang;",
                        new { chatId, now = DateTime.UtcNow.ToString("o"), lang = norm }, commandTimeout: 6));
            }
            catch { }
            return norm;
        }

        private static readonly System.Collections.Concurrent.ConcurrentDictionary<long, (UserSettings settings, DateTime cachedAt)> _settingsCache = new();
        private static readonly TimeSpan CacheTtl = TimeSpan.FromSeconds(30);

        /// <summary>
        /// Evicts stale entries from the settings cache to prevent unbounded heap memory leaks.
        /// </summary>
        public static void PruneExpiredSettings()
        {
            var cutoff = DateTime.UtcNow - CacheTtl;
            foreach (var kvp in _settingsCache)
            {
                if (kvp.Value.cachedAt < cutoff)
                {
                    _settingsCache.TryRemove(kvp.Key, out _);
                }
            }
        }

        public static async Task<UserSettings> GetSettingsAsync(long chatId)
        {
            if (_settingsCache.TryGetValue(chatId, out var cached) && (DateTime.UtcNow - cached.cachedAt) < CacheTtl)
            {
                return cached.settings;
            }

            if (_settingsCache.Count > 500)
            {
                PruneExpiredSettings();
            }
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return new UserSettings();
            try
            {
                await using var conn = await DbConnectionFactory.OpenConnectionAsync();
                var settings = await conn.QueryFirstOrDefaultAsync<UserSettings>(
                    "SELECT enable_ml as EnableMl, enable_smc as EnableSmc, enable_of as EnableOf FROM user_settings WHERE chat_id = @chatId", 
                    new { chatId }, commandTimeout: 8);
                
                if (settings == null)
                {
                    settings = new UserSettings();
                    if (chatId >= 0)
                    {
                        await conn.ExecuteAsync(
                            "INSERT INTO user_settings (chat_id, enable_ml, enable_smc, enable_of) VALUES (@chatId, @EnableMl, @EnableSmc, @EnableOf) ON CONFLICT (chat_id) DO NOTHING",
                            new { chatId, settings.EnableMl, settings.EnableSmc, settings.EnableOf }, commandTimeout: 8);
                    }
                }
                _settingsCache[chatId] = (settings, DateTime.UtcNow);
                return settings;
            }
            catch (Exception)
            {
                if (_settingsCache.TryGetValue(chatId, out var fallback))
                {
                    return fallback.settings;
                }
                return new UserSettings();
            }
        }

        public static async Task ToggleSettingAsync(long chatId, string settingType)
        {
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            
            // Сначала получаем настройки (одно соединение)
            var settings = await GetSettingsAsync(chatId);
            string column = settingType switch
            {
                "ml" => "enable_ml",
                "smc" => "enable_smc",
                "of" => "enable_of",
                _ => throw new ArgumentException("Unknown setting type")
            };
            // Затем обновляем (второе соединение открывается СТРОГО ПОСЛЕ освобождения первого)
            await using var conn = await DbConnectionFactory.OpenConnectionAsync();
            await conn.ExecuteAsync(
                $"UPDATE user_settings SET {column} = NOT COALESCE({column}, true) WHERE chat_id = @chatId", 
                new { chatId }, commandTimeout: 8);
                
            _settingsCache.TryRemove(chatId, out _);
        }
    }

    public class UserSettings
    {
        public bool EnableMl { get; set; } = true;
        public bool EnableSmc { get; set; } = true;
        public bool EnableOf { get; set; } = true;
    }
}
