import { initPriceWebSocket, closePriceWebSocket, handleWakeupReconnect, resetWebSocketBackoff, syncTime, syncSession, executeAnalysis, cancelAnalysis, resetSignalKey, fetchHotPairs, syncUserLangToServer } from './api.js?v=20261224_fast_green';
import { tg, getCustomInitData, currentAsset, currentTf, setCurrentAsset, setCurrentTf, timeOffset, setNetworkOnlineState, clearExpiredAuthParams, getTfSeconds, getTrafficLightThresholds, getSessionMeta, setSessionMeta, stripOtcSuffix, formatAssetForMarket, getMarketAssetsList, getFxAssetsList, getOtcAssetsList, isFxMarketOpenUtc, isOtcAssetLabel } from './state.js?v=20261224_fast_green';
export { tg, getCustomInitData, currentAsset, currentTf };
import { switchResultTab, updateTrafficLight, showNetworkBanner, hideNetworkBanner, renderError, updateCanvasDimensions, hapticImpact, hapticSelection } from './ui.js?v=20261224_fast_green';
import { initLanguage, setCurrentLang, getCurrentLang, applyStaticTranslations, t } from './i18n.js?v=20261218_tactile9';

const FLAG_SVGS = {
    EU: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#003399"/><circle cx="9" cy="6" r="3.4" fill="none" stroke="#FFCC00" stroke-width="1.1" stroke-dasharray="0.9 1.05"/></svg>`,
    US: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#fff"/><path d="M0 0h18v1.7H0zm0 3.4h18v1.7H0zm0 3.4h18v1.7H0zm0 3.5h18V12H0z" fill="#B22234"/><rect width="8.5" height="6.8" fill="#3C3B6E"/></svg>`,
    GB: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#012169"/><path d="M0 0l18 12M18 0L0 12" stroke="#fff" stroke-width="2.4"/><path d="M0 0l18 12M18 0L0 12" stroke="#C8102E" stroke-width="1.1"/><path d="M9 0v12M0 6h18" stroke="#fff" stroke-width="3.6"/><path d="M9 0v12M0 6h18" stroke="#C8102E" stroke-width="2"/></svg>`,
    JP: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#fff"/><circle cx="9" cy="6" r="3.4" fill="#BC002D"/></svg>`,
    AU: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#00008B"/><rect width="8.5" height="6" fill="#012169"/><path d="M4.25 0v6M0 3h8.5" stroke="#fff" stroke-width="1.6"/><path d="M4.25 0v6M0 3h8.5" stroke="#C8102E" stroke-width="0.9"/><circle cx="13.5" cy="3.5" r="0.9" fill="#fff"/><circle cx="12.5" cy="8.2" r="1.0" fill="#fff"/><circle cx="15.2" cy="6.8" r="0.7" fill="#fff"/></svg>`,
    CH: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#D52B1E"/><path d="M9 2.6v6.8M5.6 6h6.8" stroke="#fff" stroke-width="2.2"/></svg>`,
    CA: `<svg class="flag-svg" viewBox="0 0 18 12"><rect width="18" height="12" fill="#fff"/><rect width="4.5" height="12" fill="#D80621"/><rect x="13.5" width="4.5" height="12" fill="#D80621"/><polygon points="9,2.8 10.4,6 12,5.6 10.6,7.4 11.2,9 9,8.2 6.8,9 7.4,7.4 6,5.6 7.6,6" fill="#D80621"/></svg>`
};

const PAIR_FLAG_CODES = {
    EURUSD: ['EU', 'US'],
    GBPUSD: ['GB', 'US'],
    USDJPY: ['US', 'JP'],
    AUDUSD: ['AU', 'US'],
    USDCHF: ['US', 'CH'],
    USDCAD: ['US', 'CA'],
    EURJPY: ['EU', 'JP'],
    GBPJPY: ['GB', 'JP'],
    EURGBP: ['EU', 'GB'],
    AUDJPY: ['AU', 'JP']
};

function getPairFlagsHtml(code) {
    const pair = PAIR_FLAG_CODES[code];
    if (!pair) return '';
    return (FLAG_SVGS[pair[0]] || '') + (FLAG_SVGS[pair[1]] || '');
}

function formatTfRulerLabel(tf) {
    const code = String(tf || 'M1').toUpperCase();
    const lang = (typeof getCurrentLang === 'function' ? getCurrentLang() : 'ru') || 'ru';
    const maps = {
        ru: { S5: '5с', S10: '10с', S15: '15с', S30: '30с', M1: '1м', M3: '3м', M5: '5м', M30: '30м', H1: '1ч', H4: '4ч' },
        uk: { S5: '5с', S10: '10с', S15: '15с', S30: '30с', M1: '1хв', M3: '3хв', M5: '5хв', M30: '30хв', H1: '1г', H4: '4г' },
        en: { S5: '5s', S10: '10s', S15: '15s', S30: '30s', M1: '1m', M3: '3m', M5: '5m', M30: '30m', H1: '1h', H4: '4h' }
    };
    const dict = maps[lang] || maps.ru;
    return dict[code] || code;
}

function updateTfRulerLabels() {
    document.querySelectorAll('.tf-btn[data-tf]').forEach(btn => {
        const lbl = btn.querySelector('.tf-lbl');
        if (lbl) lbl.textContent = formatTfRulerLabel(btn.getAttribute('data-tf'));
    });
}

