using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Dapper;

namespace ValutaBot.App.MiniApp.Data.Repositories
{
    public static class UserEventRepository
    {
        private static volatile bool _schemaReady = false;
        private static readonly SemaphoreSlim _schemaLock = new(1, 1);

        public static async Task EnsureSchemaAsync()
        {
            if (_schemaReady || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;
            await _schemaLock.WaitAsync();
            try
            {
                if (_schemaReady) return;
                await DbConnectionFactory.WithRetryAsync(async conn =>
                {
                    await conn.ExecuteAsync(@"
                        ALTER TABLE all_users ADD COLUMN IF NOT EXISTS username TEXT NULL;
                        ALTER TABLE all_users ADD COLUMN IF NOT EXISTS first_name TEXT NULL;
                        ALTER TABLE all_users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NULL;
                        ALTER TABLE all_users ADD COLUMN IF NOT EXISTS start_payload TEXT NULL;

                        CREATE TABLE IF NOT EXISTS user_events (
                            id BIGSERIAL PRIMARY KEY,
                            chat_id BIGINT NOT NULL,
                            event_type TEXT NOT NULL,
                            event_meta TEXT NULL,
                            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                        );
                        CREATE INDEX IF NOT EXISTS idx_user_events_created_at ON user_events (created_at DESC);
                        CREATE INDEX IF NOT EXISTS idx_user_events_chat_id ON user_events (chat_id, created_at DESC);
                        CREATE INDEX IF NOT EXISTS idx_user_events_type_created ON user_events (event_type, created_at DESC);
                    ", commandTimeout: 12);
                });
                _schemaReady = true;
            }
            catch (Exception ex)
            {
                Console.WriteLine($"[UserEventRepository] EnsureSchemaAsync warning: {ex.Message}");
            }
            finally
            {
                _schemaLock.Release();
            }
        }

        public static async Task TrackEventAsync(
            long chatId,
            string eventType,
            string? eventMeta = null,
            string? username = null,
            string? firstName = null,
            string? startPayload = null)
        {
            if (chatId <= 0 || string.IsNullOrWhiteSpace(eventType)) return;
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString())) return;

            try
            {
                await EnsureSchemaAsync();
                string cleanType = eventType.Trim().ToLowerInvariant();
                if (cleanType.Length > 48) cleanType = cleanType[..48];

                string? cleanMeta = string.IsNullOrWhiteSpace(eventMeta) ? null : eventMeta.Trim();
                if (cleanMeta != null && cleanMeta.Length > 180) cleanMeta = cleanMeta[..180];

                string? cleanUser = string.IsNullOrWhiteSpace(username) ? null : username.Trim().TrimStart('@');
                if (cleanUser != null && cleanUser.Length > 64) cleanUser = cleanUser[..64];

                string? cleanFirst = string.IsNullOrWhiteSpace(firstName) ? null : firstName.Trim();
                if (cleanFirst != null && cleanFirst.Length > 80) cleanFirst = cleanFirst[..80];

                string? cleanPayload = string.IsNullOrWhiteSpace(startPayload) ? null : startPayload.Trim();
                if (cleanPayload != null && cleanPayload.Length > 120) cleanPayload = cleanPayload[..120];

                string nowIso = DateTime.UtcNow.ToString("o");

                await DbConnectionFactory.WithRetryAsync(async conn =>
                {
                    await conn.ExecuteAsync(@"
                        INSERT INTO all_users (chat_id, created_at, username, first_name, last_seen_at, start_payload)
                        VALUES (@chatId, @nowIso, @username, @firstName, NOW(), @startPayload)
                        ON CONFLICT (chat_id) DO UPDATE SET
                            username = COALESCE(NULLIF(@username, ''), all_users.username),
                            first_name = COALESCE(NULLIF(@firstName, ''), all_users.first_name),
                            last_seen_at = NOW(),
                            start_payload = COALESCE(all_users.start_payload, NULLIF(@startPayload, ''));

                        INSERT INTO user_events (chat_id, event_type, event_meta, created_at)
                        VALUES (@chatId, @eventType, @eventMeta, NOW());
                    ", new
                    {
                        chatId,
                        nowIso,
                        username = cleanUser,
                        firstName = cleanFirst,
                        startPayload = cleanPayload,
                        eventType = cleanType,
                        eventMeta = cleanMeta
                    }, commandTimeout: 6);
                });
            }
            catch (Exception ex)
            {
                Console.WriteLine($"[UserEventRepository] TrackEventAsync error ({eventType}, {chatId}): {ex.Message}");
            }
        }

