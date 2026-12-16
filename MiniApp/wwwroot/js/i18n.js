// ═══════════════════════════════════════════════════════════════════════════════
// TradeBE Smart Terminal — Lightweight i18n Module (RU / UK / EN)
// Auto-detects Telegram system language, supports manual switch & server sync.
// ═══════════════════════════════════════════════════════════════════════════════

export const SUPPORTED_LANGS = ['ru', 'uk', 'en'];

export function normalizeLangCode(code) {
    if (!code) return null;
    const c = String(code).trim().toLowerCase();
    if (c === 'uk' || c === 'ua' || c.startsWith('uk-') || c.startsWith('uk_')) return 'uk';
    if (c === 'en' || c.startsWith('en-') || c.startsWith('en_')) return 'en';
    if (c === 'ru' || c.startsWith('ru-') || c.startsWith('ru_')) return 'ru';
    return null;
}

export function detectSystemLang() {
    try {
        const tgCode = (typeof window !== 'undefined' && window.Telegram?.WebApp?.initDataUnsafe?.user?.language_code)
            ? String(window.Telegram.WebApp.initDataUnsafe.user.language_code).trim().toLowerCase()
            : '';
        if (tgCode) {
            if (tgCode.startsWith('uk')) return 'uk';
            if (tgCode.startsWith('ru') || tgCode.startsWith('be') || tgCode.startsWith('kk')) return 'ru';
            return 'en';
        }
    } catch (_) {}
    return 'ru';
}

export const DICT = {
    ru: {
        welcome_badge: 'TRADEAI',
        welcome_html: 'AI-Анализ<br>рынка',
        menu_lang_label: 'Язык интерфейса',
        btn_add_home: '📲 Создать ярлык',
        weak_signal_skip: '⚠️ Слабый сигнал — лучше пропустить',
        btn_add_home_title: 'Добавить на главный экран',
        label_asset: 'Актив',
        label_tf: 'Таймфрейм',
        search_placeholder: 'Поиск актива...',
        assets_not_found: 'Активы не найдены',
        candle_countdown: 'До закрытия свечи',
        net_offline: 'Нет подключения к сети',
        net_offline_short: 'Нет интернет-соединения',
        btn_analyze: 'ПОЛУЧИТЬ АНАЛИЗ',
        sb_analyzing: 'АНАЛИЗИРУЮ РЫНОК',
        sb_loading: 'ЗАГРУЗКА ДАННЫХ',
        res_prob: 'Вероятность',
        res_dir: 'Направление',
        res_time: 'Время',
        weather_title: '🌍<br>РЫНОК',
        weather_session: 'Сессия',
        weather_phase: 'Фаза',
        weather_entropy: 'Энтропия',
        nn_badge: '🧠 Нейросеть',
        nn_forecast: 'Прогноз нейросети',
        news_badge: '📰 Новости',
        news_label: 'Фундаментальный анализ',
        dir_buy: 'ВВЕРХ',
        dir_put: 'ВНИЗ',
        dir_wait: 'ОЖИДАНИЕ',
        fact_prefix: 'факт:',
        unit_sec: 'сек',
        unit_min: 'мин',
        hot_title: 'Сильный сигнал',
        err_conn_title: '⚠️ Ошибка соединения',
        err_conn_body: 'Соединение с интернетом потеряно. Проверьте подключение (4G/Wi-Fi).',
        offline_badge: 'ОФФЛАЙН'
    },
    uk: {
        welcome_badge: 'TRADEAI',
        welcome_html: 'AI-Аналіз<br>ринку',
        menu_lang_label: 'Мова інтерфейсу',
        btn_add_home: '📲 Створити ярлик',
        weak_signal_skip: '⚠️ Слабкий сигнал — краще пропустити',
        btn_add_home_title: 'Додати на головний екран',
        label_asset: 'Актив',
        label_tf: 'Таймфрейм',
        search_placeholder: 'Пошук активу...',
        assets_not_found: 'Активи не знайдено',
        candle_countdown: 'До закриття свічки',
        net_offline: 'Немає підключення до мережі',
        net_offline_short: 'Немає інтернет-зʼєднання',
        btn_analyze: 'ОТРИМАТИ АНАЛІЗ',
        sb_analyzing: 'АНАЛІЗУЮ РИНОК',
        sb_loading: 'ЗАВАНТАЖЕННЯ ДАНИХ',
        res_prob: 'Ймовірність',
        res_dir: 'Напрямок',
        res_time: 'Час',
        weather_title: '🌍<br>РИНОК',
        weather_session: 'Сесія',
        weather_phase: 'Фаза',
        weather_entropy: 'Ентропія',
        nn_badge: '🧠 Нейромережа',
        nn_forecast: 'Прогноз нейромережі',
        news_badge: '📰 Новини',
        news_label: 'Фундаментальний аналіз',
        dir_buy: 'ВГОРУ',
        dir_put: 'ВНИЗ',
        dir_wait: 'ОЧІКУВАННЯ',
        fact_prefix: 'факт:',
        unit_sec: 'сек',
        unit_min: 'хв',
        hot_title: 'Сильний сигнал',
        err_conn_title: '⚠️ Помилка зʼєднання',
        err_conn_body: 'Зʼєднання з інтернетом втрачено. Перевірте підключення (4G/Wi-Fi).',
        offline_badge: 'ОФЛАЙН'
    },
    en: {
        welcome_badge: 'TRADEAI',
        welcome_html: 'AI Market<br>Analysis',
        menu_lang_label: 'Interface language',
        btn_add_home: '📲 Create shortcut',
        weak_signal_skip: '⚠️ Weak signal — better to skip',
        btn_add_home_title: 'Add to Home Screen',
        label_asset: 'Asset',
        label_tf: 'Timeframe',
        search_placeholder: 'Search asset...',
        assets_not_found: 'No assets found',
        candle_countdown: 'Candle closes in',
        net_offline: 'No internet connection',
        net_offline_short: 'No internet connection',
        btn_analyze: 'GET ANALYSIS',
        sb_analyzing: 'ANALYZING MARKET',
        sb_loading: 'LOADING DATA',
        res_prob: 'Probability',
        res_dir: 'Direction',
        res_time: 'Expiry',
        weather_title: '🌍<br>MARKET',
        weather_session: 'Session',
        weather_phase: 'Phase',
        weather_entropy: 'Entropy',
        nn_badge: '🧠 Neural Net',
        nn_forecast: 'Neural forecast',
        news_badge: '📰 News',
        news_label: 'Fundamental analysis',
        dir_buy: 'BUY',
        dir_put: 'PUT',
        dir_wait: 'WAIT',
        fact_prefix: 'actual:',
        unit_sec: 'sec',
        unit_min: 'min',
        hot_title: 'Strong signal',
        err_conn_title: '⚠️ Connection Error',
        err_conn_body: 'Internet connection lost. Please check your 4G/Wi-Fi.',
        offline_badge: 'OFFLINE'
    }
};