function updateAssetTriggerBadge(assetLabel) {
    const label = assetLabel || currentAsset;
    const code = normalizeAssetCode(label);
    const flagEl = document.getElementById('selectedAssetFlag');
    if (flagEl) {
        const html = getPairFlagsHtml(code);
        flagEl.innerHTML = html;
        flagEl.style.display = html ? 'inline-flex' : 'none';
    }
    const hotEl = document.getElementById('selectedAssetHot');
    if (hotEl) {
        hotEl.style.display = isAssetHot(label) ? 'inline-block' : 'none';
    }
}

let userPickedLangManually = false;
if (typeof window !== 'undefined') {
    window.__onServerLangLoaded = (serverLang) => {
        if (userPickedLangManually) return;
        const norm = setCurrentLang(serverLang, true);
        applyStaticTranslations(norm);
        updateTfRulerLabels();
    };
}

function setAppPaused(paused) {
    try {
        if (typeof document !== 'undefined' && document.body) {
            document.body.classList.toggle('app-paused', Boolean(paused));
        }
    } catch (_) {}
}

function forceWebViewRepaint() {
    try {
        if (typeof document === 'undefined' || !document.documentElement) return;
        const root = document.documentElement;
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                root.style.opacity = '0.999';
                requestAnimationFrame(() => {
                    root.style.opacity = '';
                });
            });
        }
    } catch (_) {}
}

// 1. Telegram WebApp Lifecycle, Viewport & Theme Synchronization
const syncViewport = () => {
    try {
        const vv = (typeof window !== 'undefined') ? window.visualViewport : null;
        const vh = vv ? vv.height : ((tg && tg.viewportHeight) ? tg.viewportHeight : window.innerHeight);
        const vsh = (tg && tg.viewportStableHeight) ? tg.viewportStableHeight : (window.innerHeight || vh);
        if (vh) {
            document.documentElement.style.setProperty('--tg-viewport-height', `${Math.round(vh)}px`);
        }
        if (vsh) {
            document.documentElement.style.setProperty('--tg-viewport-stable-height', `${Math.round(vsh)}px`);
        }
        if (vv) {
            const keyboardHeight = Math.max(0, window.innerHeight - vv.height);
            document.documentElement.style.setProperty('--keyboard-height', `${Math.round(keyboardHeight)}px`);
            document.documentElement.style.setProperty('--visual-viewport-offset-top', `${Math.round(vv.offsetTop)}px`);
            const isKeyboardOpen = keyboardHeight > 100;
            document.body.classList.toggle('keyboard-visible', isKeyboardOpen);
        }
    } catch (e) {}
};

// Синхронная установка высоты вьюпорта до первого кадра рендера (устраняет скачок 100vh на iOS Safari)
syncViewport();

if (typeof window !== 'undefined' && window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
        syncViewport();
        if (typeof updateCanvasDimensions === 'function') updateCanvasDimensions();
    }, { passive: true });
    window.visualViewport.addEventListener('scroll', syncViewport, { passive: true });
}

if (tg) {
    try {
        tg.ready();
        tg.expand();
        if (typeof tg.enableClosingConfirmation === 'function') {
            tg.enableClosingConfirmation();
        }
        if (typeof tg.disableVerticalSwipes === 'function') {
            tg.disableVerticalSwipes();
        }
        
        // Синхронизация системного бара и оверскролла Telegram с темой терминала
        const syncTgTheme = () => {
            try {
                const themeColor = '#03010c';
                if (typeof tg.setHeaderColor === 'function') tg.setHeaderColor(themeColor);
                if (typeof tg.setBackgroundColor === 'function') tg.setBackgroundColor(themeColor);

                let metaTheme = document.querySelector('meta[name="theme-color"]');
                if (!metaTheme) {
                    metaTheme = document.createElement('meta');
                    metaTheme.setAttribute('name', 'theme-color');
                    document.head.appendChild(metaTheme);
                }
                metaTheme.setAttribute('content', themeColor);

                const scheme = (tg && tg.colorScheme) ? tg.colorScheme : 'dark';
                document.documentElement.setAttribute('data-color-scheme', scheme);
                if (typeof updateCanvasDimensions === 'function') {
                    updateCanvasDimensions();
                }
            } catch (e) {}
        };
        syncTgTheme();

        // Повторная синхронизация актуального вьюпорта после expand()
        syncViewport();

        if (typeof tg.onEvent === 'function') {
            tg.onEvent('themeChanged', syncTgTheme);
            tg.onEvent('deactivated', () => {
                setAppPaused(true);
                cancelAnalysis();
                closePriceWebSocket();
                if (countdownTimerId) {
                    clearTimeout(countdownTimerId);
                    countdownTimerId = null;
                }
            });
            tg.onEvent('activated', () => {
                setAppPaused(false);
                forceWebViewRepaint();
                syncViewport();
                if (!countdownTimerId) tickCountdown();
                if (typeof navigator === 'undefined' || navigator.onLine) resumeLive();
            });
            
            // Обработка открытия/закрытия виртуальной клавиатуры и изменения вьюпорта
            tg.onEvent('viewportChanged', (eventData) => {
                syncViewport();
                if (typeof updateCanvasDimensions === 'function') {
                    updateCanvasDimensions();
                }
            });
        }
        if (window.Sentry && tg.initDataUnsafe?.user) {
            const u = tg.initDataUnsafe.user;
            Sentry.setUser({
                id: String(u.id || ''),
                username: u.username || '',
                first_name: u.first_name || ''
            });
            Sentry.setTag('tg_platform', tg.platform || 'unknown');
        }
    } catch(e) {}
} else {
    window.addEventListener('resize', syncViewport, { passive: true });
}

