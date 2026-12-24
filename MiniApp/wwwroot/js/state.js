// ═══════════════════════════════════════════════════════════════════════════════
// TradeBE Smart Terminal - Centralized Shared State Module (DAG root)
// 
// Decouples main.js, api.js, and ui.js into a strict Directed Acyclic Graph:
//   state.js (no dependencies)
//     ↑
//     ├── ui.js (imports state.js)
//     ↑     ↑
//     ├── api.js (imports state.js, ui.js)
//     ↑     ↑
//   main.js (imports state.js, ui.js, api.js)
//
// Eliminates circular dependencies and JavaScript Temporal Dead Zone (TDZ)
// ReferenceError crashes across browser webviews.
// ═══════════════════════════════════════════════════════════════════════════════

export const tg = (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp) 
    ? window.Telegram.WebApp 
    : null;

export function getCustomInitData() {
    if (typeof window === 'undefined') return '';
    try {
        const urlParams = new URLSearchParams(window.location.search);
        const userId = urlParams.get('custom_user_id') || urlParams.get('userId');
        const userSign = urlParams.get('custom_user_sign') || urlParams.get('userSign');
        const authDate = urlParams.get('auth_date');
        if (userId && userSign) {
            let res = `custom_user_id=${encodeURIComponent(userId)}&custom_user_sign=${encodeURIComponent(userSign)}`;
            if (authDate) res += `&auth_date=${encodeURIComponent(authDate)}`;
            return res;
        }
    } catch (e) {}
    return '';
}

export function getTg() {
    if (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp) {
        return window.Telegram.WebApp;
    }
    return tg;
}

export function clearExpiredAuthParams() {
    if (typeof window === 'undefined' || !window.location) return;
    try {
        const url = new URL(window.location.href);
        let modified = false;
        ['custom_user_id', 'custom_user_sign', 'auth_date', 'userId', 'userSign'].forEach(k => {
            if (url.searchParams.has(k)) {
                url.searchParams.delete(k);
                modified = true;
            }
        });
        if (modified) {
            window.history.replaceState({}, document.title, url.toString());
        }
    } catch (_) {}
}

export function getAuthHeader() {
    const webApp = getTg();
    if (webApp && webApp.initData && webApp.initData.length > 0) {
        return webApp.initData;
    }
    return getCustomInitData();
}

// Network Status Tracking
export let isNetworkOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
export function setNetworkOnlineState(isOnline) {
    isNetworkOnline = Boolean(isOnline);
    if (typeof window !== 'undefined') window.isNetworkOnline = isNetworkOnline;
}

// 10 active pairs: 6 core USD majors + 4 top Pocket Option crosses
export const BASE_ASSETS = [
    'EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD', 'USD/CHF', 'USD/CAD',
    'EUR/JPY', 'GBP/JPY', 'EUR/GBP', 'AUD/JPY'
];

// Matches backend IsWeekendOtcWindowUtc (Fri 20:44Z - Sun 21:00Z) + weekday rollover (>= 21:00Z)
export function isFxMarketOpenUtc(nowMs = Date.now()) {
    const d = new Date(nowMs);
    const dow = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 5=Fri, 6=Sat
    const h = d.getUTCHours();
    const m = d.getUTCMinutes();
    if (dow === 6) return false;
    if (dow === 0) return h >= 21;
    if (dow === 5) return h < 20 || (h === 20 && m < 44);
    return h < 21;
}

export function isOtcMarketWindowUtc(nowMs = Date.now()) {
    return !isFxMarketOpenUtc(nowMs);
}

export function isOtcAssetLabel(assetLabel) {
    return /\b(OTC|ОТС)\b/i.test(String(assetLabel || ''));
}

export function stripOtcSuffix(assetLabel) {
    return String(assetLabel || 'EUR/USD').replace(/\s*(OTC|ОТС)\s*$/i, '').trim() || 'EUR/USD';
}

export function formatAssetForMarket(assetLabel, nowMs = Date.now()) {
    const base = stripOtcSuffix(assetLabel);
    const wantsOtc = isOtcAssetLabel(assetLabel);
    if (!isFxMarketOpenUtc(nowMs)) return `${base} OTC`;
    return wantsOtc ? `${base} OTC` : base;
}

export function getFxAssetsList() {
    return [...BASE_ASSETS];
}

export function getOtcAssetsList() {
    return BASE_ASSETS.map(a => `${a} OTC`);
}

export function getMarketAssetsList() {
    return [...getFxAssetsList(), ...getOtcAssetsList()];
}