        public static async Task<(bool IsNew, long TotalUsers)> CheckIsNewUserAsync(long chatId)
        {
            if (chatId <= 0 || string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return (false, 0);
            try
            {
                return await DbConnectionFactory.WithRetryAsync(async conn =>
                {
                    bool exists = await conn.ExecuteScalarAsync<bool>(
                        "SELECT EXISTS (SELECT 1 FROM all_users WHERE chat_id = @chatId);",
                        new { chatId }, commandTimeout: 5);
                    if (exists) return (false, 0L);
                    long total = await conn.ExecuteScalarAsync<long>(
                        "SELECT COUNT(*) FROM all_users;", commandTimeout: 5);
                    return (true, total + 1);
                });
            }
            catch
            {
                return (false, 0);
            }
        }

        public sealed class FunnelStep
        {
            public string key { get; set; } = "";
            public string label { get; set; } = "";
            public long users { get; set; }
            public long events { get; set; }
        }

        public sealed class DailyTurnoverPoint
        {
            public string day { get; set; } = "";
            public long active_users { get; set; }
            public long new_users { get; set; }
            public long events { get; set; }
            public long signals { get; set; }
        }

        public sealed class TopActionRow
        {
            public string event_type { get; set; } = "";
            public string event_meta { get; set; } = "";
            public long events { get; set; }
            public long unique_users { get; set; }
        }

        public sealed class RecentEventRow
        {
            public long id { get; set; }
            public long chat_id { get; set; }
            public string? username { get; set; }
            public string? first_name { get; set; }
            public string event_type { get; set; } = "";
            public string? event_meta { get; set; }
            public DateTime created_at { get; set; }
        }

        public sealed class TrafficSourceRow
        {
            public string source { get; set; } = "";
            public long users { get; set; }
            public long trainer { get; set; }
            public long exam { get; set; }
            public long allowed { get; set; }
            public long signals { get; set; }
            public long regs { get; set; }
            public long ftd { get; set; }
            public double deposits_usd { get; set; }
        }

        public static List<FunnelStep> BuildFunnelSteps(IReadOnlyDictionary<string, (long users, long events)> typeStats)
        {
            (long u, long ev) GetStep(string key) =>
                typeStats != null && typeStats.TryGetValue(key, out var v) ? v : (0L, 0L);

            return new List<FunnelStep>
            {
                new() { key = "bot_start",           label = "Зашли в чат (/start)",  users = GetStep("bot_start").u,           events = GetStep("bot_start").ev },
                new() { key = "bot_click",           label = "Нажали кнопку в чате",  users = GetStep("bot_click").u,           events = GetStep("bot_click").ev },
                new() { key = "trainer_open",        label = "Открыли тренажёр",      users = GetStep("trainer_open").u,        events = GetStep("trainer_open").ev },
                new() { key = "trainer_exam_passed", label = "Сдали экзамен",         users = GetStep("trainer_exam_passed").u, events = GetStep("trainer_exam_passed").ev },
                new() { key = "po_register",         label = "Регистрация PO",        users = GetStep("po_register").u,         events = GetStep("po_register").ev },
                new() { key = "po_ftd",              label = "Первый депозит (FTD)",  users = GetStep("po_ftd").u,              events = GetStep("po_ftd").ev },
                new() { key = "miniapp_open",        label = "Открыли MiniApp",       users = GetStep("miniapp_open").u,        events = GetStep("miniapp_open").ev },
                new() { key = "signal_request",      label = "Запросили сигнал",      users = GetStep("signal_request").u,      events = GetStep("signal_request").ev },
                new() { key = "po_deposit",          label = "Повторный депозит",     users = GetStep("po_deposit").u,          events = GetStep("po_deposit").ev }
            };
        }

        public sealed class AdminUserRow
        {
            public long chat_id { get; set; }
            public string? username { get; set; }
            public string? first_name { get; set; }
            public string? lang { get; set; }
            public string? start_payload { get; set; }
            public string? created_at { get; set; }
            public DateTime? last_seen_at { get; set; }
            public bool is_allowed { get; set; }
            public string? pocket_id { get; set; }
            public bool has_deposited { get; set; }
            public double deposit_amount { get; set; }
            public long total_events { get; set; }
            public long total_signals { get; set; }
        }

        public static async Task<object> GetOverviewAsync(int days = 7)
        {
            days = Math.Clamp(days, 1, 90);
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return new { error = "DB not configured" };

            await EnsureSchemaAsync();

            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                DateTime sinceUtc = DateTime.UtcNow.AddDays(-days);
                DateTime todayUtc = DateTime.UtcNow.Date;
                DateTime weekAgoUtc = DateTime.UtcNow.AddDays(-7);

                long totalUsers = await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM all_users", commandTimeout: 8);
                long allowedUsers = await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM allowed_users", commandTimeout: 8);

                var regSummary = await conn.QueryFirstOrDefaultAsync<(long total_regs, long total_ftd, double total_dep)>(@"
                    SELECT
                        COUNT(*)::bigint AS total_regs,
                        COUNT(*) FILTER (WHERE has_deposited = TRUE)::bigint AS total_ftd,
                        COALESCE(SUM(deposit_amount), 0)::double precision AS total_dep
                    FROM registrations", commandTimeout: 8);

                long newUsersPeriod = await conn.ExecuteScalarAsync<long>(@"
                    SELECT COUNT(*) FROM all_users
                    WHERE CASE WHEN created_at ~ '^\d{4}-\d{2}-\d{2}' THEN created_at::timestamptz ELSE NULL END >= @sinceUtc",
                    new { sinceUtc }, commandTimeout: 8);

                long newUsersToday = await conn.ExecuteScalarAsync<long>(@"
                    SELECT COUNT(*) FROM all_users
                    WHERE CASE WHEN created_at ~ '^\d{4}-\d{2}-\d{2}' THEN created_at::timestamptz ELSE NULL END >= @todayUtc",
                    new { todayUtc }, commandTimeout: 8);

                long activeUsersPeriod = await conn.ExecuteScalarAsync<long>(
                    "SELECT COUNT(DISTINCT chat_id) FROM user_events WHERE created_at >= @sinceUtc",
                    new { sinceUtc }, commandTimeout: 8);

                long dauToday = await conn.ExecuteScalarAsync<long>(
                    "SELECT COUNT(DISTINCT chat_id) FROM user_events WHERE created_at >= @todayUtc",
                    new { todayUtc }, commandTimeout: 8);

                long wau7d = await conn.ExecuteScalarAsync<long>(
                    "SELECT COUNT(DISTINCT chat_id) FROM user_events WHERE created_at >= @weekAgoUtc",
                    new { weekAgoUtc }, commandTimeout: 8);

                long returningToday = await conn.ExecuteScalarAsync<long>(@"
                    SELECT COUNT(DISTINCT e.chat_id)
                    FROM user_events e
                    JOIN all_users u ON u.chat_id = e.chat_id
                    WHERE e.created_at >= @todayUtc
                      AND CASE WHEN u.created_at ~ '^\d{4}-\d{2}-\d{2}' THEN u.created_at::timestamptz ELSE NULL END < @todayUtc",
                    new { todayUtc }, commandTimeout: 8);

                var returningReasons = (await conn.QueryAsync<(string event_type, string event_meta, long users)>(@"
                    WITH first_ev AS (
                        SELECT DISTINCT ON (e.chat_id)
                               e.chat_id, e.event_type, COALESCE(NULLIF(e.event_meta, ''), '') AS event_meta
                        FROM user_events e
                        JOIN all_users u ON u.chat_id = e.chat_id
                        WHERE e.created_at >= @todayUtc
                          AND CASE WHEN u.created_at ~ '^\d{4}-\d{2}-\d{2}' THEN u.created_at::timestamptz ELSE NULL END < @todayUtc
                        ORDER BY e.chat_id, e.created_at ASC
                    )
                    SELECT event_type, event_meta, COUNT(*)::bigint AS users
                    FROM first_ev
                    GROUP BY event_type, event_meta
                    ORDER BY users DESC
                    LIMIT 6", new { todayUtc }, commandTimeout: 8))
                    .Select(r => new { event_type = r.event_type, event_meta = r.event_meta, users = r.users })
                    .ToList();

                long eventsPeriod = await conn.ExecuteScalarAsync<long>(
                    "SELECT COUNT(*) FROM user_events WHERE created_at >= @sinceUtc",
                    new { sinceUtc }, commandTimeout: 8);

                long signalsPeriod = await conn.ExecuteScalarAsync<long>(
                    "SELECT COUNT(*) FROM user_events WHERE event_type = 'signal_request' AND created_at >= @sinceUtc",
                    new { sinceUtc }, commandTimeout: 8);

                var typeStats = (await conn.QueryAsync<(string event_type, long users, long events)>(@"
                    SELECT event_type, COUNT(DISTINCT chat_id)::bigint AS users, COUNT(*)::bigint AS events
                    FROM user_events
                    WHERE created_at >= @sinceUtc
                    GROUP BY event_type", new { sinceUtc }, commandTimeout: 8))
                    .ToDictionary(x => x.event_type, x => (x.users, x.events), StringComparer.OrdinalIgnoreCase);

                var funnel = BuildFunnelSteps(typeStats);

                int chartDays = Math.Min(days, 30);
                List<DailyTurnoverPoint> daily;
                if (days == 1)
                {
                    daily = (await conn.QueryAsync<DailyTurnoverPoint>(@"
                        WITH hrs AS (
                            SELECT generate_series(
                                date_trunc('hour', NOW() AT TIME ZONE 'UTC') - interval '23 hours',
                                date_trunc('hour', NOW() AT TIME ZONE 'UTC'),
                                '1 hour'::interval
                            ) AS h
                        ),
                        ev AS (
                            SELECT date_trunc('hour', created_at AT TIME ZONE 'UTC') AS h,
                                   COUNT(DISTINCT chat_id)::bigint AS active_users,
                                   COUNT(*)::bigint AS events,
                                   COUNT(*) FILTER (WHERE event_type = 'signal_request')::bigint AS signals
                            FROM user_events
                            WHERE created_at >= date_trunc('hour', NOW() AT TIME ZONE 'UTC') - interval '23 hours'
                            GROUP BY 1
                        ),
                        nu AS (
                            SELECT date_trunc('hour', (created_at::timestamptz) AT TIME ZONE 'UTC') AS h,
                                   COUNT(*)::bigint AS new_users
                            FROM all_users
                            WHERE created_at ~ '^\d{4}-\d{2}-\d{2}'
                              AND created_at::timestamptz >= date_trunc('hour', NOW() AT TIME ZONE 'UTC') - interval '23 hours'
                            GROUP BY 1
                        )
                        SELECT
                            to_char(hrs.h, 'HH24:00') AS day,
                            COALESCE(ev.active_users, 0)::bigint AS active_users,
                            COALESCE(nu.new_users, 0)::bigint AS new_users,
                            COALESCE(ev.events, 0)::bigint AS events,
                            COALESCE(ev.signals, 0)::bigint AS signals
                        FROM hrs
                        LEFT JOIN ev ON ev.h = hrs.h
                        LEFT JOIN nu ON nu.h = hrs.h
                        ORDER BY hrs.h ASC", commandTimeout: 10)).ToList();
                }
                else
                {
                    daily = (await conn.QueryAsync<DailyTurnoverPoint>(@"
                        WITH days AS (
                            SELECT generate_series(
                                date_trunc('day', NOW() AT TIME ZONE 'UTC') - ((@chartDays - 1) || ' days')::interval,
                                date_trunc('day', NOW() AT TIME ZONE 'UTC'),
                                '1 day'::interval
                            ) AS d
                        ),
                        ev_combined AS (
                            SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS d,
                                   chat_id,
                                   1 AS is_ev,
                                   CASE WHEN event_type = 'signal_request' THEN 1 ELSE 0 END AS is_sig
                            FROM user_events
                            WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - (@chartDays || ' days')::interval
                            UNION ALL
                            SELECT date_trunc('day', created_at AT TIME ZONE 'UTC') AS d,
                                   chat_id,
                                   1 AS is_ev,
                                   1 AS is_sig
                            FROM user_signal_history
                            WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - (@chartDays || ' days')::interval
                              AND created_at < COALESCE((SELECT MIN(created_at) FROM user_events), NOW())
                        ),
                        ev AS (
                            SELECT d,
                                   COUNT(DISTINCT chat_id)::bigint AS active_users,
                                   COUNT(*)::bigint AS events,
                                   SUM(is_sig)::bigint AS signals
                            FROM ev_combined
                            GROUP BY 1
                        ),
                        nu AS (
                            SELECT date_trunc('day', (created_at::timestamptz) AT TIME ZONE 'UTC') AS d,
                                   COUNT(*)::bigint AS new_users
                            FROM all_users
                            WHERE created_at ~ '^\d{4}-\d{2}-\d{2}'
                              AND created_at::timestamptz >= date_trunc('day', NOW() AT TIME ZONE 'UTC') - (@chartDays || ' days')::interval
                            GROUP BY 1
                        )
                        SELECT
                            to_char(days.d, 'DD.MM') AS day,
                            COALESCE(ev.active_users, 0)::bigint AS active_users,
                            COALESCE(nu.new_users, 0)::bigint AS new_users,
                            COALESCE(ev.events, 0)::bigint AS events,
                            COALESCE(ev.signals, 0)::bigint AS signals
                        FROM days
                        LEFT JOIN ev ON ev.d = days.d
                        LEFT JOIN nu ON nu.d = days.d
                        ORDER BY days.d ASC", new { chartDays }, commandTimeout: 10)).ToList();
                }

                var topActions = (await conn.QueryAsync<TopActionRow>(@"
                    SELECT event_type,
                           COALESCE(NULLIF(event_meta, ''), '—') AS event_meta,
                           COUNT(*)::bigint AS events,
                           COUNT(DISTINCT chat_id)::bigint AS unique_users
                    FROM user_events
                    WHERE created_at >= @sinceUtc
                    GROUP BY event_type, COALESCE(NULLIF(event_meta, ''), '—')
                    ORDER BY events DESC
                    LIMIT 14", new { sinceUtc }, commandTimeout: 8)).ToList();

                var sources = (await conn.QueryAsync<TrafficSourceRow>(@"
                    WITH reg_u AS (
                        SELECT chat_id,
                               BOOL_OR(has_registered) AS has_reg,
                               BOOL_OR(has_deposited) AS has_ftd,
                               COALESCE(SUM(deposit_amount), 0)::double precision AS dep_usd
                        FROM registrations
                        WHERE chat_id > 0
                        GROUP BY chat_id
                    ),
                    ev_u AS (
                        SELECT chat_id,
                               COUNT(*) FILTER (WHERE event_type = 'signal_request')::bigint AS sigs,
                               BOOL_OR(event_type = 'trainer_open') AS has_trainer,
                               BOOL_OR(event_type = 'trainer_exam_passed') AS has_exam
                        FROM user_events
                        GROUP BY chat_id
                    )
                    SELECT
                        COALESCE(NULLIF(LOWER(TRIM(u.start_payload)), ''), 'direct') AS source,
                        COUNT(*)::bigint AS users,
                        COUNT(*) FILTER (WHERE COALESCE(ev.has_trainer, FALSE))::bigint AS trainer,
                        COUNT(*) FILTER (WHERE COALESCE(ev.has_exam, FALSE))::bigint AS exam,
                        COUNT(a.chat_id)::bigint AS allowed,
                        COALESCE(SUM(ev.sigs), 0)::bigint AS signals,
                        COUNT(*) FILTER (WHERE COALESCE(r.has_reg, FALSE))::bigint AS regs,
                        COUNT(*) FILTER (WHERE COALESCE(r.has_ftd, FALSE))::bigint AS ftd,
                        ROUND(COALESCE(SUM(r.dep_usd), 0)::numeric, 2)::double precision AS deposits_usd
                    FROM all_users u
                    LEFT JOIN allowed_users a ON a.chat_id = u.chat_id
                    LEFT JOIN reg_u r ON r.chat_id = u.chat_id
                    LEFT JOIN ev_u ev ON ev.chat_id = u.chat_id
                    GROUP BY 1
                    ORDER BY ftd DESC, regs DESC, exam DESC, trainer DESC, users DESC
                    LIMIT 25", commandTimeout: 10)).ToList();

                return (object)new
                {
                    days,
                    generatedAtUtc = DateTime.UtcNow,
                    kpi = new
                    {
                        totalUsers,
                        allowedUsers,
                        newUsersPeriod,
                        newUsersToday,
                        activeUsersPeriod,
                        dauToday,
                        wau7d,
                        returningToday,
                        eventsPeriod,
                        signalsPeriod,
                        totalRegs = regSummary.total_regs,
                        totalFtd = regSummary.total_ftd,
                        totalDepositsUsd = Math.Round(regSummary.total_dep, 2)
                    },
                    funnel,
                    daily,
                    topActions,
                    returningReasons,
                    sources
                };
            });
        }

        public static async Task<List<RecentEventRow>> GetRecentEventsAsync(int limit = 60, long? filterChatId = null)
        {
            limit = Math.Clamp(limit, 1, 200);
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return new List<RecentEventRow>();

            await EnsureSchemaAsync();

            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                string sql = @"
                    SELECT e.id, e.chat_id, u.username, u.first_name, e.event_type, e.event_meta, e.created_at
                    FROM user_events e
                    LEFT JOIN all_users u ON u.chat_id = e.chat_id
                    WHERE (@filterChatId IS NULL OR e.chat_id = @filterChatId)
                    ORDER BY e.created_at DESC
                    LIMIT @limit";
                var rows = await conn.QueryAsync<RecentEventRow>(sql, new { limit, filterChatId }, commandTimeout: 8);
                return rows.ToList();
            });
        }

        public static async Task<List<AdminUserRow>> GetUsersListAsync(string? search = null, int limit = 80)
        {
            limit = Math.Clamp(limit, 1, 200);
            if (string.IsNullOrEmpty(DbConnectionFactory.GetConnectionString()))
                return new List<AdminUserRow>();

            await EnsureSchemaAsync();

            return await DbConnectionFactory.WithRetryAsync(async conn =>
            {
                string? q = string.IsNullOrWhiteSpace(search) ? null : $"%{search.Trim().TrimStart('@')}%";
                string sql = @"
                    WITH ev_agg AS (
                        SELECT chat_id,
                               COUNT(*)::bigint AS total_events,
                               COUNT(*) FILTER (WHERE event_type = 'signal_request')::bigint AS total_signals
                        FROM user_events
                        GROUP BY chat_id
                    ),
                    reg_best AS (
                        SELECT DISTINCT ON (chat_id)
                               chat_id, pocket_id, has_deposited, deposit_amount
                        FROM registrations
                        WHERE chat_id > 0
                        ORDER BY chat_id, has_deposited DESC, deposit_amount DESC
                    )
                    SELECT
                        u.chat_id,
                        u.username,
                        u.first_name,
                        u.lang,
                        u.start_payload,
                        u.created_at,
                        u.last_seen_at,
                        (a.chat_id IS NOT NULL) AS is_allowed,
                        r.pocket_id,
                        COALESCE(r.has_deposited, FALSE) AS has_deposited,
                        COALESCE(r.deposit_amount, 0)::double precision AS deposit_amount,
                        COALESCE(e.total_events, 0)::bigint AS total_events,
                        COALESCE(e.total_signals, 0)::bigint AS total_signals
                    FROM all_users u
                    LEFT JOIN allowed_users a ON a.chat_id = u.chat_id
                    LEFT JOIN reg_best r ON r.chat_id = u.chat_id
                    LEFT JOIN ev_agg e ON e.chat_id = u.chat_id
                    WHERE (
                        @q IS NULL
                        OR u.chat_id::text ILIKE @q
                        OR COALESCE(u.username, '') ILIKE @q
                        OR COALESCE(u.first_name, '') ILIKE @q
                        OR COALESCE(r.pocket_id, '') ILIKE @q
                    )
                    ORDER BY COALESCE(u.last_seen_at, CASE WHEN u.created_at ~ '^\d{4}-\d{2}-\d{2}' THEN u.created_at::timestamptz ELSE '2020-01-01'::timestamptz END) DESC
                    LIMIT @limit";
                var rows = await conn.QueryAsync<AdminUserRow>(sql, new { q, limit }, commandTimeout: 10);
                return rows.ToList();
            });
        }
    }
}