function getActiveAssetsList() {
    return getMarketAssetsList();
}

function getUserPrefsStorageKey() {
    try {
        const uid = tg && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.id;
        return uid ? `vbot_prefs_${uid}` : 'vbot_prefs_default';
    } catch (_) {
        return 'vbot_prefs_default';
    }
}

function saveUserPrefs(assetLabel, tf) {
    const chosen = assetLabel || currentAsset;
    const payload = JSON.stringify({
        baseAsset: stripOtcSuffix(chosen),
        isOtc: isOtcAssetLabel(chosen),
        tf: String(tf || currentTf || 'm1').toLowerCase(),
        updatedAt: Date.now()
    });
    try {
        localStorage.setItem(getUserPrefsStorageKey(), payload);
    } catch (_) {}
    try {
        if (tg && tg.CloudStorage && typeof tg.CloudStorage.setItem === 'function') {
            tg.CloudStorage.setItem('vbot_user_prefs', payload);
        }
    } catch (_) {}
}

function applyRestoredPrefs(parsed, shouldReconnect = false) {
    if (!parsed || typeof parsed !== 'object') return;
    let changed = false;
    if (parsed.baseAsset) {
        const rawPref = parsed.isOtc ? `${stripOtcSuffix(parsed.baseAsset)} OTC` : stripOtcSuffix(parsed.baseAsset);
        const formatted = formatAssetForMarket(rawPref);
        const validList = getActiveAssetsList();
        if (validList.includes(formatted) && formatted !== currentAsset) {
            setCurrentAsset(formatted);
            changed = true;
        }
    }
    if (parsed.tf) {
        const normTf = String(parsed.tf).toLowerCase();
        const matchingBtn = document.querySelector(`.tf-btn[data-tf="${normTf.toUpperCase()}"]`);
        if (matchingBtn && normTf !== String(currentTf).toLowerCase()) {
            setCurrentTf(normTf);
            changed = true;
        }
    }
    const selAssetEl = document.getElementById('selectedAsset');
    if (selAssetEl) selAssetEl.innerText = currentAsset;
    updateAssetTriggerBadge(currentAsset);
    updateTfRulerLabels();
    document.querySelectorAll('.tf-btn').forEach(btn => {
        const btf = String(btn.getAttribute('data-tf') || '').toLowerCase();
        btn.classList.toggle('active', btf === String(currentTf || 'm1').toLowerCase());
    });
    centerTfInRuler(currentTf, false);
    filterAssets('');
    if (changed && shouldReconnect) {
        throttledWsSwitch();
        resetSignalKey();
        refreshHotPairs();
    }
}

function restoreUserPrefs() {
    let localTs = 0;
    try {
        const raw = localStorage.getItem(getUserPrefsStorageKey());
        if (raw) {
            const parsed = JSON.parse(raw);
            localTs = Number(parsed?.updatedAt) || 0;
            applyRestoredPrefs(parsed, false);
        } else {
            applyRestoredPrefs({ baseAsset: stripOtcSuffix(currentAsset), tf: currentTf }, false);
        }
    } catch (_) {}

    try {
        if (tg && tg.CloudStorage && typeof tg.CloudStorage.getItem === 'function') {
            tg.CloudStorage.getItem('vbot_user_prefs', (err, val) => {
                if (err || !val) return;
                try {
                    const cloudParsed = JSON.parse(val);
                    const cloudTs = Number(cloudParsed?.updatedAt) || 0;
                    if (cloudTs > localTs) {
                        try { localStorage.setItem(getUserPrefsStorageKey(), val); } catch (_) {}
                        applyRestoredPrefs(cloudParsed, true);
                    }
                } catch (_) {}
            });
        }
    } catch (_) {}
}

function syncMarketAssetLabels() {
    const desired = formatAssetForMarket(currentAsset);
    if (desired !== currentAsset) {
        setCurrentAsset(desired);
        const selEl = document.getElementById('selectedAsset');
        if (selEl) selEl.innerText = desired;
        updateAssetTriggerBadge(desired);
        filterAssets('');
    }
}

let deferredInstallPrompt = null;
function initAddToHomeScreen() {
    const btn = document.getElementById('btnAddHome');
    if (!btn) return;

    const showBtn = () => { btn.style.display = 'inline-flex'; };
    const hideBtn = () => { btn.style.display = 'none'; };

    // 1. Native Telegram Mini App Bot API 8.0+ Add to Home Screen
    if (tg && typeof tg.addToHomeScreen === 'function') {
        if (typeof tg.checkHomeScreenStatus === 'function') {
            try {
                tg.checkHomeScreenStatus((status) => {
                    if (status !== 'added' && status !== 'unsupported') {
                        showBtn();
                    } else {
                        hideBtn();
                    }
                });
            } catch (_) {
                showBtn();
            }
        } else {
            showBtn();
        }
        try {
            if (typeof tg.onEvent === 'function') {
                tg.onEvent('homeScreenAdded', hideBtn);
            }
        } catch (_) {}
        btn.addEventListener('click', () => {
            hapticImpact('light');
            try { tg.addToHomeScreen(); } catch (_) {}
        });
        return;
    }

    // 2. Fallback for mobile Chrome / PWA browser mode
    if (typeof window !== 'undefined') {
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            deferredInstallPrompt = e;
            showBtn();
        });
        window.addEventListener('appinstalled', () => {
            deferredInstallPrompt = null;
            hideBtn();
        });
        btn.addEventListener('click', async () => {
            if (!deferredInstallPrompt) return;
            hapticImpact('light');
            deferredInstallPrompt.prompt();
            try { await deferredInstallPrompt.userChoice; } catch (_) {}
            deferredInstallPrompt = null;
            hideBtn();
        });
    }
}

