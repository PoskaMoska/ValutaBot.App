import { 
    tg, 
    currentAsset, 
    currentTf, 
    getCustomInitData,
    getAuthHeader, 
    clearExpiredAuthParams,
    timeOffset, 
    setTimeOffset, 
    setLastPriceVal, 
    priceSocket, 
    setPriceSocket, 
    setCircuitBreakerState,
    isNetworkOnline,
    setNetworkOnlineState,
    getCandleBoundaryWaitMs,
    getTfSeconds,
    setSessionMeta,
    getSessionMeta
} from './state.js?v=20261215_premium4';

function _tr(key, fallback) {
    try {
        if (typeof window !== 'undefined' && typeof window.__vbotT === 'function') {
            return window.__vbotT(key);
        }
    } catch (_) {}
    return fallback;
}

export async function syncUserLangToServer(lang) {
    if (!checkNetworkOnline() || typeof fetch !== 'function') return;
    try {
        await fetch(`/api/user/lang?lang=${encodeURIComponent(lang || 'ru')}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Telegram-Init-Data': resolveAuthData() }
        });
    } catch (_) {}
}

function updateSessionMetaSafe(patch) {
    try {
        if (typeof setSessionMeta === 'function') return setSessionMeta(patch);
    } catch (_) {}
    if (typeof window !== 'undefined') {
        window.__valutabotSessionMeta = Object.assign({}, window.__valutabotSessionMeta || {}, patch || {});
        return window.__valutabotSessionMeta;
    }
    return patch || {};
}

export async function syncSession(timeoutMs = 3500) {
    if (!checkNetworkOnline() || typeof fetch !== 'function') return null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const res = await fetch('/api/auth/session', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'X-Telegram-Init-Data': resolveAuthData()
            },
            signal: controller ? controller.signal : undefined
        });
        let payload = null;
        try { payload = await res.json(); } catch (_) {}
        if (res.ok && payload && payload.authenticated) {
            updateSessionMetaSafe({
                authenticated: true,
                code: 'OK',
                botUsername: payload.botUsername || '',
                lastAuthError: ''
            });
            try {
                if (payload.lang && typeof window !== 'undefined' && typeof window.__onServerLangLoaded === 'function') {
                    window.__onServerLangLoaded(payload.lang);
                }
            } catch (_) {}
            return payload;
        }
        if (payload && (payload.code || payload.botUsername || payload.error)) {
            updateSessionMetaSafe({
                authenticated: false,
                code: payload.code || `HTTP_${res.status}`,
                botUsername: payload.botUsername || '',
                lastAuthError: payload.error || ''
            });
        }
        return payload;
    } catch (_) {
        return null;
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

function resolveAuthData() {
    try {
        if (typeof getAuthHeader === 'function') {
            const h = getAuthHeader();
            if (h) return h;
        }
    } catch (e) {}
    try {
        const webApp = tg || (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp);
        if (webApp && webApp.initData) return webApp.initData;
        if (typeof getCustomInitData === 'function') return getCustomInitData();
    } catch (e) {}
    return '';
}

function checkNetworkOnline() {
    try {
        if (typeof isNetworkOnline !== 'undefined') return Boolean(isNetworkOnline);
    } catch (_) {}
    try {
        if (typeof window !== 'undefined' && typeof window.isNetworkOnline !== 'undefined') return Boolean(window.isNetworkOnline);
    } catch (_) {}
    if (typeof navigator !== 'undefined') return Boolean(navigator.onLine);
    return true;
}

function updateNetworkOnline(val) {
    try {
        if (typeof setNetworkOnlineState === 'function') setNetworkOnlineState(val);
    } catch (_) {}
    if (typeof window !== 'undefined') window.isNetworkOnline = Boolean(val);
}

function getSafeLocationUrl() {
    if (typeof window === 'undefined' || !window.location) return 'unknown';
    return `${window.location.origin}${window.location.pathname}`;
}

import { 
    updateLivePriceUI, 
    resetLivePriceFlash, 
    renderError, 
    clearResults, 
    startStatusBar, 
    stopStatusBar, 
    flashResults, 
    renderDirSvg, 
    renderMiniChart, 
    renderSparklinePrediction, 
    switchResultTab, 
    parseMd, 
    pricesToBars, 
    renderExpiryCandles, 
    showAiChart, 
    hideAiChart, 
    updateAiChartData, 
    showNetworkBanner,
    hideNetworkBanner,
    normalizeDirection,
    hapticImpact,
    hapticNotification,
    hapticSelection
} from './ui.js?v=20261215_premium4';

// Tracks the last signal to detect unchanged results
let lastSignalKey = null; // format: "ASSET_TF_DIRECTION_PROB"
export function resetSignalKey() { lastSignalKey = null; }

let reconnectTimeout = null;
let reconnectAttempts = 0;
let wsWatchdogTimer = null;
let isAnalyzingInProgress = false;
let runSeq = 0;
let chartOhlcAbortController = null;
let analyzeAbortController = null;
let analyzeTimeoutTimer = null;
let candleWaitTimer = null;
let candleWaitResolve = null;

function resolveGreenZoneWaitMs(tf) {
    if (typeof timeOffset !== 'number' || typeof getCandleBoundaryWaitMs !== 'function') {
        return 0;
    }
    return getCandleBoundaryWaitMs(tf, Date.now() + timeOffset);
}

// Resilient JSON parser: server may serialize NaN/Infinity tokens (AllowNamedFloatingPointLiterals)
function safeParseJson(text) {
    try { return JSON.parse(text); }
    catch (e) {
        const fixed = text.replace(/(:\s*|\[\s*|,\s*)-?(?:NaN|Infinity)(?=\s*[,}\]])/g, '$1null');
        return JSON.parse(fixed);
    }
}
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

export function cancelAnalysis() {
    runSeq++;
    if (candleWaitTimer) {
        clearTimeout(candleWaitTimer);
        candleWaitTimer = null;
    }
    if (candleWaitResolve) {
        const resolveWait = candleWaitResolve;
        candleWaitResolve = null;
        resolveWait();
    }
    if (analyzeTimeoutTimer) {
        clearTimeout(analyzeTimeoutTimer);
        analyzeTimeoutTimer = null;
    }
    try { if (chartOhlcAbortController) chartOhlcAbortController.abort(); } catch (e) {}
    try { if (analyzeAbortController) analyzeAbortController.abort(); } catch (e) {}
    hideAiChart();
    stopStatusBar();
    const sphere = document.getElementById('mainSphere');
    if (sphere) sphere.classList.remove('analyzing');
    const btn = document.getElementById('btnGet');
    if (btn) { btn.disabled = false; btn.innerText = 'ПОЛУЧИТЬ АНАЛИЗ'; }
    isAnalyzingInProgress = false;
}

const MAX_RECONNECT_ATTEMPTS = 6;
const WS_WATCHDOG_TIMEOUT_MS = 30000; // SRE-FIX: Relaxed to 30s to match Kestrel Keep-Alive

function forceReconnect(sock, valEl) {
    if (priceSocket !== sock) return;
    sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
    try { sock.close(4000, 'Watchdog'); } catch (e) {}
    clearWsWatchdog();
    setPriceSocket(null);
    scheduleWsReconnect(valEl);
}

function clearWsWatchdog() {
    if (wsWatchdogTimer) {
        clearTimeout(wsWatchdogTimer);
        wsWatchdogTimer = null;
    }
}

export function resetWebSocketBackoff() {
    reconnectAttempts = 0;
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
}

let _pendingReconnectOnWakeup = false;
let stableBackoffTimer = null;

export function handleWakeupReconnect() {
    if (_pendingReconnectOnWakeup) {
        _pendingReconnectOnWakeup = false;
        initPriceWebSocket();
        return true; // Сигнализирует main.js, что реконнект уже выполнен
    }
    return false;
}

function scheduleWsReconnect(valEl, isPolling = false) {
    if (document.hidden) {
        _pendingReconnectOnWakeup = true;
        return;
    }
    
    // SRE-FIX: Prevent infinite reconnect loops & battery drain
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        if (valEl) valEl.textContent = 'ОФФЛАЙН';
        showNetworkBanner('Поток цен недоступен. Нажмите на пару для повтора.');
        return;
    }
    if (!isPolling) {
        reconnectAttempts++;
    }
    const baseDelay = Math.min(1000 * Math.pow(1.5, reconnectAttempts), 12000);
    const jitter = Math.floor(Math.random() * 500);
    const finalDelay = isPolling ? 2000 : (baseDelay + jitter);
    
    if (valEl) valEl.textContent = 'ПЕРЕПОДКЛЮЧЕНИЕ...';
    if (reconnectAttempts >= 2 && !isPolling) {
        showNetworkBanner(`Переподключение к потоку цен (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`);
    }
    
    clearTimeout(reconnectTimeout);
    reconnectTimeout = setTimeout(() => {
        if (document.hidden) {
            _pendingReconnectOnWakeup = true;
            return;
        }
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
            // Still offline: poll in 2000ms without incrementing reconnectAttempts
            reconnectTimeout = setTimeout(() => scheduleWsReconnect(valEl, true), 2000);
            return;
        }
        initPriceWebSocket();
    }, finalDelay);
}

export function initPriceWebSocket() {
    closePriceWebSocket();

    const isSecondsTf = Boolean(currentTf && currentTf.startsWith('s'));
    const livePriceContainer = document.getElementById('livePriceContainer');
    
    if (!isSecondsTf || !livePriceContainer) {
        if (livePriceContainer) livePriceContainer.style.display = 'none';
        if (typeof navigator === 'undefined' || navigator.onLine) hideNetworkBanner();
        return;
    }

    if (livePriceContainer) livePriceContainer.style.display = 'flex';
    const valEl = document.getElementById('livePriceValue');
    if (valEl) {
        valEl.textContent = '--';
        valEl.className = 'live-price-value';
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (valEl) valEl.textContent = 'ОФФЛАЙН';
        showNetworkBanner('Нет интернет-соединения');
        return;
    }

    try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const authToken = resolveAuthData();
        const authParam = authToken ? `&initData=${encodeURIComponent(authToken)}` : '';
        const wsUrl = `${protocol}//${window.location.host}/ws/prices?asset=${encodeURIComponent(currentAsset)}${authParam}`;
        
        const sock = new WebSocket(wsUrl);
        setPriceSocket(sock);

        const armWatchdog = () => {
            clearWsWatchdog();
            wsWatchdogTimer = setTimeout(() => forceReconnect(sock, valEl), WS_WATCHDOG_TIMEOUT_MS);
        };

        // Start watchdog immediately to guard against blackholed TCP SYN handshakes
        armWatchdog();

        sock.onopen = function() {
            if (priceSocket !== sock) return;
            hideNetworkBanner();
            armWatchdog();
            if (stableBackoffTimer) clearTimeout(stableBackoffTimer);
            // Reset backoff only after connection stays stable for 5s (B7: cancellable timer to avoid leaking socket closure)
            stableBackoffTimer = setTimeout(() => {
                stableBackoffTimer = null;
                if (priceSocket === sock) reconnectAttempts = 0;
            }, 5000);
        };

        sock.onmessage = function(event) {
            if (priceSocket !== sock) return;
            armWatchdog();
            try {
                const data = JSON.parse(event.data);
                const rawPrice = data ? (data.price !== undefined ? data.price : data.p) : undefined;
                if (rawPrice !== undefined) {
                    const newPrice = Number(rawPrice);
                    if (Number.isFinite(newPrice) && newPrice > 0) {
                        updateLivePriceUI(newPrice);
                        setLastPriceVal(newPrice);
                    }
                }
            } catch (e) {
                console.error('Error parsing WS message:', e);
            }
        };

        sock.onclose = function(e) {
            if (priceSocket !== sock) return;
            clearWsWatchdog();
            if (stableBackoffTimer) {
                clearTimeout(stableBackoffTimer);
                stableBackoffTimer = null;
            }
            // B6: When iOS suspends tab, mark pending wakeup so reconnect fires upon returning from BFCache
            if (document.hidden) {
                _pendingReconnectOnWakeup = true;
                return;
            }
            scheduleWsReconnect(valEl);
        };

        sock.onerror = function(err) {
            console.warn('Price WebSocket error:', err);
        };
    } catch (err) {
        console.warn('Failed to create WebSocket:', err);
        scheduleWsReconnect(valEl);
    }
}

export function closePriceWebSocket() {
    clearWsWatchdog();
    if (stableBackoffTimer) {
        clearTimeout(stableBackoffTimer);
        stableBackoffTimer = null;
    }
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
    resetLivePriceFlash();
    
    // Мгновенный сброс отображения старой цены при смене валютной пары
    const valEl = document.getElementById('livePriceValue');
    if (valEl) {
        valEl.textContent = '--';
        valEl.className = 'live-price-value';
    }
    if (priceSocket) {
        try {
            priceSocket.onopen = null;
            priceSocket.onmessage = null;
            priceSocket.onerror = null;
            priceSocket.onclose = null;
            if (priceSocket.readyState === WebSocket.OPEN || priceSocket.readyState === WebSocket.CONNECTING) {
                priceSocket.close(1000);
            }
        } catch (e) {}
        setPriceSocket(null);
    }
    setLastPriceVal(0);
}

export async function syncTime() {
    if (!checkNetworkOnline()) return;
    let best = null;
    for (let i = 0; i < 3; i++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3000);
        const p0 = performance.now();
        const w0 = Date.now();
        try {
            const r = await fetch('/api/time', {
                credentials: 'same-origin',
                headers: { 'X-Telegram-Init-Data': resolveAuthData() },
                signal: controller.signal
            });
            if (r.ok) {
                updateNetworkOnline(true);
                hideNetworkBanner();
                const d = await r.json();
                const rtt = performance.now() - p0;
                const srv = num(d && d.t);
                if (srv !== null) {
                    const offset = srv - (w0 + rtt / 2);
                    if (!best || rtt < best.rtt) best = { rtt, offset };
                    if (rtt < 120) break;
                }
            }
        } catch (e) {
            // Preserve previous valid timeOffset on transient 4G drops instead of resetting to 0
        } finally {
            clearTimeout(timeoutId);
        }
    }
    if (best) setTimeOffset(best.offset);
}

export async function executeAnalysis() {
    const btn = document.getElementById('btnGet');
    if (isAnalyzingInProgress || (btn && btn.disabled)) return;

    if (!checkNetworkOnline()) {
        showNetworkBanner('Нет интернет-соединения');
        renderError('⚠️ Ошибка соединения', 'Отсутствует подключение к интернету. Проверьте 4G/Wi-Fi и повторите попытку.');
        return;
    }

    // Mutex lock against rapid double-clicks
    isAnalyzingInProgress = true;
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'СКАНИРОВАНИЕ...';
    }

    const sphere = document.getElementById('mainSphere');
    const ed = document.getElementById('errorDisplay');
    if (ed) ed.style.display = 'none';

    clearResults();
    startStatusBar();

    const cleanupUi = () => {
        hideAiChart();
        stopStatusBar();
        if (sphere) sphere.classList.remove('analyzing');
    };

    // Capture execution snapshot to resolve race conditions
    const myRun = ++runSeq;
    const requestedAsset = currentAsset;
    const requestedTf = currentTf;
    const isStale = () => myRun !== runSeq || currentAsset !== requestedAsset || currentTf !== requestedTf;

    if (sphere) {
        sphere.classList.remove('buy-signal', 'put-signal', 'neutral-signal');
        sphere.classList.add('analyzing');
    }

    showAiChart(requestedAsset, requestedTf);

    // Cancel any previous in-flight chart-ohlc request
    if (chartOhlcAbortController) {
        chartOhlcAbortController.abort();
    }
    chartOhlcAbortController = new AbortController();

    // Fetch early OHLC for the animated chart during the analysis phase
    fetch(`/api/chart-ohlc?asset=${encodeURIComponent(requestedAsset)}&timeframe=${encodeURIComponent(requestedTf)}`, {
        credentials: 'same-origin',
        headers: {
            'X-Telegram-Init-Data': resolveAuthData()
        },
        signal: chartOhlcAbortController.signal
    })
        .then(r => r.ok ? r.text() : '[]')
        .then(txt => safeParseJson(txt))
        .then(ohlc => {
            if (!isStale() && Array.isArray(ohlc) && ohlc.length) {
                updateAiChartData(ohlc);
            }
        })
        .catch(() => {});

    // Cancel previous analyze request if pending
    if (analyzeAbortController) analyzeAbortController.abort();
    analyzeAbortController = new AbortController();
    if (analyzeTimeoutTimer) {
        clearTimeout(analyzeTimeoutTimer);
        analyzeTimeoutTimer = null;
    }

    const currentRun = myRun;
    const currentController = analyzeAbortController;
    let timedOut = false;

    const boundaryWaitMs = resolveGreenZoneWaitMs(requestedTf);
    if (boundaryWaitMs > 0) {
        await new Promise(resolve => {
            candleWaitResolve = resolve;
            candleWaitTimer = setTimeout(() => {
                candleWaitTimer = null;
                if (candleWaitResolve === resolve) candleWaitResolve = null;
                resolve();
            }, boundaryWaitMs);
        });
        if (isStale()) return;
        if (!checkNetworkOnline()) {
            cleanupUi();
            showNetworkBanner('Нет интернет-соединения');
            renderError('⚠️ Ошибка соединения', 'Отсутствует подключение к интернету. Проверьте 4G/Wi-Fi и повторите попытку.');
            return;
        }
    }

    const startTime = Date.now();
    analyzeTimeoutTimer = setTimeout(() => {
        if (currentRun === runSeq && !currentController.signal.aborted) {
            timedOut = true;
            currentController.abort();
        }
    }, 14000); // Fail-safe 14s

    try {
        const res = await fetch(`/api/analyze?asset=${encodeURIComponent(requestedAsset)}&timeframe=${encodeURIComponent(requestedTf)}&_=${Date.now()}`, {
            credentials: 'same-origin',
            headers: {
                'X-Telegram-Init-Data': resolveAuthData()
            },
            signal: currentController.signal
        });

        if (!res.ok) {
            let errorText = `HTTP_${res.status}: ${res.statusText || 'Error'}`;
            let errCode = `HTTP_${res.status}`;
            let errBotUsername = '';
            try {
                let errData = null;
                if (typeof res.text === 'function') {
                    errData = safeParseJson(await res.text());
                } else if (typeof res.json === 'function') {
                    errData = await res.json();
                }
                if (errData && errData.code) errCode = String(errData.code);
                if (errData && errData.botUsername) errBotUsername = String(errData.botUsername);
                if (errData && errData.error) errorText = `${errData.error} (HTTP ${res.status})`;
                else if (errData && errData.detail) errorText = `${errData.detail} (HTTP ${res.status})`;
                else if (errData && errData.title) errorText = `${errData.title} (HTTP ${res.status})`;
            } catch (_) {
                if (res.status === 502 || res.status === 503 || res.status === 504) {
                    errorText = `Сервер обновляется или временно недоступен (HTTP ${res.status})`;
                } else if (res.status === 500) {
                    errorText = 'Internal Server Error (HTTP 500)';
                } else if (res.status === 401 || res.status === 403) {
                    errorText = `Unauthorized (HTTP ${res.status})`;
                } else if (res.status === 429) {
                    errorText = 'Too many requests (HTTP 429)';
                }
            }
            const err = new Error(errorText);
            err.status = res.status;
            err.code = errCode;
            err.botUsername = errBotUsername;
            throw err;
        }

        const contentType = (res.headers && typeof res.headers.get === 'function')
            ? (res.headers.get('content-type') || '')
            : 'application/json';
        if (contentType && !contentType.includes('application/json')) {
            throw new Error(`Некорректный формат ответа прокси (HTTP ${res.status})`);
        }

        let rawData = null;
        if (typeof res.text === 'function') {
            rawData = safeParseJson(await res.text());
        } else if (typeof res.json === 'function') {
            rawData = await res.json();
        } else {
            rawData = res;
        }
        
        // SRE-FIX: Drop-in preservation of risk_management and ui_flags
        let data = rawData;
        let config = null;
        if (rawData.result) {
            data = Object.assign({}, rawData.result, {
                risk_management: rawData.risk_management,
                ui_flags: rawData.ui_flags,
                config: rawData.config,
                latency_ms: rawData.latency_ms
            });
            config = rawData.config;
        }

        // Guard against race condition: user switched asset while request was in-flight
        if (isStale()) return;

        const elapsed = Date.now() - startTime;
        const remainingDelay = (currentTf && currentTf.toLowerCase().startsWith('s')) ? 0 : Math.max(0, 450 - elapsed);
        if (remainingDelay > 0) {
            await new Promise(resolve => setTimeout(resolve, remainingDelay));
        }

        if (isStale()) return;

        cleanupUi();

        // 1. Explicit Circuit Breaker Check First
        if (data.reason === 'CIRCUIT_BREAKER_ACTIVE' || (data.message && data.message.includes('Circuit Breaker'))) {
            if (typeof setCircuitBreakerState === 'function') setCircuitBreakerState(true);
            hapticNotification('warning');
            renderError('circuit_breaker: ' + (data.message || 'Предохранитель депозита активен'));
            return;
        }

        // 2. Generic Error Check
        if (data.error) {
            hapticNotification('error');
            const safeLoc = getSafeLocationUrl();
            const debugMsg = `• Длина токена: ${tg && tg.initData ? tg.initData.length : 0}\n• Платформа: ${tg ? tg.platform : 'unknown'}\n• Адрес: ${safeLoc}`;
            renderError(data.error, debugMsg);
            return;
        }

        if (typeof setCircuitBreakerState === 'function') setCircuitBreakerState(false);
        
        // Apply config to UI elements if present
        if (config) {
            const mlCard = document.getElementById('mlEnsembleCard');
            if (mlCard) mlCard.style.display = config.ml ? 'block' : 'none';
            
            const smcCard = document.getElementById('smcCard');
            if (smcCard) smcCard.style.display = config.smc ? 'block' : 'none';
            
            const ofCard = document.getElementById('orderFlowCard');
            if (ofCard) ofCard.style.display = 'none'; // OF отключён (35.8% anti-signal)
        }

        const resDir = document.getElementById('resDir');
        const normDir = normalizeDirection(data.direction);
        // Only mark a signal as repeated (🔄) if requested again within the EXACT same candle slot!
        // Previously, omitting candleSlot caused 🔄 to fire across 2-3 separate candles whenever direction+prob matched.
        const tfSec = Math.max(1, typeof getTfSeconds === 'function' ? getTfSeconds(currentTf) : 60);
        const safeOffset = (typeof timeOffset === 'number' && Number.isFinite(timeOffset)) ? timeOffset : 0;
        const candleSlot = Math.floor((Date.now() + safeOffset) / (tfSec * 1000));
        const signalKey = `${currentAsset}_${currentTf}_${candleSlot}`;
        const isRepeat = lastSignalKey !== null && signalKey === lastSignalKey;
        lastSignalKey = signalKey;

        const resDirLabel = document.getElementById('resDirLabel');
        if (resDirLabel) {
            const dirLabelTxt = _tr('res_dir', 'Направление');
            let labelHtml = isRepeat 
                ? `${dirLabelTxt} <span title="Повторный запрос внутри той же свечи" style="font-size:10px;opacity:0.8">🔄</span>`
                : dirLabelTxt;
            if (data.ui_flags?.is_ml_overruled) {
                labelHtml += ' <span title="Консенсус перевесил нейросеть" style="font-size:10px;color:#f59e0b">⚠️</span>';
            }
            resDirLabel.innerHTML = labelHtml;
        }

        if (resDir) {
            if (sphere) sphere.classList.remove('buy-signal', 'put-signal', 'neutral-signal');
            if (normDir === 'BUY') {
                resDir.textContent = _tr('dir_buy', 'ВВЕРХ');
                resDir.style.color = '#00e676';
                if (sphere) sphere.classList.add('buy-signal');
            } else if (normDir === 'PUT') {
                resDir.textContent = _tr('dir_put', 'ВНИЗ');
                resDir.style.color = '#ff1744';
                if (sphere) sphere.classList.add('put-signal');
            } else {
                resDir.textContent = _tr('dir_wait', 'НЕЙТРАЛЬНО');
                resDir.style.color = 'var(--dim)';
                if (sphere) sphere.classList.add('neutral-signal');
            }
            if (resDir.classList) {
                resDir.classList.remove('digit-roll-in');
                void resDir.offsetWidth;
                resDir.classList.add('digit-roll-in');
            }
        }

        const probEl = document.getElementById('resProb');
        const displayProbNum = Number(data.probability) || 0;
        if (probEl) {
            probEl.innerText = displayProbNum + '%';
            probEl.style.color = displayProbNum >= 68 ? '#ffd600' : displayProbNum >= 60 ? '#00e676' : displayProbNum >= 55 ? '#a78bfa' : 'var(--subtext)';
            if (probEl.classList) {
                probEl.classList.remove('digit-roll-in');
                void probEl.offsetWidth;
                probEl.classList.add('digit-roll-in');
            }
        }
        const resultsGrid = document.getElementById('resultsGrid');
        if (resultsGrid) {
            resultsGrid.classList.remove('sig-weak', 'sig-strong-buy', 'sig-strong-put', 'sig-top');
            if (displayProbNum >= 68 && (normDir === 'BUY' || normDir === 'PUT')) {
                resultsGrid.classList.add('sig-top');
            } else if (displayProbNum >= 60 && normDir === 'BUY') {
                resultsGrid.classList.add('sig-strong-buy');
            } else if (displayProbNum >= 60 && normDir === 'PUT') {
                resultsGrid.classList.add('sig-strong-put');
            } else {
                resultsGrid.classList.add('sig-weak');
            }
        }
        const weakHint = document.getElementById('weakSignalHint');
        if (weakHint) {
            const isWeak = !(displayProbNum >= 60 && (normDir === 'BUY' || normDir === 'PUT'));
            weakHint.style.display = isWeak ? 'flex' : 'none';
            if (isWeak) {
                weakHint.innerText = _tr('weak_signal_skip', '⚠️ Слабый сигнал — лучше пропустить');
            }
        }

        // Measured fact vs model score
        const factEl = document.getElementById('resProbFact');
        if (factEl) {
            if (data.winRateAsset != null && (data.signalsVerifiedAsset || 0) >= 5) {
                factEl.innerText = `${_tr('fact_prefix', 'факт:')} ${Math.round(data.winRateAsset)}% (n=${data.signalsVerifiedAsset})`;
            } else {
                factEl.innerText = '';
            }
        }

        const durEl = document.getElementById('resDur');
        if (durEl) durEl.innerText = data.duration || '--';

        if (data.rsi !== undefined) {
            const rsiEl = document.getElementById('resRsi');
            if (rsiEl) {
                const rsiNum = Number(data.rsi);
                if (Number.isFinite(rsiNum)) {
                    rsiEl.innerText = rsiNum.toFixed(1);
                    rsiEl.style.color = rsiNum > 70 ? '#ff1744' : rsiNum < 30 ? '#00e676' : 'var(--subtext)';
                } else {
                    rsiEl.innerText = '--';
                    rsiEl.style.color = 'var(--subtext)';
                }
            }
        }
        if (data.ema !== undefined) {
            const emaEl = document.getElementById('resEma');
            if (emaEl) {
                const emaNum = Number(data.ema);
                emaEl.innerText = Number.isFinite(emaNum) ? data.ema : '--';
            }
        }
        if (data.volumeStrength !== undefined) {
            const volEl = document.getElementById('resVol');
            if (volEl) {
                const vs = Number(data.volumeStrength) || 0;
                if (Math.abs(vs) > 0.1) {
                    volEl.innerText = vs > 0 ? '↑ ' + vs.toFixed(1) + 'x' : '↓ ' + Math.abs(vs).toFixed(1) + 'x';
                    volEl.style.color = vs > 0.5 ? '#00e676' : vs < -0.5 ? '#ff1744' : 'var(--subtext)';
                } else {
                    volEl.innerText = 'Баланс';
                    volEl.style.color = 'var(--subtext)';
                }
            }
        }
        if (data.tfConflict) {
            const rp = document.getElementById('resProb');
            if (rp) rp.innerHTML += " <span title='Конфликт со старшим таймфреймом (учтен нейросетью)'>⚠️</span>";
        }

        // Market Weather Bindings
        const mwCard = document.getElementById('marketWeatherCard');
        if (mwCard) {
            if (data.uiMarketSession || data.uiMarketPhase || data.uiMarketEntropy || data.direction) {
                mwCard.style.display = 'block';
            } else {
                mwCard.style.display = 'none';
            }
        }
        const wSession = document.getElementById("weatherSession");
        if (wSession && data.uiMarketSession) {
            wSession.innerText = data.uiMarketSession;
            let sColor = "#f59e0b";
            const sessionLow = data.uiMarketSession.toLowerCase();
            if (sessionLow.includes("закрыт")) {
                sColor = "#ef4444";
            } else if (sessionLow.includes("otc") || sessionLow.includes("внебирж")) {
                sColor = "#8b5cf6";
            } else if (sessionLow.includes("крипт")) {
                sColor = "#06b6d4";
            } else if (
                sessionLow.includes("мертв") ||
                sessionLow.includes("пил") ||
                sessionLow.includes("ази") ||
                sessionLow.includes("ноч") ||
                sessionLow.includes("тих") ||
                sessionLow.includes("вечер") ||
                sessionLow.includes("флэт")
            ) {
                sColor = "#f59e0b";
            } else if (
                sessionLow.includes("европ") ||
                sessionLow.includes("америк") ||
                sessionLow.includes("нью-йорк") ||
                sessionLow.includes("лондон") ||
                sessionLow.includes("актив") ||
                sessionLow.includes("объем")
            ) {
                sColor = "#10b981";
            }
            wSession.style.color = sColor;
        }
        
        const wPhase = document.getElementById("weatherPhase");
        if (wPhase && data.uiMarketPhase) {
            wPhase.innerText = data.uiMarketPhase;
            let phaseColor = "#94a3b8";
            const phaseLow = data.uiMarketPhase.toLowerCase();
            if (
                phaseLow.includes("флэт") ||
                phaseLow.includes("замедлен") ||
                phaseLow.includes("консолидац") ||
                phaseLow.includes("боковик") ||
                phaseLow.includes("штиль") ||
                phaseLow.includes("сжат") ||
                phaseLow.includes("коррекц") ||
                phaseLow.includes("отскок") ||
                phaseLow.includes("откат") ||
                phaseLow.includes("сброс") ||
                phaseLow.includes("разворот") ||
                phaseLow.includes("пила") ||
                phaseLow.includes("перекуплен") ||
                phaseLow.includes("перепродан")
            ) {
                phaseColor = "#f59e0b";
            } else if (phaseLow.includes("медвеж") || phaseLow.includes("падени")) {
                phaseColor = "#ef4444";
            } else if (phaseLow.includes("быч") || phaseLow.includes("рост")) {
                phaseColor = "#10b981";
            }
            wPhase.style.color = phaseColor;
        }
        
        const wEntropy = document.getElementById("weatherEntropy");
        const wTitle = document.getElementById("weatherTitle");
        if (wEntropy && data.uiMarketEntropy) {
            wEntropy.innerText = data.uiMarketEntropy;
            let entColor = "#94a3b8";
            const entLow = data.uiMarketEntropy.toLowerCase();
            if (
                entLow.includes("высок") ||
                entLow.includes("хаос") ||
                entLow.includes("небезопасн") ||
                /(?:^|[^а-яё])опасн/.test(entLow) ||
                entLow.includes("шторм") ||
                entLow.includes("спайк")
            ) {
                entColor = "#ef4444";
            } else if (
                entLow.includes("мертв") ||
                entLow.includes("сонн") ||
                entLow.includes("штиль") ||
                entLow.includes("повыш") ||
                entLow.includes("шум")
            ) {
                entColor = "#f59e0b";
            } else if (entLow.includes("норм") || entLow.includes("безопасн")) {
                entColor = "#10b981";
            }
            wEntropy.style.color = entColor;
            if (wTitle) {
                const sessionClosed = wSession && (wSession.style.color === "#ef4444" || wSession.style.color === "rgb(239, 68, 68)");
                wTitle.style.color = sessionClosed ? "#ef4444" : entColor;
            }
        }

        // ML Ensemble Card
        if (data.llmReport && !data.llmReport.includes('Оффлайн')) {
            const mlCard = document.getElementById('mlEnsembleCard');
            if (mlCard) mlCard.style.display = (config && config.ml === false) ? 'none' : 'block';
            const badge = document.getElementById('mlEnsembleBadge') || document.getElementById('mlModelBadge');
            const isEnabled = data.lgbmModelVersion && data.lgbmModelVersion !== 'disabled';
            if (badge) {
                badge.innerText = isEnabled ? '🧠 ML Ансамбль' : '⚠️ ML';
                badge.style.background = isEnabled ? 'linear-gradient(135deg,#8b5cf6,#6d28d9)' : 'rgba(100,100,100,0.4)';
            }
            const dir = document.getElementById('mlEnsembleDir');
            if (dir && data.lgbmDirection) {
                const normLgbm = normalizeDirection(data.lgbmDirection);
                dir.innerText = normLgbm === 'BUY' ? _tr('dir_buy', 'ВВЕРХ') : normLgbm === 'PUT' ? _tr('dir_put', 'ВНИЗ') : '—';
                dir.style.color = normLgbm === 'BUY' ? '#a78bfa' : normLgbm === 'PUT' ? '#f472b6' : 'var(--subtext)';
            }
            const conf = document.getElementById('mlEnsembleConf');
            if (conf && data.lgbmConfidence != null) {
                conf.innerText = Math.round(data.lgbmConfidence) + '%';
            }
            const rep = document.getElementById('mlEnsembleReport');
            if (rep) {
                rep.innerHTML = parseMd(data.llmReport);
            }
        } else {
            const mlCard = document.getElementById('mlEnsembleCard');
            if (mlCard) mlCard.style.display = 'none';
        }

        // Confluence + Win Rate Card
        const confCard = document.getElementById('confluenceCard');
        const hasConfData = data.confluenceLabel || data.winRateAsset != null || data.winRateOverall != null;
        if (confCard) confCard.style.display = hasConfData ? 'block' : 'none';
        
        const confLabel = document.getElementById('confluenceLabel');
        if (confLabel) confLabel.innerText = data.confluenceLabel || 'Анализ';
        const goldenBadge = document.getElementById('goldenSetupBadge');
        const goldenBadgeMain = document.getElementById('goldenSetupBadgeMain');
        if (goldenBadge) goldenBadge.style.display = data.goldenSetup ? 'inline-block' : 'none';
        if (goldenBadgeMain) goldenBadgeMain.style.display = data.goldenSetup ? 'inline-block' : 'none';
        
        const wrAsset = num(data.winRateAsset);
        const wrAssetEl = document.getElementById('winRateAsset');
        if (wrAssetEl) {
            if (wrAsset !== null) {
                const pct = Math.round(wrAsset);
                wrAssetEl.innerText = pct + '%';
                wrAssetEl.style.color = pct >= 55 ? '#10b981' : pct >= 50 ? '#f59e0b' : '#f43f5e';
            } else {
                wrAssetEl.innerText = 'нет данных';
                wrAssetEl.style.color = 'var(--subtext)';
            }
        }
        const wrOverall = num(data.winRateOverall);
        const wrOverallEl = document.getElementById('winRateOverall');
        if (wrOverallEl) {
            if (wrOverall !== null) {
                const pct = Math.round(wrOverall);
                wrOverallEl.innerText = pct + '%';
                wrOverallEl.style.color = pct >= 55 ? '#10b981' : pct >= 50 ? '#f59e0b' : '#f43f5e';
            } else {
                wrOverallEl.innerText = 'нет данных';
            }
        }
        const sigCountEl = document.getElementById('signalsCount') || document.getElementById('signalCount');
        if (sigCountEl) {
            const verified = num(data.signalsVerifiedAsset) ?? num(data.signalsVerified) ?? 0;
            const pending = num(data.signalsPending) ?? 0;
            sigCountEl.innerText = verified + (pending > 0 ? ' (+' + pending + ')' : '');
        }

        // Consensus Radar Card
        const rCard = document.getElementById('consensusRadarCard');
        if (rCard) {
            if (data.direction) {
                rCard.style.display = 'block';

                const formatDir = (dir, conf) => {
                    const norm = normalizeDirection(dir);
                    const confNum = Number(conf);
                    const confStr = Number.isFinite(confNum) && confNum > 0 ? ` (${Math.round(confNum)}%)` : '';
                    if (norm === 'BUY') return `<span style='color:#10b981; display:flex; align-items:center; gap:4px;'><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg> ${_tr('dir_buy', 'ВВЕРХ')}${confStr}</span>`;
                    if (norm === 'PUT') return `<span style='color:#ef4444; display:flex; align-items:center; gap:4px;'><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg> ${_tr('dir_put', 'ВНИЗ')}${confStr}</span>`;
                    return `<span style='color:var(--subtext); display:flex; align-items:center; gap:4px;'><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/></svg> НЕЙТРАЛЬНО</span>`;
                };

                const mlVerRaw = String(data.lgbmModelVersion || data.ui_flags?.ml_model_version || '').trim();
                const mlDirNorm = normalizeDirection(data.lgbmDirection);
                const sigDirNorm = normalizeDirection(data.direction);
                const isMlFallback = Boolean(data.ui_flags?.is_ml_fallback) || (sigDirNorm !== 'NEUTRAL' && mlDirNorm === 'NEUTRAL');
                const mlLabelEl = document.getElementById('mlModelLabel');
                if (mlLabelEl) {
                    const cleanVer = mlVerRaw
                        ? mlVerRaw.replace(/_(s\d+|1min)(_gated)?$/i, '').replace(/_/g, ' ').toUpperCase()
                        : 'PATCHTST BRAIN';
                    mlLabelEl.textContent = isMlFallback ? `${cleanVer} · ПАУЗА` : cleanVer;
                }
                const rMl = document.getElementById('radarMl');
                if (rMl) {
                    if (isMlFallback) {
                        rMl.innerHTML = "<span style='color:var(--subtext); font-weight:700;'>— НЕЙТРАЛЬНО <span style='font-size:0.75em; opacity:0.85;'>(сигнал TA/SMC)</span></span>";
                    } else {
                        rMl.innerHTML = formatDir(data.lgbmDirection, data.lgbmConfidence);
                    }
                }

                const rSmc = document.getElementById('radarSmc');
                if (rSmc) rSmc.innerHTML = formatDir(data.smcDirection, data.smcConfidence);

                const rOf = document.getElementById('radarOf');
                if (rOf) { rOf.closest('[data-module="of"]')?.style.setProperty('display','none'); rOf.innerHTML = ''; }

                const rTa = document.getElementById('radarTa');
                if (rTa) rTa.innerHTML = formatDir(data.taDirection, data.taConfidence);
            } else {
                rCard.style.display = 'none';
            }
        }

        const cleanPrices = Array.isArray(data.chartData) ? data.chartData.map(Number).filter(Number.isFinite) : [];
        const probBars = pricesToBars(cleanPrices, 20);
        let projFrac = null;
        if (num(data.atr) > 0 && cleanPrices.length >= 2 && (data.expiryCandles | 0) > 0) {
            const tailP = cleanPrices.slice(-20);
            const spanP = Math.max(...tailP) - Math.min(...tailP);
            if (spanP > 1e-12) {
                projFrac = Math.min(0.9, Math.max(0.05, (data.atr * Math.sqrt(data.expiryCandles)) / spanP * 0.8));
            }
        }
        if (probBars.length) renderSparklinePrediction('probChart', probBars, normDir, projFrac);

        renderDirSvg(normDir);

        renderExpiryCandles('durChart', data.chartOhlc, data.expiryCandles || 1, normDir);

        const tabReg = document.getElementById('resultsTabBar');
        if (tabReg) tabReg.style.display = 'flex';
        switchResultTab('chart');
        flashResults();

        // Haptic Feedback Integration
        const probNum = Number(data.probability) || 0;
        if (data.goldenSetup || (probNum >= 60 && !data.tfConflict)) {
            hapticNotification('success');
        } else if (data.tfConflict) {
            hapticNotification('warning');
        } else {
            if (normDir === 'BUY' || normDir === 'PUT') {
                hapticImpact('heavy');
            } else {
                hapticImpact('soft');
            }
        }
    } catch(e) {
        if (isStale()) return;
        cleanupUi();
        if (e.name === 'AbortError' && !timedOut) return; // Graceful exit on intentional abort
        if (e.name === 'AbortError' && timedOut) {
            hapticNotification('warning');
            showNetworkBanner('Таймаут соединения. Нажмите для повтора');
            renderError('Превышен лимит времени ответа сервера (14с)', 'Сервер не успел рассчитать консенсус за отведенное время (14с). Проверьте интернет-соединение или повторите попытку.');
            return;
        }

        const rawMsg = e && e.message ? String(e.message) : '';
        const errCode = e && e.code ? String(e.code) : '';
        const errBotUsername = e && e.botUsername ? String(e.botUsername) : '';
        const isAccessDenied = Boolean(
            errCode === 'ACCESS_DENIED' ||
            /access denied|deposit required/i.test(rawMsg)
        );
        const isAuthError = !isAccessDenied && Boolean(
            (e && e.status === 401) ||
            errCode === 'TOKEN_EXPIRED' ||
            errCode === 'TOKEN_MISSING' ||
            errCode === 'INVALID_SIGNATURE' ||
            /HTTP 401|HTTP_401|auth_date|expired|unauthorized|authorization|signature/i.test(rawMsg)
        );
        const isNetworkErr = (!checkNetworkOnline()) || 
            (e instanceof TypeError && (
                rawMsg.includes('fetch') || 
                rawMsg.includes('NetworkError') || 
                rawMsg.includes('Failed to fetch') || 
                rawMsg.includes('Load failed') ||
                rawMsg.includes('Network request failed')
            ));

        if (isAuthError || isAccessDenied) {
            updateSessionMetaSafe({
                authenticated: false,
                code: errCode || (isAccessDenied ? 'ACCESS_DENIED' : 'UNAUTHORIZED'),
                botUsername: errBotUsername || ((typeof getSessionMeta === 'function' ? getSessionMeta().botUsername : '') || ''),
                lastAuthError: rawMsg,
                shouldRetryAnalysisOnRefresh: isAuthError
            });
        }

        let errorMsg;
        if (isNetworkErr) {
            updateNetworkOnline(false);
            errorMsg = 'Сетевая ошибка: проверьте интернет-соединение или доступ к серверу';
            showNetworkBanner('Нет интернет-соединения. Нажмите для повтора');
            hapticNotification('error');
        } else if (isAccessDenied) {
            errorMsg = rawMsg || 'Access Denied: Pocket Option registration and deposit required';
            hapticNotification('error');
        } else if (isAuthError) {
            // Only purge stale custom_user_id params after recording diagnostics when they actually expired
            if ((errCode === 'TOKEN_EXPIRED' || rawMsg.includes('Custom authorization token expired')) && typeof clearExpiredAuthParams === 'function') {
                clearExpiredAuthParams();
            }
            errorMsg = 'Сессия авторизации устарела. Нажмите «Обновить сессию» для мгновенного восстановления без выхода из приложения.';
            hapticNotification('warning');
        } else {
            errorMsg = rawMsg || 'Ошибка обработки анализа';
            hapticNotification('error');
        }
        const safeLoc = getSafeLocationUrl();
        const hdrLen = resolveAuthData().length;
        const initLen = (tg && tg.initData) ? tg.initData.length : 0;
        const catchMsg = `• Причина: ${rawMsg || 'N/A'}\n• Код: ${errCode || (e && e.status ? `HTTP_${e.status}` : 'N/A')}\n• Токен (initData/header): ${initLen}/${hdrLen}\n• Платформа: ${tg ? tg.platform : 'unknown'}\n• Адрес: ${safeLoc}`;
        renderError(errorMsg, catchMsg, (isAuthError || isAccessDenied) ? { code: errCode || (isAccessDenied ? 'ACCESS_DENIED' : 'UNAUTHORIZED'), botUsername: errBotUsername } : null);
        
        if (window.Sentry && !isAuthError) {
            Sentry.captureException(e, {
                extra: {
                    asset: currentAsset,
                    tf: currentTf,
                    platform: tg ? tg.platform : 'unknown',
                    tokenLength: tg && tg.initData ? tg.initData.length : 0
                }
            });
        }
    } finally {
        if (analyzeTimeoutTimer && currentRun === runSeq) {
            clearTimeout(analyzeTimeoutTimer);
            analyzeTimeoutTimer = null;
        }
        if (!isStale()) {
            if (btn) {
                btn.disabled = false;
                btn.innerText = 'ПОЛУЧИТЬ АНАЛИЗ';
            }
            isAnalyzingInProgress = false;
        }
    }
}

export async function fetchHotPairs(tf = currentTf, timeoutMs = 2500) {
    if (!checkNetworkOnline() || typeof fetch !== 'function') return [];
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const res = await fetch(`/api/pairs/hot?timeframe=${encodeURIComponent(tf || 'm1')}`, {
            method: 'GET',
            credentials: 'same-origin',
            headers: {
                'X-Telegram-Init-Data': resolveAuthData()
            },
            signal: controller ? controller.signal : undefined
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data && data.hot) ? data.hot : [];
    } catch (_) {
        return [];
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}