// Active Asset & Timeframe selection (defaults to live FX when open, OTC when FX closed)
export let currentAsset = (typeof window !== 'undefined' && window.currentAsset)
    ? window.currentAsset
    : (isFxMarketOpenUtc() ? 'EUR/USD' : 'EUR/USD OTC');
export let currentTf = (typeof window !== 'undefined' && window.currentTf) ? window.currentTf : 'm1';

export const TF_SECONDS_MAP = {
    s3: 3, s5: 5, s10: 10, s15: 15, s30: 30,
    m1: 60, m2: 120, m3: 180, m5: 300, m15: 900, m30: 1800,
    h1: 3600, h4: 14400, d1: 86400
};

export function getTfSeconds(tf = currentTf) {
    const tfClean = String(tf || 'm1').toLowerCase();
    return TF_SECONDS_MAP[tfClean] || 60;
}

// Keep greenThresh = 0 across s5..m1 so clicking on GREEN (0:00) never freezes the UI
// for 2-3 seconds waiting for bar close (max boundary alignment wait <= 1.12s).
export function getTrafficLightThresholds(tfSec) {
    if (tfSec <= 5) return { greenThresh: 0, yellowThresh: 1 };
    if (tfSec <= 10) return { greenThresh: 0, yellowThresh: 2 };
    if (tfSec <= 15) return { greenThresh: 0, yellowThresh: 3 };
    if (tfSec <= 30) return { greenThresh: 0, yellowThresh: 4 };
    return { greenThresh: 0, yellowThresh: 5 };
}

/**
 * When triggered inside the green traffic-light window at the end of an expiring bar,
 * returns milliseconds to wait until just after the next candle opens (+120ms safety buffer)
 * so the backend analyzes the newly closed bar and clears ExpiryGuard.
 */
export function getCandleBoundaryWaitMs(tf, nowMs) {
    const tfSec = getTfSeconds(tf);
    if (!Number.isFinite(nowMs) || tfSec <= 0) return 0;
    const nowSec = Math.floor(nowMs / 1000);
    const elapsed = ((nowSec % tfSec) + tfSec) % tfSec;
    const remaining = (tfSec - 1) - elapsed;
    const { greenThresh } = getTrafficLightThresholds(tfSec);
    if (remaining > greenThresh) return 0;
    const tfMs = tfSec * 1000;
    const msIntoBar = ((nowMs % tfMs) + tfMs) % tfMs;
    const msToNextBar = tfMs - msIntoBar;
    return msToNextBar > 0 ? Math.min(msToNextBar + 120, (greenThresh + 1) * 1000 + 250) : 0;
}

export function setCurrentAsset(asset) {
    if (!asset) return;
    currentAsset = asset;
    if (typeof window !== 'undefined') window.currentAsset = asset;
}

export function setCurrentTf(tf) {
    if (!tf) return;
    currentTf = tf.toLowerCase();
    if (typeof window !== 'undefined') window.currentTf = currentTf;
}

// Server Time Synchronization Offset (ms)
export let timeOffset = 0;
export function setTimeOffset(offset) {
    timeOffset = Number(offset) || 0;
    if (typeof window !== 'undefined') window.timeOffset = timeOffset;
}

// Live WebSocket Tick Price
export let lastPriceVal = 0;
export function setLastPriceVal(val) {
    lastPriceVal = Number(val) || 0;
    if (typeof window !== 'undefined') window.lastPriceVal = lastPriceVal;
}

// Active WebSocket Connection
export let priceSocket = null;
export function setPriceSocket(sock) {
    priceSocket = sock;
}

// Circuit Breaker State Tracking
export let isCircuitBreakerActive = false;
export function setCircuitBreakerState(active) {
    isCircuitBreakerActive = Boolean(active);
}

// Auth Session Metadata (shared cleanly via state DAG root)
export let sessionMeta = {
    authenticated: false,
    code: '',
    botUsername: '',
    lastAuthError: '',
    shouldRetryAnalysisOnRefresh: false
};
export function setSessionMeta(patch) {
    if (!patch || typeof patch !== 'object') return sessionMeta;
    sessionMeta = Object.assign({}, sessionMeta, patch);
    if (typeof window !== 'undefined') window.__valutabotSessionMeta = sessionMeta;
    return sessionMeta;
}
export function getSessionMeta() {
    if (typeof window !== 'undefined' && window.__valutabotSessionMeta) {
        return window.__valutabotSessionMeta;
    }
    return sessionMeta;
}