function getTopAssets() {
    try {
        const h = JSON.parse(localStorage.getItem('vhistory') || '[]');
        const freq = {};
        for (let i = 0; i < h.length; i++) { 
            const a = h[i]?.asset;
            if (a) freq[a] = (freq[a] || 0) + 1; 
        }
        return Object.keys(freq).sort((a,b) => freq[b] - freq[a]).slice(0, 8);
    } catch(e) { return []; }
}

function escapeAttr(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

const hotAssetsSet = new Set();

function normalizeAssetCode(label) {
    return String(label || '')
        .toUpperCase()
        .replace(/OTC|ОТС|\/|\s+/g, '')
        .trim();
}

function isAssetHot(label) {
    return hotAssetsSet.has(normalizeAssetCode(label));
}

async function refreshHotPairs() {
    try {
        const list = await fetchHotPairs(currentTf);
        hotAssetsSet.clear();
        if (Array.isArray(list)) {
            list.forEach(code => {
                const norm = normalizeAssetCode(code);
                if (norm) hotAssetsSet.add(norm);
            });
        }
        const searchInput = document.getElementById('assetSearchInput');
        filterAssets(searchInput ? searchInput.value : '');
        updateAssetTriggerBadge(currentAsset);
    } catch (_) {}
}

function renderAssetCell(a, { disabled = false, isOtc = false } = {}) {
    const top = getTopAssets();
    const safeA = escapeAttr(a);
    const code = normalizeAssetCode(a);
    const flagsHtml = getPairFlagsHtml(code);
    const flag = flagsHtml ? `<span class="pair-flag">${flagsHtml}</span>` : '';
    const star = (!isOtc && (top.indexOf(a) !== -1 || top.indexOf(stripOtcSuffix(a)) !== -1)) ? '<span class="top-star">★</span>' : '';
    const hotDot = (!isOtc && !disabled && isAssetHot(a)) ? `<span class="hot-dot" title="${escapeAttr(t('hot_title'))}"></span>` : '';
    const lockHtml = disabled ? '<span class="asset-lock" aria-hidden="true">🔒</span>' : '';
    const cls = `asset-item ${isOtc ? 'otc-item' : 'fx-item major'}${disabled ? ' disabled' : ''}`;
    const disAttr = disabled ? ' aria-disabled="true"' : '';
    return `<div class="${cls}" data-asset="${safeA}"${disAttr}>${hotDot}${flag}<span class="asset-name">${safeA}</span>${star}${lockHtml}</div>`;
}

function filterAssets(query) {
    const gridEl = document.getElementById('assetGrid');
    if (!gridEl) return;
    const q = (query || '').trim().toUpperCase();
    const fxOpen = isFxMarketOpenUtc();
    const fxList = getFxAssetsList().filter(a => !q || a.toUpperCase().includes(q));
    const otcList = getOtcAssetsList().filter(a => !q || a.toUpperCase().includes(q));

    if (fxList.length === 0 && otcList.length === 0) {
        gridEl.innerHTML = `<div class='otc-scroll' style='grid-column:1/-1'><div style='text-align:center;padding:16px;color:var(--dim);font-size:12px;'>${escapeAttr(t('assets_not_found'))}</div></div>`;
        return;
    }

    const fxHeadStatus = fxOpen ? 'LIVE' : 'CLOSED';
    const fxColHtml = `
        <div class="asset-col">
            <div class="asset-col-head fx ${fxOpen ? 'open' : 'closed'}">
                <span class="col-dot"></span>
                <span>FX</span>
                <span class="col-pill">${fxHeadStatus}</span>
            </div>
            <div class="asset-col-list">${fxList.map(a => renderAssetCell(a, { disabled: !fxOpen, isOtc: false })).join('')}</div>
        </div>`;

    const otcColHtml = `
        <div class="asset-col">
            <div class="asset-col-head otc open">
                <span class="col-dot"></span>
                <span>OTC</span>
                <span class="col-pill">24/7</span>
            </div>
            <div class="asset-col-list">${otcList.map(a => renderAssetCell(a, { disabled: false, isOtc: true })).join('')}</div>
        </div>`;

    gridEl.innerHTML = `<div class='otc-scroll' style='grid-column:1/-1'><div class='asset-columns'>${fxColHtml}${otcColHtml}</div></div>`;
    const safeAsset = (window.CSS && CSS.escape) ? CSS.escape(currentAsset) : currentAsset.replace(/(["\\])/g, '\\$1');
    const activeItem = gridEl.querySelector(`.asset-item[data-asset="${safeAsset}"]`);
    if (activeItem && !activeItem.classList.contains('disabled')) activeItem.classList.add('active');
}

function initAssetGrid() {
    filterAssets('');
    const searchInput = document.getElementById('assetSearchInput');
    if (searchInput && !searchInput.dataset.initialized) {
        searchInput.dataset.initialized = 'true';
        searchInput.addEventListener('input', (e) => {
            filterAssets(e.target.value);
        });
        searchInput.addEventListener('click', (e) => {
            e.stopPropagation();
        });
        searchInput.addEventListener('focus', () => {
            setTimeout(() => {
                searchInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 100);
        });
    }
}

function toggleMenu(m) {
    document.querySelectorAll('.asset-menu, .tf-menu').forEach(menu => { 
        if (menu.id !== m) menu.classList.remove('show'); 
    });
    const menuEl = document.getElementById(m);
    if (menuEl) {
        menuEl.classList.toggle('show');
        if (m === 'assetMenu' && menuEl.classList.contains('show')) {
            const searchInput = document.getElementById('assetSearchInput');
            if (searchInput) {
                searchInput.value = '';
                filterAssets('');
            }
            refreshHotPairs();
        }
    }
}

let switchThrottleTimer = null;
let countdownTimerId = null;

function throttledWsSwitch() {
    cancelAnalysis();
    closePriceWebSocket(); // Immediate disconnect: prevents stale ticks from old pair leaking into UI
    updateCountdown();
    if (switchThrottleTimer) clearTimeout(switchThrottleTimer);
    switchThrottleTimer = setTimeout(() => {
        resetWebSocketBackoff();
        initPriceWebSocket();
    }, 200);
}

function setAsset(el) {
    if (!el) return;
    el = el.closest('.asset-item') || el;
    if (el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true') {
        hapticImpact('light');
        return;
    }
    const a = el.getAttribute('data-asset');
    if (!a) return;
    hapticSelection();
    
    const searchInput = document.getElementById('assetSearchInput');
    if (searchInput) {
        searchInput.value = '';
        filterAssets('');
        searchInput.blur();
    }
    
    // Если актив не изменился — просто закрываем меню без сброса сокета и анализа
    if (a === currentAsset) {
        const menuEl = document.getElementById('assetMenu');
        if (menuEl) menuEl.classList.remove('show');
        return;
    }
    setCurrentAsset(a);
    const selEl = document.getElementById('selectedAsset');
    if (selEl) selEl.innerText = a;
    updateAssetTriggerBadge(a);
    document.querySelectorAll('.asset-item').forEach(i => i.classList.remove('active'));
    el.classList.add('active');
    const menuEl = document.getElementById('assetMenu');
    if (menuEl) menuEl.classList.remove('show');
    const sphere = document.getElementById('mainSphere');
    if (sphere) sphere.classList.remove('buy-signal', 'put-signal', 'neutral-signal');
    
    saveUserPrefs(a, currentTf);
    throttledWsSwitch();
    resetSignalKey();
    refreshHotPairs();
}

let isProgrammaticRulerScroll = false;
let rulerProgrammaticTimer = null;
let rulerAudioCtx = null;
let needlePulseTimer = null;

function unlockRulerAudio() {
    try {
        if (typeof window === 'undefined') return;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!rulerAudioCtx) rulerAudioCtx = new AC();
        if (rulerAudioCtx.state === 'suspended') rulerAudioCtx.resume().catch(() => {});
    } catch (_) {}
}

function playRulerTickFeedback() {
    // 1. Firm Telegram Haptic (medium only — avoid trailing selectionChanged which overrides impact on mobile)
    hapticImpact('medium');
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(14);
        }
    } catch (_) {}

    // 2. Crisp mechanical detent click tuned for both mobile speakers & desktop
    try {
        if (rulerAudioCtx && rulerAudioCtx.state === 'running') {
            const now = rulerAudioCtx.currentTime;
            // Warm body tick (audible on tiny phone speakers)
            const osc = rulerAudioCtx.createOscillator();
            const gain = rulerAudioCtx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(1050, now);
            osc.frequency.exponentialRampToValueAtTime(280, now + 0.018);
            gain.gain.setValueAtTime(0.24, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + 0.020);
            osc.connect(gain);
            gain.connect(rulerAudioCtx.destination);
            osc.start(now);
            osc.stop(now + 0.022);

            // Short high crisp snap transient
            const snap = rulerAudioCtx.createOscillator();
            const snapGain = rulerAudioCtx.createGain();
            snap.type = 'sine';
            snap.frequency.setValueAtTime(2400, now);
            snap.frequency.exponentialRampToValueAtTime(900, now + 0.006);
            snapGain.gain.setValueAtTime(0.14, now);
            snapGain.gain.exponentialRampToValueAtTime(0.001, now + 0.007);
            snap.connect(snapGain);
            snapGain.connect(rulerAudioCtx.destination);
            snap.start(now);
            snap.stop(now + 0.008);
        }
    } catch (_) {}

    // 3. Visual pulse on central needle dot
    const needle = document.querySelector('.tf-ruler-needle');
    if (needle) {
        needle.classList.add('tick-pulse');
        if (needlePulseTimer) clearTimeout(needlePulseTimer);
        needlePulseTimer = setTimeout(() => needle.classList.remove('tick-pulse'), 110);
    }
}

function centerTfInRuler(tf, smooth = true) {
    const track = document.getElementById('tfRulerTrack');
    if (!track) return;
    const norm = String(tf || currentTf || 'm1').toUpperCase();
    const btn = track.querySelector(`.tf-btn[data-tf="${norm}"]`);
    if (!btn) return;
    const targetLeft = btn.offsetLeft - (track.clientWidth - btn.offsetWidth) / 2;
    if (!Number.isFinite(targetLeft)) return;
    isProgrammaticRulerScroll = true;
    if (rulerProgrammaticTimer) clearTimeout(rulerProgrammaticTimer);
    if (typeof track.scrollTo === 'function') {
        track.scrollTo({ left: Math.max(0, targetLeft), behavior: smooth ? 'smooth' : 'auto' });
    } else {
        track.scrollLeft = Math.max(0, targetLeft);
    }
    rulerProgrammaticTimer = setTimeout(() => { isProgrammaticRulerScroll = false; }, smooth ? 380 : 60);
}

function setTf(el, opts = {}) {
    if (!el) return;
    el = el.closest('.tf-btn') || el;
    const tf = el.getAttribute('data-tf');
    if (!tf) return;
    if (!opts.silentHaptic) {
        unlockRulerAudio();
        playRulerTickFeedback();
    }

    // Always keep ruler centered on tap
    if (!opts.fromScroll) {
        centerTfInRuler(tf, true);
    }

    // Если таймфрейм не изменился — не прерываем поток
    if (tf.toLowerCase() === currentTf.toLowerCase()) {
        return;
    }
    setCurrentTf(tf);
    document.querySelectorAll('.tf-btn').forEach(i => i.classList.remove('active'));
    el.classList.add('active');
    const sphere = document.getElementById('mainSphere');
    if (sphere) sphere.classList.remove('buy-signal', 'put-signal', 'neutral-signal');
    
    saveUserPrefs(currentAsset, tf);
    throttledWsSwitch();
    resetSignalKey();
    refreshHotPairs();
}

function initTfRuler() {
    const track = document.getElementById('tfRulerTrack');
    if (!track || track.dataset.rulerInit) return;
    track.dataset.rulerInit = '1';

    let rafId = null;
    let settleTimer = null;
    let lastPreviewTf = String(currentTf || 'm1').toUpperCase();

    const findCenteredBtn = () => {
        const btns = track.querySelectorAll('.tf-btn');
        if (!btns.length) return null;
        const trackRect = track.getBoundingClientRect();
        const centerX = trackRect.left + trackRect.width / 2;
        let best = null;
        let bestDist = Infinity;
        btns.forEach(btn => {
            const r = btn.getBoundingClientRect();
            const btnCenter = r.left + r.width / 2;
            const d = Math.abs(btnCenter - centerX);
            if (d < bestDist) {
                bestDist = d;
                best = btn;
            }
        });
        return best;
    };

    // Unlock subtle click sound on first touch/pointer gesture on the ruler
    track.addEventListener('touchstart', () => {
        unlockRulerAudio();
        lastPreviewTf = String(currentTf || 'm1').toUpperCase();
    }, { passive: true });

    track.addEventListener('scroll', () => {
        if (isProgrammaticRulerScroll) return;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = null;
            const centered = findCenteredBtn();
            if (!centered) return;
            const tf = String(centered.getAttribute('data-tf') || '').toUpperCase();
            if (tf && tf !== lastPreviewTf) {
                lastPreviewTf = tf;
                playRulerTickFeedback();
                track.querySelectorAll('.tf-btn').forEach(b => b.classList.toggle('active', b === centered));
            }
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
                const finalBtn = findCenteredBtn();
                if (finalBtn) {
                    lastPreviewTf = String(finalBtn.getAttribute('data-tf') || '').toUpperCase();
                    setTf(finalBtn, { fromScroll: true, silentHaptic: true });
                }
            }, 110);
        });
    }, { passive: true });

    // Desktop mouse drag-to-scrub support (preserves 1-tap click)
    let isPointerDown = false;
    let startX = 0;
    let startScroll = 0;
    let didDrag = false;

    track.addEventListener('pointerdown', (e) => {
        unlockRulerAudio();
        lastPreviewTf = String(currentTf || 'm1').toUpperCase();
        if (e.pointerType === 'touch') return;
        isPointerDown = true;
        didDrag = false;
        startX = e.clientX;
        startScroll = track.scrollLeft;
        track.classList.add('dragging');
    });
    window.addEventListener('pointermove', (e) => {
        if (!isPointerDown) return;
        const dx = e.clientX - startX;
        if (Math.abs(dx) > 5) didDrag = true;
        if (didDrag) {
            track.scrollLeft = startScroll - dx;
        }
    });
    window.addEventListener('pointerup', () => {
        if (!isPointerDown) return;
        isPointerDown = false;
        track.classList.remove('dragging');
        if (didDrag) {
            const finalBtn = findCenteredBtn();
            if (finalBtn) {
                setTf(finalBtn, { silentHaptic: true });
            }
            setTimeout(() => { didDrag = false; }, 50);
        }
    });
    track.addEventListener('click', (e) => {
        if (didDrag) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);
}