function getLangStorageKey() {
    try {
        const uid = (typeof window !== 'undefined' && window.Telegram?.WebApp?.initDataUnsafe?.user?.id) || '';
        return uid ? `vbot_lang_${uid}` : 'vbot_lang';
    } catch (_) {
        return 'vbot_lang';
    }
}

export let currentLang = 'ru';

export function initLanguage() {
    let saved = null;
    try {
        const raw = localStorage.getItem(getLangStorageKey());
        saved = normalizeLangCode(raw);
    } catch (_) {}
    currentLang = saved || detectSystemLang();
    if (typeof window !== 'undefined') window.__vbotLang = currentLang;
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = currentLang;
    }
    return currentLang;
}

export function setCurrentLang(lang, persist = true) {
    const norm = normalizeLangCode(lang) || 'ru';
    currentLang = norm;
    if (typeof window !== 'undefined') window.__vbotLang = norm;
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = norm;
    }
    if (persist) {
        try { localStorage.setItem(getLangStorageKey(), norm); } catch (_) {}
    }
    return norm;
}

export function getCurrentLang() {
    return currentLang || 'ru';
}

export function t(key, lang = currentLang) {
    const table = DICT[lang] || DICT.ru;
    return (key in table) ? table[key] : (DICT.ru[key] ?? key);
}

export function applyStaticTranslations(lang = currentLang) {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (key) el.textContent = t(key, lang);
    });
    document.querySelectorAll('[data-i18n-html]').forEach(el => {
        const key = el.getAttribute('data-i18n-html');
        if (key) el.innerHTML = t(key, lang);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
        const key = el.getAttribute('data-i18n-placeholder');
        if (key) el.setAttribute('placeholder', t(key, lang));
    });
    const addBtn = document.getElementById('btnAddHome');
    if (addBtn) addBtn.setAttribute('title', t('btn_add_home_title', lang));

    document.querySelectorAll('.lang-pill-btn').forEach(btn => {
        const bLang = btn.getAttribute('data-lang');
        btn.classList.toggle('active', bLang === lang);
    });
}

if (typeof window !== 'undefined') {
    window.__vbotT = t;
    window.__vbotGetLang = getCurrentLang;
}