function handleGlobalInteraction(e) {
    const target = e.target;
    if (!target) return;

    const settingsBtn = target.closest('#btnSettingsMenu');
    if (settingsBtn) {
        hapticSelection();
        const pop = document.getElementById('settingsPopover');
        if (pop) {
            const willOpen = !pop.classList.contains('show');
            pop.classList.toggle('show', willOpen);
            settingsBtn.classList.toggle('open', willOpen);
            settingsBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        }
        return;
    }

    const langBtn = target.closest('.lang-pill-btn');
    if (langBtn) {
        const picked = langBtn.getAttribute('data-lang');
        if (picked) {
            hapticSelection();
            userPickedLangManually = true;
            const norm = setCurrentLang(picked, true);
            applyStaticTranslations(norm);
            updateTfRulerLabels();
            const searchInput = document.getElementById('assetSearchInput');
            filterAssets(searchInput ? searchInput.value : '');
            syncUserLangToServer(norm);
        }
        return;
    }

    const btnGet = target.closest('#btnGet');
    if (btnGet) {
        hapticImpact('medium');
        executeAnalysis();
        return;
    }

    const assetTrigger = target.closest('#assetBtn');
    if (assetTrigger) {
        toggleMenu('assetMenu');
        return;
    }

    const tfTrigger = target.closest('#tfBtn');
    if (tfTrigger) {
        centerTfInRuler(currentTf, true);
        return;
    }

    const assetItem = target.closest('.asset-item');
    if (assetItem) {
        setAsset(assetItem);
        return;
    }

    const tfItem = target.closest('.tf-btn');
    if (tfItem) {
        setTf(tfItem);
        return;
    }

    const tabBtnChart = target.closest('#tabBtnChart');
    if (tabBtnChart) {
        hapticSelection();
        switchResultTab('chart');
        return;
    }

    const tabBtnAI = target.closest('#tabBtnAI');
    if (tabBtnAI) {
        hapticSelection();
        switchResultTab('ai');
        return;
    }

    // Закрываем меню при клике вне триггеров и самих списков меню
    if (!target.closest('.dropdown-trigger') && !target.closest('.asset-menu') && !target.closest('.tf-menu')) {
        const am = document.getElementById('assetMenu');
        const tm = document.getElementById('tfMenu');
        if (am && am.classList.contains('show')) am.classList.remove('show');
        if (tm && tm.classList.contains('show')) tm.classList.remove('show');
    }
    if (!target.closest('#btnSettingsMenu') && !target.closest('#settingsPopover')) {
        const pop = document.getElementById('settingsPopover');
        const sBtn = document.getElementById('btnSettingsMenu');
        if (pop && pop.classList.contains('show')) pop.classList.remove('show');
        if (sBtn) {
            sBtn.classList.remove('open');
            sBtn.setAttribute('aria-expanded', 'false');
        }
    }
}

document.addEventListener('click', handleGlobalInteraction);

// Initialize asset DOM elements first so subsequent URL params can match them
initAssetGrid();

// URL Params with CSS Injection Guard
(function() {
    try {
        const p = new URLSearchParams(window.location.search);
        const a = p.get('asset');
        const t = p.get('tf');
        if (a) {
            const safeA = (window.CSS && CSS.escape) ? CSS.escape(a.toUpperCase()) : a.toUpperCase().replace(/(["\\])/g, '\\$1');
            const el = document.querySelector(`.asset-item[data-asset="${safeA}"]`);
            if (el) { setAsset(el); el.scrollIntoView && el.scrollIntoView({ block: 'nearest' }); }
        }
        if (t) {
            const safeT = (window.CSS && CSS.escape) ? CSS.escape(t.toUpperCase()) : t.toUpperCase().replace(/(["\\])/g, '\\$1');
            const el = document.querySelector(`.tf-btn[data-tf="${safeT}"]`);
            if (el) setTf(el);
        }
    } catch(e) {}
})();

let cachedCandleTimeEl = null;
let lastCandleClass = '';
let lastCandleText = '';

function updateCountdown() {
    if (document.hidden) return;
    if (!cachedCandleTimeEl || !cachedCandleTimeEl.isConnected) {
        cachedCandleTimeEl = document.getElementById('candleTime');
        if (!cachedCandleTimeEl) return;
    }
    const tfSec = getTfSeconds(currentTf);
    const nowSec = Math.floor((Date.now() + timeOffset) / 1000);
    const elapsed = ((nowSec % tfSec) + tfSec) % tfSec;
    const remaining = (tfSec - 1) - elapsed; // Range: [tfSec - 1 ... 0]
    const mins = Math.floor(remaining / 60);
    const secs = remaining % 60;
    const nextText = `${mins}:${secs.toString().padStart(2, '0')}`;
    const { greenThresh, yellowThresh } = getTrafficLightThresholds(tfSec);
    let nextClass = 'time';
    if (remaining <= greenThresh) {
        nextClass = 'time critical';
        updateTrafficLight('action');
    } else if (remaining <= yellowThresh) {
        nextClass = 'time warning';
        updateTrafficLight('prepare');
    } else {
        updateTrafficLight('wait');
    }
    if (nextClass !== lastCandleClass) {
        cachedCandleTimeEl.className = nextClass;
        lastCandleClass = nextClass;
    }
    if (nextText !== lastCandleText) {
        cachedCandleTimeEl.textContent = nextText;
        lastCandleText = nextText;
    }
}

let resumeDebounceTimer = null;
function resumeLive() {
    if (document.hidden) return;
    if (resumeDebounceTimer) clearTimeout(resumeDebounceTimer);
    resumeDebounceTimer = setTimeout(() => {
        resumeDebounceTimer = null;
        if (document.hidden) return;
        hideNetworkBanner();
        resetWebSocketBackoff();
        syncSession();
        syncTime().finally(updateCountdown);
        updateCountdown();
        // Защита от дублирующего соединения: если реконнект пробуждения сработал, второй вызов опускается
        if (!handleWakeupReconnect()) {
            initPriceWebSocket();
        }
    }, 150);
}

if (typeof window !== 'undefined') {
    window.onSessionRefreshed = () => {
        resetWebSocketBackoff();
        initPriceWebSocket();
        const meta = typeof getSessionMeta === 'function' ? getSessionMeta() : null;
        if (meta && meta.shouldRetryAnalysisOnRefresh) {
            if (typeof setSessionMeta === 'function') {
                setSessionMeta({ shouldRetryAnalysisOnRefresh: false });
            }
            executeAnalysis();
        }
    };
}

// Banner tap recovery
const netAlertEl = document.getElementById('networkAlert');
if (netAlertEl) {
    netAlertEl.style.cursor = 'pointer';
    netAlertEl.addEventListener('click', () => {
        hapticImpact('light');
        resumeLive();
    });
}

initLanguage();
applyStaticTranslations();
updateTfRulerLabels();
initTfRuler();
restoreUserPrefs();
requestAnimationFrame(() => centerTfInRuler(currentTf, false));

syncTime().finally(() => {
    syncMarketAssetLabels();
    updateCountdown();
});
syncSession().finally(() => {
    initPriceWebSocket();
});
setInterval(() => {
    if (!document.hidden && navigator.onLine) {
        syncTime().finally(syncMarketAssetLabels);
    }
}, 60000);

function tickCountdown() {
    if (document.hidden) {
        countdownTimerId = null;
        return;
    }
    updateCountdown();
    const nowMs = Date.now() + timeOffset;
    const drift = ((nowMs % 1000) + 1000) % 1000;
    const delay = Math.max(50, 1000 - drift + 5);
    countdownTimerId = setTimeout(tickCountdown, delay);
}
tickCountdown();

// Page Visibility API - Battery, Android WebView GPU & Railway Resource Protection
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        setAppPaused(true);
        cancelAnalysis();
        closePriceWebSocket();
        if (countdownTimerId) {
            clearTimeout(countdownTimerId);
            countdownTimerId = null;
        }
    } else {
        setAppPaused(false);
        forceWebViewRepaint();
        syncViewport();
        if (typeof updateCanvasDimensions === 'function') {
            updateCanvasDimensions();
        }
        updateCountdown();
        if (!countdownTimerId) {
            tickCountdown();
        }
        if (navigator.onLine) {
            resumeLive();
        } else {
            showNetworkBanner('Нет интернет-соединения');
        }
    }
});

window.addEventListener('focus', () => {
    setAppPaused(false);
    forceWebViewRepaint();
    syncViewport();
    if (typeof updateCanvasDimensions === 'function') updateCanvasDimensions();
});
window.addEventListener('pageshow', () => {
    setAppPaused(false);
    forceWebViewRepaint();
    syncViewport();
    if (typeof updateCanvasDimensions === 'function') updateCanvasDimensions();
    resumeLive();
});
if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', () => {
        if (document.body && document.body.classList.contains('app-paused')) {
            setAppPaused(false);
            forceWebViewRepaint();
        }
    }, { passive: true });
}
window.addEventListener('pagehide', () => {
    setAppPaused(true);
    cancelAnalysis();
    closePriceWebSocket();
    if (countdownTimerId) {
        clearTimeout(countdownTimerId);
        countdownTimerId = null;
    }
});

if (typeof document !== 'undefined') {
    document.addEventListener('freeze', () => {
        setAppPaused(true);
        cancelAnalysis();
        closePriceWebSocket();
        if (countdownTimerId) {
            clearTimeout(countdownTimerId);
            countdownTimerId = null;
        }
    });
    document.addEventListener('resume', () => {
        setAppPaused(false);
        syncViewport();
        if (typeof updateCanvasDimensions === 'function') updateCanvasDimensions();
        updateCountdown();
        if (!countdownTimerId) tickCountdown();
        if (typeof navigator === 'undefined' || navigator.onLine) resumeLive();
    });
}
if (navigator.connection && typeof navigator.connection.addEventListener === 'function') {
    navigator.connection.addEventListener('change', () => { if (navigator.onLine) resumeLive(); });
}

// Network Reconnect Recovery
window.addEventListener('online', () => {
    setNetworkOnlineState(true);
    resumeLive();
});

window.addEventListener('offline', () => {
    setNetworkOnlineState(false);
    closePriceWebSocket();
    cancelAnalysis();
    showNetworkBanner('Нет интернет-соединения');
    renderError('⚠️ Ошибка соединения', 'Соединение с интернетом потеряно. Проверьте подключение (4G/Wi-Fi).');
    const valEl = document.getElementById('livePriceValue');
    if (valEl) {
        valEl.textContent = 'ОФФЛАЙН';
        valEl.className = 'live-price-value';
    }
});
