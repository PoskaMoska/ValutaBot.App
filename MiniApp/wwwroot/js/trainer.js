import { SETUP_QUIZ, TRAINER_SCENARIOS } from './trainer-data.js?v=20261229_v29';

const STORAGE_KEY = 'vbot_trainer_progress_v3';
const SKILLS_KEY = 'vbot_trainer_skills_v1';
const MISTAKES_KEY = 'vbot_trainer_mistakes_v1';
const LAST_POS_KEY = 'vbot_trainer_last_v1';
const VALID_MODULES = new Set(['setup', 'structure', 'walls', 'train', 'noise', 'timing', 'exam']);
const VOICEOVER_ENABLED = true; // ElevenLabs eleven_multilingual_v2 studio MP3s in /audio/trainer/

const TF_SECONDS = { s5: 5, s10: 10, s15: 15, s30: 30, m1: 60 };

function loadLastPos() {
    try {
        const raw = JSON.parse(localStorage.getItem(LAST_POS_KEY) || '{}') || {};
        const mod = VALID_MODULES.has(raw.module) ? raw.module : 'setup';
        const step = [1, 2, 3].includes(Number(raw.setupStep)) ? Number(raw.setupStep) : 1;
        return { module: mod, setupStep: step };
    } catch (_) {
        return { module: 'setup', setupStep: 1 };
    }
}

const initialPos = loadLastPos();

const state = {
    module: initialPos.module,
    setupStep: initialPos.setupStep, // 1: Candle anatomy | 2: Terminal & bot setup | 3: Risk, mistakes & quiz
    arenaMode: 'exam', // 'exam' | 'free' inside Module 06
    sfxOn: true,
    selectedTf: 's15',
    speedMult: 1,
    progress: loadProgress(),
    skills: loadSkills(),
    mistakeIds: loadMistakes(),
    roundMistakeIds: [],
    isMistakeDrill: false,
    view: 'lesson', // 'lesson' | 'practice' | 'summary'
    caseIdx: 0,
    cases: [],
    answered: false,
    quizIdx: 0,
    quizScore: 0,
    correctCount: 0,
    totalCount: 0,
    balance: 100.0,
    stake: 2.0,
    savedBySkip: 0.0,
    mistakesByTag: {},
    timerId: null,
    timeLeft: 0,
    // Free practice stats
    freeTotal: 0,
    freeCorrect: 0,
    freeStreak: 0,
    freeBestStreak: 0,
    freeSaved: 0.0,
    freeLastId: null,
    freeDeck: [],
    freeRegimeFilter: 'all',
    freeBlindMode: false,
    hintUsed: false,
    chartEngine: null,
    lessonEngine: null,
    activeAudio: null,
    audioRafId: null,
    layerTourTimerId: null,
};

function loadProgress() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
    catch (_) { return {}; }
}

function loadSkills() {
    try { return JSON.parse(localStorage.getItem(SKILLS_KEY) || '{}') || {}; }
    catch (_) { return {}; }
}

function loadMistakes() {
    try {
        const arr = JSON.parse(localStorage.getItem(MISTAKES_KEY) || '[]');
        return Array.isArray(arr) ? arr : [];
    } catch (_) { return []; }
}

function saveMistakes() {
    try { localStorage.setItem(MISTAKES_KEY, JSON.stringify(state.mistakeIds)); } catch (_) {}
}

function saveLastPos() {
    try {
        localStorage.setItem(LAST_POS_KEY, JSON.stringify({
            module: state.module,
            setupStep: state.setupStep,
        }));
    } catch (_) {}
}

function recordMistake(id, isRight) {
    if (!id) return;
    if (isRight) {
        state.mistakeIds = state.mistakeIds.filter(x => x !== id);
    } else {
        if (!state.mistakeIds.includes(id)) state.mistakeIds.push(id);
        if (!state.roundMistakeIds.includes(id)) state.roundMistakeIds.push(id);
    }
    saveMistakes();
}

function computeMarketRegime(sc) {
    const bars = (sc.tfSeries && sc.tfSeries[sc.tf || 's15'] ? sc.tfSeries[sc.tf || 's15'].candles : sc.candles) || [];
    const pre = Math.min(sc.preCount || 24, bars.length);
    if (pre < 10) return { label: 'Спокойный', ratio: 1.0, cls: 'vol-calm' };
    const ranges = [];
    for (let i = 0; i < pre; i++) ranges.push(Math.max(bars[i][1] - bars[i][2], 1e-9));
    const baseSlice = ranges.slice(0, Math.max(1, pre - 5));
    const recentSlice = ranges.slice(Math.max(0, pre - 5));
    const baseAvg = baseSlice.reduce((a, b) => a + b, 0) / baseSlice.length;
    const recAvg = recentSlice.reduce((a, b) => a + b, 0) / recentSlice.length;
    const ratio = baseAvg > 1e-9 ? recAvg / baseAvg : 1.0;
    const lastRatio = baseAvg > 1e-9 ? ranges[pre - 1] / baseAvg : 1.0;
    if (lastRatio >= 2.4 || ratio >= 1.65) return { label: 'Волатильный', ratio: Math.max(ratio, lastRatio * 0.75), cls: 'vol-high' };
    if (ratio <= 0.70 && (sc.adx || 20) <= 20) return { label: 'Сжатие', ratio, cls: 'vol-low' };
    if ((sc.adx || 20) >= 25) return { label: 'Активный тренд', ratio, cls: 'vol-trend' };
    return { label: 'Спокойный', ratio, cls: 'vol-calm' };
}

function renderSessionsCardMarkup() {
    const now = new Date();
    const utcDay = now.getUTCDay(); // 0 Sun, 6 Sat
    const utcH = now.getUTCHours();
    const isWeekend = utcDay === 0 || utcDay === 6;
    const tzOffMin = -now.getTimezoneOffset();
    const tzSign = tzOffMin >= 0 ? '+' : '−';
    const tzH = Math.floor(Math.abs(tzOffMin) / 60);
    const fmtRange = (uStart, uEnd) => {
        const toLoc = (u) => {
            const m = ((u * 60 + tzOffMin) % 1440 + 1440) % 1440;
            return `${String(Math.floor(m / 60)).padStart(2, '0')}:00`;
        };
        return `${toLoc(uStart)}–${toLoc(uEnd)}`;
    };

    let activeKey = 'asia';
    let liveBadge = 'Азия · спокойный рынок';
    let liveCls = 'badge-purple';
    if (isWeekend) {
        activeKey = 'weekend';
        liveBadge = 'Выходные · FX закрыт (только OTC)';
        liveCls = 'badge-amber';
    } else if (utcH >= 12 && utcH < 17) {
        activeKey = 'overlap';
        liveBadge = 'Сейчас: Лондон + США · пик ликвидности ✓';
        liveCls = 'badge-green';
    } else if (utcH >= 7 && utcH < 12) {
        activeKey = 'london';
        liveBadge = 'Сейчас: Лондон · рабочая сессия ✓';
        liveCls = 'badge-green';
    } else if (utcH >= 17 && utcH < 21) {
        activeKey = 'overlap';
        liveBadge = 'Сейчас: Нью-Йорк · рабочая сессия';
        liveCls = 'badge-green';
    } else if (utcH >= 21) {
        activeKey = 'rollover';
        liveBadge = 'Сейчас: Ролловер · тонкий рынок (осторожно)';
        liveCls = 'badge-amber';
    }

    const tiles = [
        { k: 'asia', name: 'Азия', hours: fmtRange(0, 7), note: 'Спокойный темп, меньше импульсов' },
        { k: 'london', name: 'Лондон', hours: fmtRange(7, 12), note: 'Чистые движения по EUR / GBP' },
        { k: 'overlap', name: 'Лондон + США', hours: fmtRange(12, 21), note: 'Лучшая ликвидность · новости в 15:30' },
        { k: 'rollover', name: 'Ролловер', hours: fmtRange(21, 24), note: 'Тонкий рынок и рваные свечи — пауза' },
    ];

    return `
        <div class="sessions-box">
            <div class="sessions-head">
                <div>
                    <h3>Карта торговых сессий (твоё время UTC${tzSign}${tzH})</h3>
                    <p>Время суток напрямую меняет характер графика: от спокойного канала до тонкого ночного шума.</p>
                </div>
                <span class="badge ${liveCls}">${liveBadge}</span>
            </div>
            <div class="sessions-grid">
                ${tiles.map(t => `
                    <div class="sess-tile ${activeKey === t.k ? 'sess-now' : ''} ${t.k === 'rollover' ? 'sess-warn' : ''}">
                        <div class="sess-top">
                            <strong>${t.name}</strong>
                            <span class="sess-hrs">${t.hours}</span>
                        </div>
                        <p>${t.note}</p>
                    </div>
                `).join('')}
            </div>
        </div>
    `;
}

function recordSkill(skillKey, isRight) {
    if (!skillKey) return;
    if (!state.skills[skillKey]) state.skills[skillKey] = { ok: 0, tot: 0 };
    state.skills[skillKey].tot++;
    if (isRight) state.skills[skillKey].ok++;
    try { localStorage.setItem(SKILLS_KEY, JSON.stringify(state.skills)); } catch (_) {}
}

function saveProgress() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.progress)); }
    catch (_) {}
    renderDoneBadges();
}

function renderDoneBadges() {
    const mods = ['setup', 'structure', 'walls', 'train', 'noise', 'timing', 'exam'];
    mods.forEach(m => {
        const done = Boolean(state.progress[m]);
        const el = document.getElementById(`done-${m}`);
        if (el) el.textContent = done ? '✓' : '';
    });
}

// ==================== SUBTLE TERMINAL SOUND FX ====================
let audioCtx = null;
function playTone(freqs, duration = 0.12, type = 'sine', vol = 0.055) {
    if (!state.sfxOn) return;
    try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        const now = audioCtx.currentTime;
        freqs.forEach((f, idx) => {
            const osc = audioCtx.createOscillator();
            const gain = audioCtx.createGain();
            osc.type = type;
            osc.frequency.setValueAtTime(f, now + idx * 0.07);
            gain.gain.setValueAtTime(vol, now + idx * 0.07);
            gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.07 + duration);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start(now + idx * 0.07);
            osc.stop(now + idx * 0.07 + duration + 0.02);
        });
    } catch (_) {}
}
const sfxClick = () => playTone([540], 0.045, 'triangle', 0.045);
const sfxOrder = () => playTone([440, 660], 0.07, 'sine', 0.055);
const sfxWin = () => playTone([523.25, 659.25, 783.99, 1046.5], 0.14, 'sine', 0.065);
const sfxSkipOk = () => playTone([440, 587.33], 0.12, 'triangle', 0.055);
const sfxLoss = () => playTone([240, 185], 0.16, 'triangle', 0.055);

// ==================== STUDIO AUDIO PLAYER (60 FPS smooth slider, ready for ElevenLabs/real MP3) ====================
function stopActiveAudio() {
    if (state.audioRafId) {
        cancelAnimationFrame(state.audioRafId);
        state.audioRafId = null;
    }
    if (state.activeAudio) {
        try { state.activeAudio.pause(); state.activeAudio.currentTime = 0; } catch (_) {}
        state.activeAudio = null;
    }
}

function fmtSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

const VP_ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="display:block;margin-left:2px"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const VP_ICON_PAUSE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style="display:block"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';

function voicePlayerMarkup(id, label) {
    if (!VOICEOVER_ENABLED) return '';
    return `
        <div class="voice-player" id="${id}">
            <button type="button" class="vp-play" data-role="play" aria-label="Воспроизвести озвучку">${VP_ICON_PLAY}</button>
            <div class="vp-body">
                <div class="vp-meta">
                    <span class="vp-title">${label}</span>
                    <span class="vp-time" data-role="time">0:00 / --:--</span>
                </div>
                <div class="vp-track" data-role="track"><div class="vp-fill" data-role="fill"></div></div>
            </div>
        </div>
    `;
}

function bindVoicePlayer(id, audioUrl) {
    if (!VOICEOVER_ENABLED) return;
    const wrap = document.getElementById(id);
    if (!wrap) return;
    const btn = wrap.querySelector('[data-role="play"]');
    const timeEl = wrap.querySelector('[data-role="time"]');
    const track = wrap.querySelector('[data-role="track"]');
    const fill = wrap.querySelector('[data-role="fill"]');
    const audio = new Audio(`${audioUrl}?v=20261230_v1`);
    audio.preload = 'metadata';

    let rafId = null;
    const stopLoop = () => {
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
        if (state.audioRafId === rafId) state.audioRafId = null;
    };
    const syncUI = () => {
        const dur = audio.duration || 0;
        const cur = audio.currentTime || 0;
        const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
        fill.style.transform = `scaleX(${ratio})`;
        timeEl.textContent = `${fmtSec(cur)} / ${dur > 0 ? fmtSec(dur) : '--:--'}`;
    };
    const startSmoothLoop = () => {
        stopLoop();
        const step = () => {
            if (!wrap.isConnected || audio.paused || audio.ended) { syncUI(); rafId = null; return; }
            syncUI();
            rafId = requestAnimationFrame(step);
            state.audioRafId = rafId;
        };
        rafId = requestAnimationFrame(step);
        state.audioRafId = rafId;
    };
    audio.addEventListener('loadedmetadata', syncUI);
    audio.addEventListener('ended', () => { stopLoop(); btn.innerHTML = VP_ICON_PLAY; fill.style.transform = 'scaleX(1)'; });
    audio.addEventListener('pause', () => { stopLoop(); btn.innerHTML = VP_ICON_PLAY; syncUI(); });
    audio.addEventListener('play', () => { btn.innerHTML = VP_ICON_PAUSE; startSmoothLoop(); });
    btn.onclick = () => {
        if (audio.paused) {
            if (state.activeAudio && state.activeAudio !== audio) stopActiveAudio();
            state.activeAudio = audio;
            audio.play().catch(() => {});
        } else {
            audio.pause();
        }
    };
    track.onclick = (e) => {
        if (!audio.duration) return;
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        audio.currentTime = ratio * audio.duration;
        syncUI();
    };
}

// ==================== INDICATORS MATH (BB 20/2.5, EMA 9, RSI 14, ADX 14) ====================
function computeIndicators(candles) {
    const n = candles.length;
    const closes = candles.map(c => c[3]);
    const ema = [];
    const alpha = 2 / (9 + 1);
    for (let i = 0; i < n; i++) {
        ema.push(i === 0 ? closes[i] : alpha * closes[i] + (1 - alpha) * ema[i - 1]);
    }
    const bbMid = [], bbUp = [], bbDn = [];
    const win = 20;
    const bbDev = 2.5;
    // Pre-compute initial channel width from first ~8 bars so BB never pinches into a cone at bar 0
    const initWin = Math.min(n, 8);
    let initSum = 0;
    for (let j = 0; j < initWin; j++) initSum += closes[j];
    const initMean = initSum / Math.max(1, initWin);
    let initSq = 0;
    for (let j = 0; j < initWin; j++) initSq += (closes[j] - initMean) ** 2;
    const initStd = Math.sqrt(initSq / Math.max(1, initWin));

    for (let i = 0; i < n; i++) {
        const from = Math.max(0, i - win + 1);
        const len = i - from + 1;
        let sum = 0;
        for (let j = from; j <= i; j++) sum += closes[j];
        const mean = sum / len;
        let sq = 0;
        for (let j = from; j <= i; j++) sq += (closes[j] - mean) ** 2;
        const rawStd = Math.sqrt(sq / len);
        // Smoothly blend initial full-channel std into rolling std over the first 6 bars
        const blend = Math.min(1, i / 6);
        const std = initStd * (1 - blend) + rawStd * blend;
        bbMid.push(mean);
        bbUp.push(mean + bbDev * std);
        bbDn.push(mean - bbDev * std);
    }
    // Pre-warm RSI 14 & ADX 14 from initial window so early bars never spike/flatline at ceiling
    const rsi = new Array(n).fill(50);
    const rsiPeriod = 14;
    const warmN = Math.min(n - 1, 8);
    let initG = 0, initL = 0;
    for (let i = 1; i <= warmN; i++) {
        const d = closes[i] - closes[i - 1];
        initG += Math.max(0, d);
        initL += Math.max(0, -d);
    }
    let avgGain = warmN > 0 ? Math.max(initG / warmN, 1e-6) : 1e-5;
    let avgLoss = warmN > 0 ? Math.max(initL / warmN, 1e-6) : 1e-5;
    for (let i = 0; i < n; i++) {
        if (i === 0) {
            const rs0 = avgGain / avgLoss;
            rsi[0] = Math.max(18, Math.min(82, 100 - 100 / (1 + rs0)));
            continue;
        }
        const diff = closes[i] - closes[i - 1];
        const g = Math.max(0, diff);
        const l = Math.max(0, -diff);
        avgGain = (avgGain * (rsiPeriod - 1) + g) / rsiPeriod;
        avgLoss = (avgLoss * (rsiPeriod - 1) + l) / rsiPeriod;
        const rs = avgLoss < 1e-9 ? 99 : avgGain / avgLoss;
        rsi[i] = Math.max(0, Math.min(100, 100 - 100 / (1 + rs)));
    }

    // True Wilder ADX 14 with properly scaled warm-up (prevents false 45+ spikes in flat ranges)
    const adx = new Array(n).fill(20);
    const adxP = 14;
    const trArr = new Array(n).fill(0);
    const pDmArr = new Array(n).fill(0);
    const mDmArr = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
        const [, h, l] = candles[i];
        const [, ph, pl, pc] = candles[i - 1];
        trArr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
        const upMove = h - ph;
        const dnMove = pl - l;
        pDmArr[i] = (upMove > dnMove && upMove > 0) ? upMove : 0;
        mDmArr[i] = (dnMove > upMove && dnMove > 0) ? dnMove : 0;
    }
    const seedN = Math.min(n - 1, adxP);
    let wTr = 0, wPlus = 0, wMinus = 0;
    for (let i = 1; i <= seedN; i++) {
        wTr += trArr[i];
        wPlus += pDmArr[i];
        wMinus += mDmArr[i];
    }
    const seedScale = seedN > 0 ? (adxP / seedN) : 1;
    let smTr = Math.max(wTr * seedScale, 1e-6);
    let smPlus = wPlus * seedScale;
    let smMinus = wMinus * seedScale;
    const pDi0 = (100 * smPlus) / smTr;
    const mDi0 = (100 * smMinus) / smTr;
    let smAdx = (pDi0 + mDi0) > 1e-9 ? (100 * Math.abs(pDi0 - mDi0)) / (pDi0 + mDi0) : 20;
    adx[0] = smAdx;
    for (let i = 1; i < n; i++) {
        smTr = smTr - smTr / adxP + trArr[i];
        smPlus = smPlus - smPlus / adxP + pDmArr[i];
        smMinus = smMinus - smMinus / adxP + mDmArr[i];
        const pDi = smTr > 1e-9 ? (100 * smPlus) / smTr : 0;
        const mDi = smTr > 1e-9 ? (100 * smMinus) / smTr : 0;
        const dx = (pDi + mDi) > 1e-9 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
        smAdx = (smAdx * (adxP - 1) + dx) / adxP;
        adx[i] = Math.max(0, Math.min(100, smAdx));
    }
    return { ema, bbMid, bbUp, bbDn, rsi, adx };
}

const PO_BG_IMG = new Image();
let PO_BG_READY = false;
PO_BG_IMG.onload = () => { PO_BG_READY = true; };
PO_BG_IMG.src = '/img/po-mountains.jpg?v=1';

function drawBrokerMountains(ctx, W, plotT, plotH, padR) {
    const right = W - padR;
    const baseY = plotT + plotH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, plotT, right, plotH);
    ctx.clip();

    if (PO_BG_READY && PO_BG_IMG.naturalWidth > 0) {
        const iw = PO_BG_IMG.naturalWidth;
        const ih = PO_BG_IMG.naturalHeight;
        const scale = Math.max(right / iw, plotH / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        const dx = (right - dw) / 2;
        const dy = plotT + (plotH - dh) / 2;
        ctx.globalAlpha = 0.88;
        ctx.drawImage(PO_BG_IMG, dx, dy, dw, dh);
        ctx.globalAlpha = 1.0;
        ctx.restore();
        return;
    }

    // Subtle alpine mist glow behind the peaks (matches Pocket Option atmosphere)
    const mist = ctx.createRadialGradient(right * 0.52, plotT + plotH * 0.30, 20, right * 0.52, plotT + plotH * 0.45, right * 0.68);
    mist.addColorStop(0, 'rgba(84, 106, 148, 0.22)');
    mist.addColorStop(1, 'rgba(20, 26, 40, 0)');
    ctx.fillStyle = mist;
    ctx.fillRect(0, plotT, right, plotH);

    // 3 detailed jagged alpine mountain silhouettes with Pocket Option peak depth & snow-rim lighting
    const ridges = [
        {
            colorTop: 'rgba(66, 82, 116, 0.42)',
            colorBot: 'rgba(22, 28, 42, 0.05)',
            rim: 'rgba(170, 190, 224, 0.13)',
            pts: [
                [0.00, 0.68], [0.05, 0.58], [0.09, 0.62], [0.14, 0.47], [0.18, 0.52],
                [0.23, 0.38], [0.27, 0.44], [0.31, 0.34], [0.36, 0.46], [0.41, 0.39],
                [0.46, 0.22], [0.50, 0.32], [0.54, 0.25], [0.59, 0.41], [0.64, 0.35],
                [0.70, 0.20], [0.75, 0.33], [0.80, 0.28], [0.86, 0.42], [0.92, 0.34], [1.00, 0.47]
            ]
        },
        {
            colorTop: 'rgba(46, 59, 88, 0.58)',
            colorBot: 'rgba(18, 24, 37, 0.10)',
            rim: 'rgba(155, 175, 210, 0.09)',
            pts: [
                [0.00, 0.76], [0.06, 0.66], [0.12, 0.70], [0.17, 0.56], [0.22, 0.61],
                [0.28, 0.48], [0.34, 0.58], [0.40, 0.44], [0.45, 0.53], [0.51, 0.35],
                [0.57, 0.49], [0.62, 0.41], [0.68, 0.55], [0.74, 0.38], [0.81, 0.51],
                [0.88, 0.44], [0.94, 0.57], [1.00, 0.52]
            ]
        },
        {
            colorTop: 'rgba(30, 39, 60, 0.76)',
            colorBot: 'rgba(16, 21, 33, 0.20)',
            rim: null,
            pts: [
                [0.00, 0.84], [0.08, 0.74], [0.15, 0.79], [0.23, 0.66], [0.31, 0.74],
                [0.39, 0.60], [0.47, 0.71], [0.55, 0.56], [0.63, 0.68], [0.71, 0.59],
                [0.79, 0.72], [0.87, 0.63], [0.95, 0.73], [1.00, 0.69]
            ]
        }
    ];

    for (const r of ridges) {
        ctx.beginPath();
        ctx.moveTo(0, baseY);
        for (const [fx, fy] of r.pts) {
            ctx.lineTo(fx * right, plotT + fy * plotH);
        }
        ctx.lineTo(right, baseY);
        ctx.closePath();
        const g = ctx.createLinearGradient(0, plotT + plotH * 0.2, 0, baseY);
        g.addColorStop(0, r.colorTop);
        g.addColorStop(1, r.colorBot);
        ctx.fillStyle = g;
        ctx.fill();

        if (r.rim) {
            ctx.beginPath();
            for (let i = 0; i < r.pts.length; i++) {
                const [fx, fy] = r.pts[i];
                if (i === 0) ctx.moveTo(fx * right, plotT + fy * plotH);
                else ctx.lineTo(fx * right, plotT + fy * plotH);
            }
            ctx.strokeStyle = r.rim;
            ctx.lineWidth = 1;
            ctx.stroke();
        }
    }

    // Soft atmospheric valley haze at bottom of plot
    const haze = ctx.createLinearGradient(0, baseY - plotH * 0.22, 0, baseY);
    haze.addColorStop(0, 'rgba(16, 21, 32, 0)');
    haze.addColorStop(1, 'rgba(16, 21, 32, 0.55)');
    ctx.fillStyle = haze;
    ctx.fillRect(0, baseY - plotH * 0.22, right, plotH * 0.22);
    ctx.restore();
}

// Deterministic historical lead-in candles to give authentic Pocket Option density (~50+ bars)
// without altering any real scenario candles, entry prices, or outcomes.
function buildLeadInCandles(realCandles, count, seedStr) {
    if (!realCandles || !realCandles.length || count <= 0) return [];
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
        h ^= seedStr.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const rand = () => {
        h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
        return ((h >>> 0) % 10000) / 10000;
    };

    // Match real candle volatility scale
    let avgRange = 0;
    const sampleN = Math.min(12, realCandles.length);
    for (let i = 0; i < sampleN; i++) {
        avgRange += Math.max(realCandles[i][1] - realCandles[i][2], 1e-6);
    }
    avgRange = Math.max(avgRange / sampleN, 1e-5);

    const rev = [];
    let nextOpen = realCandles[0][0];
    let drift = (rand() - 0.5) * avgRange * 0.35;
    for (let k = 0; k < count; k++) {
        // Gentle wave regimes so lead-in looks like real FX market swings
        if (k % 7 === 0) drift = (rand() - 0.5) * avgRange * 0.55;
        const c = nextOpen;
        const body = (rand() - 0.5) * avgRange * 1.15 + drift;
        const o = c - body;
        const hi = Math.max(o, c) + rand() * avgRange * 0.55;
        const lo = Math.min(o, c) - rand() * avgRange * 0.55;
        rev.push([o, hi, lo, c]);
        nextOpen = o;
    }
    rev.reverse();
    return rev;
}

function formatClockTime(unixSec) {
    const d = new Date(unixSec * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function formatClockTimeSec(unixSec) {
    const d = new Date(unixSec * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

// ==================== CALM, REAL-TIME CANDLE PHYSICS ====================
// Builds a calm, organic market path of keyframes for a candle (no frantic high-frequency flickering!)
function buildCalmCandleKeyframes(ohlc, steps) {
    const [o, h, l, c] = ohlc;
    const isBull = c >= o;
    const firstExt = isBull ? l : h;
    const secondExt = isBull ? h : l;
    const pts = [];
    for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        let p;
        if (u <= 0.25) {
            p = o + (firstExt - o) * smoothstep(u / 0.25);
        } else if (u <= 0.78) {
            p = firstExt + (secondExt - firstExt) * smoothstep((u - 0.25) / 0.53);
        } else {
            p = secondExt + (c - secondExt) * smoothstep((u - 0.78) / 0.22);
        }
        // Very gentle, slow breathing (1-2 soft micro-pauses over the whole candle, zero jitter)
        const range = Math.max(h - l, Math.abs(c - o), 1e-6);
        const wave = Math.sin(u * Math.PI * 3) * 0.025 * range * Math.sin(u * Math.PI);
        pts.push(Math.max(l, Math.min(h, p + wave)));
    }
    pts[0] = o;
    pts[steps] = c;
    return pts;
}

function sampleCalmCandle(ohlc, t, keyframes) {
    const [o] = ohlc;
    const clamped = Math.max(0, Math.min(1, t));
    const maxIdx = keyframes.length - 1;
    const pos = clamped * maxIdx;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const p0 = keyframes[idx];
    const p1 = keyframes[Math.min(maxIdx, idx + 1)];
    const price = p0 + (p1 - p0) * smoothstep(frac);

    // Running high & low strictly from visited keyframes so wicks form naturally without teleporting
    let curH = Math.max(o, price);
    let curL = Math.min(o, price);
    for (let i = 0; i <= idx; i++) {
        if (keyframes[i] > curH) curH = keyframes[i];
        if (keyframes[i] < curL) curL = keyframes[i];
    }
    return [o, curH, curL, price];
}

function smoothstep(x) { return x * x * (3 - 2 * x); }

function drawSmoothCurve(ctx, pts) {
    if (pts.length < 2) return;
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
        const xc = (pts[i].x + pts[i + 1].x) / 2;
        const yc = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
}

function drawRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
}

function formatTimeOffset(sec) {
    const sign = sec < 0 ? '-' : (sec > 0 ? '+' : '');
    const a = Math.abs(Math.round(sec));
    const m = Math.floor(a / 60);
    const s = a % 60;
    return `${sign}${m}:${s < 10 ? '0' : ''}${s}`;
}

class PoChartEngine {
    constructor(canvas, scenario, options = {}) {
        this.canvas = canvas;
        this.scenario = scenario;
        this.options = options;
        this.startIdx = 56; // 90 lead-in bars -> ~54 dense Pocket Option candles visible by default, full history scrollable left!
        this.zoomScale = 1.0; // Interactive zoom: 0.65 (zoom out) .. 2.8 (zoom in)
        this.panOffsetBars = 0; // Horizontal pan in bars (>0 = scrolled left into history)
        this._isDragging = false;
        this._dragStartX = 0;
        this._dragStartPan = 0;
        this._touchMode = null; // 'pan' | 'hover' | 'pinch'
        this._touchStartX = 0;
        this._touchStartY = 0;
        this._pinchStartDist = null;
        this._pinchStartZoom = 1.0;
        this._lastStepX = 12;
        this._animReset = false;
        this._floatWrap = null;
        this._jumpBtn = null;
        this._fsBtn = null;
        this.digits = scenario.pair.includes('JPY') ? 3 : 5;
        this.tfKey = options.tf || state.selectedTf || 's15';
        this.tfSec = TF_SECONDS[this.tfKey] || 15;
        this.speedMult = options.speedMult || state.speedMult || 1;
        this.anchorUnixSec = Math.floor(Date.now() / 1000);

        this.mode = 'idle';
        this.choice = null;
        this.stake = options.stake || 2.0;
        this.showHint = Boolean(options.showHint);
        this.layers = Object.assign({ ema: true, bb: true, rsi: true, adx: true }, options.layers || {});
        this.playStartTs = 0;
        this.expiryFired = false;
        this.completeFired = false;
        this.rafId = null;
        this.destroyed = false;

        this.curMinP = null;
        this.curMaxP = null;
        this.hoverPos = null;
        this._onMouseMove = (e) => {
            const r = this.canvas.getBoundingClientRect();
            const mx = e.clientX - r.left;
            const my = e.clientY - r.top;
            if (this._isDragging) {
                const dx = mx - this._dragStartX;
                const barsDelta = dx / Math.max(4, this._lastStepX || 10);
                const maxPan = Math.max(0, (this._maxPanBars || 0));
                this.panOffsetBars = Math.max(0, Math.min(maxPan, this._dragStartPan + barsDelta));
                this.hoverPos = null;
                return;
            }
            this.hoverPos = { x: mx, y: my };
        };
        this._onMouseDown = (e) => {
            // Pan with middle mouse button (wheel click) OR left mouse button drag
            if (e.button === 1 || e.button === 0) {
                if (e.button === 1) e.preventDefault();
                const r = this.canvas.getBoundingClientRect();
                this._isDragging = true;
                this._dragStartX = e.clientX - r.left;
                this._dragStartPan = this.panOffsetBars;
                this.canvas.style.cursor = 'grabbing';
            }
        };
        this._onMouseUp = () => {
            if (this._isDragging) {
                this._isDragging = false;
                this.canvas.style.cursor = 'crosshair';
            }
        };
        this._onTouchStart = (e) => {
            if (!e.touches || !e.touches.length) return;
            if (e.touches.length === 2) {
                e.preventDefault();
                this._touchMode = 'pinch';
                this._pinchStartDist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
                this._pinchStartZoom = this.zoomScale;
                this.hoverPos = null;
            } else if (e.touches.length === 1) {
                this._touchMode = null;
                this._touchStartX = e.touches[0].clientX;
                this._touchStartY = e.touches[0].clientY;
                this._dragStartPan = this.panOffsetBars;
            }
        };
        this._onTouchMove = (e) => {
            if (!e.touches || !e.touches.length) return;
            if (e.touches.length === 2) {
                e.preventDefault();
                const dist = Math.hypot(
                    e.touches[0].clientX - e.touches[1].clientX,
                    e.touches[0].clientY - e.touches[1].clientY
                );
                if (!this._pinchStartDist) {
                    this._pinchStartDist = dist;
                    this._pinchStartZoom = this.zoomScale;
                } else if (this._pinchStartDist > 10) {
                    this.zoomScale = Math.max(0.65, Math.min(2.8, this._pinchStartZoom * (dist / this._pinchStartDist)));
                }
                this.hoverPos = null;
                return;
            }
            const dx = e.touches[0].clientX - this._touchStartX;
            const dy = e.touches[0].clientY - this._touchStartY;
            if (!this._touchMode && (Math.abs(dx) > 7 || Math.abs(dy) > 7)) {
                this._touchMode = Math.abs(dx) >= Math.abs(dy) ? 'pan' : 'scroll';
            }
            if (this._touchMode === 'pan') {
                e.preventDefault();
                const barsDelta = dx / Math.max(4, this._lastStepX || 10);
                const maxPan = Math.max(0, (this._maxPanBars || 0));
                this.panOffsetBars = Math.max(0, Math.min(maxPan, this._dragStartPan + barsDelta));
                this.hoverPos = null;
            } else if (this._touchMode !== 'scroll') {
                const r = this.canvas.getBoundingClientRect();
                this.hoverPos = { x: e.touches[0].clientX - r.left, y: e.touches[0].clientY - r.top };
            }
        };
        this._onTouchEnd = (e) => {
            if (!e.touches || e.touches.length < 2) this._pinchStartDist = null;
            if (!e.touches || e.touches.length === 0) {
                this._touchMode = null;
                this.hoverPos = null;
            }
        };
        this._onWheel = (e) => {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.12 : (1 / 1.12);
            this.zoomScale = Math.max(0.65, Math.min(2.8, this.zoomScale * factor));
        };
        this._onDblClick = () => {
            this._animReset = true;
        };
        this._onKeyDown = (e) => {
            if (e.key === 'Escape') {
                const frame = this.canvas && this.canvas.closest('.chart-frame');
                if (frame && frame.classList.contains('is-fullscreen')) {
                    frame.classList.remove('is-fullscreen');
                    this._syncFsIcon(false);
                }
            }
        };
        this._onFsChange = () => {
            const frame = this.canvas && this.canvas.closest('.chart-frame');
            const active = Boolean(document.fullscreenElement && frame && document.fullscreenElement === frame);
            if (frame && !active) frame.classList.remove('is-fullscreen');
            this._syncFsIcon(active || (frame && frame.classList.contains('is-fullscreen')));
        };
        this._onMouseLeave = () => {
            this.hoverPos = null;
            this._isDragging = false;
            this.canvas.style.cursor = 'crosshair';
        };
        this.canvas.addEventListener('mousemove', this._onMouseMove);
        this.canvas.addEventListener('mousedown', this._onMouseDown);
        window.addEventListener('mouseup', this._onMouseUp);
        window.addEventListener('keydown', this._onKeyDown);
        document.addEventListener('fullscreenchange', this._onFsChange);
        this.canvas.addEventListener('mouseleave', this._onMouseLeave);
        this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
        this.canvas.addEventListener('dblclick', this._onDblClick);
        this.canvas.addEventListener('touchstart', this._onTouchStart, { passive: false });
        this.canvas.addEventListener('touchmove', this._onTouchMove, { passive: false });
        this.canvas.addEventListener('touchend', this._onTouchEnd, { passive: true });

        this._mountFloatingControls();
        this.loadSeriesForTf(this.tfKey);
        this.start();
    }

    _syncFsIcon(isFs) {
        if (!this._fsBtn) return;
        this._fsBtn.title = isFs ? 'Выйти из полноэкранного режима' : 'График на весь экран';
        this._fsBtn.innerHTML = isFs
            ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
            : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
    }

    _mountFloatingControls() {
        const frame = this.canvas && this.canvas.closest('.chart-frame');
        if (!frame) return;
        frame.querySelectorAll('.chart-float-controls').forEach(el => el.remove());
        const tfBar = frame.querySelector('.tf-bar');
        const wrap = document.createElement('span');
        wrap.className = 'chart-float-controls';

        const sep = document.createElement('span');
        sep.className = 'tf-sep';
        sep.setAttribute('aria-hidden', 'true');

        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'chart-float-btn chart-jump-btn';
        jumpBtn.title = 'Вернуться к текущей свече (1.0x)';
        jumpBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>';
        jumpBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._animReset = true;
        });

        const fsBtn = document.createElement('button');
        fsBtn.type = 'button';
        fsBtn.className = 'chart-float-btn chart-fs-btn';
        fsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const isFs = frame.classList.contains('is-fullscreen') || document.fullscreenElement === frame;
            if (isFs) {
                frame.classList.remove('is-fullscreen');
                if (document.fullscreenElement === frame && document.exitFullscreen) {
                    document.exitFullscreen().catch(() => {});
                }
                this._syncFsIcon(false);
            } else {
                frame.classList.add('is-fullscreen');
                if (frame.requestFullscreen) {
                    frame.requestFullscreen().catch(() => {});
                }
                this._syncFsIcon(true);
            }
        });

        if (tfBar) {
            wrap.appendChild(sep);
            wrap.appendChild(jumpBtn);
            wrap.appendChild(fsBtn);
            tfBar.appendChild(wrap);
        } else {
            wrap.appendChild(jumpBtn);
            wrap.appendChild(fsBtn);
            frame.appendChild(wrap);
        }
        this._floatWrap = wrap;
        this._jumpBtn = jumpBtn;
        this._fsBtn = fsBtn;
        this._syncFsIcon(false);
    }

    loadSeriesForTf(tfKey) {
        const series = this.scenario.tfSeries && this.scenario.tfSeries[tfKey];
        let baseCandles, basePreCount;
        if (series && series.candles && series.candles.length) {
            baseCandles = series.candles;
            basePreCount = series.preCount;
        } else {
            baseCandles = this.scenario.candles;
            basePreCount = this.scenario.preCount;
        }
        const leadCount = 90;
        const leadIn = buildLeadInCandles(baseCandles, leadCount, `${this.scenario.id || this.scenario.pair}_${tfKey}`);
        this.allCandles = leadIn.concat(baseCandles);
        this.preCount = basePreCount + leadCount;
        this.tfKey = tfKey;
        this.tfSec = TF_SECONDS[tfKey] || 15;
        this.postKeyframes = [];
        for (let k = this.preCount; k < this.allCandles.length; k++) {
            this.postKeyframes.push(buildCalmCandleKeyframes(this.allCandles[k], 14));
        }
    }

    getExpiryClosePrice() {
        return this.allCandles[this.preCount][3];
    }

    setHint(flag) {
        this.showHint = Boolean(flag);
    }

    setLayers(layers) {
        this.layers = Object.assign({}, this.layers, layers || {});
    }

    setSpeed(mult) {
        if (mult === this.speedMult) return;
        if (this.mode === 'playing') {
            const elapsedReal = (performance.now() - this.playStartTs) / 1000;
            const simElapsed = elapsedReal * this.speedMult;
            this.speedMult = mult;
            this.playStartTs = performance.now() - (simElapsed / this.speedMult) * 1000;
        } else {
            this.speedMult = mult;
        }
    }

    setTimeframe(tfKey) {
        if (tfKey === this.tfKey) return;
        this.loadSeriesForTf(tfKey);
        if (this.mode === 'playing') {
            // Restart playback cleanly on the new real timeframe candles
            this.playStartTs = performance.now();
            this.expiryFired = false;
            this.completeFired = false;
        }
    }

    start() {
        const tick = (ts) => {
            if (this.destroyed) return;
            this.render(ts);
            this.rafId = requestAnimationFrame(tick);
        };
        this.rafId = requestAnimationFrame(tick);
    }

    destroy() {
        this.destroyed = true;
        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.rafId = null;
        if (this.canvas) {
            this.canvas.removeEventListener('mousemove', this._onMouseMove);
            this.canvas.removeEventListener('mousedown', this._onMouseDown);
            window.removeEventListener('mouseup', this._onMouseUp);
            window.removeEventListener('keydown', this._onKeyDown);
            document.removeEventListener('fullscreenchange', this._onFsChange);
            this.canvas.removeEventListener('mouseleave', this._onMouseLeave);
            this.canvas.removeEventListener('wheel', this._onWheel);
            this.canvas.removeEventListener('dblclick', this._onDblClick);
            this.canvas.removeEventListener('touchstart', this._onTouchStart);
            this.canvas.removeEventListener('touchmove', this._onTouchMove);
            this.canvas.removeEventListener('touchend', this._onTouchEnd);
        }
        if (this._floatWrap && this._floatWrap.parentNode) {
            this._floatWrap.parentNode.removeChild(this._floatWrap);
        }
    }

    triggerPlay(choice) {
        this.choice = choice;
        this.mode = 'playing';
        this.playStartTs = performance.now();
        this.expiryFired = false;
        this.completeFired = false;
    }

    buildLiveSeries(ts) {
        const pre = this.allCandles.slice(0, this.preCount).map(c => [...c]);

        if (this.mode === 'idle') {
            // Very gentle, calm breathing on the latest price (zero flickering)
            const last = pre[pre.length - 1];
            const range = Math.max(last[1] - last[2], 1e-5);
            const micro = Math.sin(ts * 0.0018) * 0.014 * range;
            const liveC = Math.max(last[2], Math.min(last[1], last[3] + micro));
            pre[pre.length - 1] = [last[0], Math.max(last[1], liveC), Math.min(last[2], liveC), liveC];
            return { candles: pre, expiryFrac: 0, expiryDone: false, remSec: this.tfSec };
        }

        const elapsedReal = (ts - this.playStartTs) / 1000;
        const elapsed = elapsedReal * this.speedMult;
        const barSec = this.tfSec; // Honest 1:1 candle duration (or 3x when accelerated)
        const postCount = this.allCandles.length - this.preCount;

        if (this.options.loopDemo) {
            const demoBars = Math.min(2, postCount);
            const totalDur = demoBars * barSec + 2.5 * this.speedMult;
            const cycle = elapsed % totalDur;
            return this.evalPostProgress(pre, cycle, barSec, demoBars, false);
        }

        const res = this.evalPostProgress(pre, elapsed, barSec, postCount, true);
        if (res.expiryDone && !this.expiryFired) {
            this.expiryFired = true;
            if (this.options.onExpiryDone) this.options.onExpiryDone();
        }
        if (res.allDone && !this.completeFired) {
            this.completeFired = true;
            this.mode = 'done';
            if (this.options.onComplete) this.options.onComplete();
        }
        return res;
    }

    evalPostProgress(pre, elapsed, barSec, postCount, fireDone) {
        const out = pre;
        const expiryFrac = Math.min(1, elapsed / barSec);
        const expiryDone = elapsed >= barSec;
        const remSec = Math.max(0, Math.ceil(barSec - elapsed));

        for (let k = 0; k < postCount; k++) {
            const startT = k * barSec;
            const endT = (k + 1) * barSec;
            const target = this.allCandles[this.preCount + k];
            if (elapsed >= endT) {
                out.push([...target]);
            } else {
                const frac = Math.max(0, (elapsed - startT) / barSec);
                out.push(sampleCalmCandle(target, frac, this.postKeyframes[k]));
                return { candles: out, expiryFrac, expiryDone, remSec, allDone: false };
            }
        }
        return { candles: out, expiryFrac: 1, expiryDone: true, remSec: 0, allDone: fireDone };
    }

    render(ts) {
        const canvas = this.canvas;
        if (!canvas || !canvas.isConnected) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 40) return;

        // True 1080p+ HiDPI supersampling (minimum 2x even on 1x monitors, up to 3x on Retina/mobile)
        const dpr = Math.max(2, Math.min(window.devicePixelRatio || 1, 3));
        const W = Math.floor(rect.width);
        const H = Math.floor(rect.height);
        if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
            canvas.width = Math.round(W * dpr);
            canvas.height = Math.round(H * dpr);
        }
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        // Smooth spring return to live candle & 1.0x zoom when user clicks → or double-clicks
        if (this._animReset) {
            this.panOffsetBars *= 0.78;
            this.zoomScale += (1.0 - this.zoomScale) * 0.22;
            if (Math.abs(this.panOffsetBars) < 0.08 && Math.abs(this.zoomScale - 1.0) < 0.01) {
                this.panOffsetBars = 0;
                this.zoomScale = 1.0;
                this._animReset = false;
            }
        }
        if (this._jumpBtn) {
            const away = Math.abs(this.zoomScale - 1.0) > 0.04 || this.panOffsetBars > 0.5;
            this._jumpBtn.classList.toggle('visible', away);
        }

        const { candles, expiryDone, remSec } = this.buildLiveSeries(ts);
        const inds = computeIndicators(candles);
        const maxBars = this.options.loopDemo ? (this.preCount + 2) : this.allCandles.length;
        // Apply interactive zoom + horizontal pan (middle-click/left drag on desktop, 1-finger swipe on mobile)
        const baseVisible = Math.max(24, maxBars - this.startIdx);
        const zoomedVisible = Math.max(14, Math.min(maxBars - 10, Math.round(baseVisible / this.zoomScale)));
        const maxPanBars = Math.max(0, maxBars - zoomedVisible - 10);
        this._maxPanBars = maxPanBars;
        this.panOffsetBars = Math.max(0, Math.min(maxPanBars, this.panOffsetBars));
        const panInt = Math.round(this.panOffsetBars);
        const startIdx = Math.max(10, maxBars - zoomedVisible - panInt);
        const endIdx = Math.min(candles.length, startIdx + zoomedVisible + Math.ceil(zoomedVisible * 0.30));
        this._effStartIdx = startIdx;
        // Authentic Pocket Option wide right-side future breathing room (~26% of chart width when at live edge)
        const futureSlots = Math.max(6.0, zoomedVisible * 0.26);
        const totalSlots = zoomedVisible + futureSlots;

        const showBb = this.layers.bb !== false;
        const showEma = this.layers.ema !== false;
        const showRsi = this.layers.rsi !== false;

        // Smooth Y-axis bounds
        let targetMin = Infinity, targetMax = -Infinity;
        for (let i = startIdx; i < endIdx; i++) {
            const c = candles[i];
            targetMin = Math.min(targetMin, c[2]);
            targetMax = Math.max(targetMax, c[1]);
            if (showBb) {
                targetMin = Math.min(targetMin, inds.bbDn[i]);
                targetMax = Math.max(targetMax, inds.bbUp[i]);
            }
        }
        const sc = this.scenario;
        if (sc.levelPrice && (this.mode !== 'idle' || this.showHint || this.options.loopDemo)) {
            targetMin = Math.min(targetMin, sc.levelPrice);
            targetMax = Math.max(targetMax, sc.levelPrice);
        }
        if (sc.userEntryPrice) {
            targetMin = Math.min(targetMin, sc.userEntryPrice);
            targetMax = Math.max(targetMax, sc.userEntryPrice);
        }
        const padP = Math.max((targetMax - targetMin) * 0.16, 1e-5);
        targetMin -= padP;
        targetMax += padP;

        if (this.curMinP === null) {
            this.curMinP = targetMin;
            this.curMaxP = targetMax;
        } else {
            this.curMinP += (targetMin - this.curMinP) * 0.08;
            this.curMaxP += (targetMax - this.curMaxP) * 0.08;
        }
        const minP = this.curMinP;
        const maxP = this.curMaxP;

        const padL = 10, padR = 74, padT = 32, padB = 22;
        const showAdx = this.layers.adx !== false && H >= 240;
        const rsiH = showRsi ? (showAdx ? (H >= 340 ? 54 : 40) : (H >= 280 ? 58 : 48)) : 0;
        const adxH = showAdx ? (H >= 340 ? 50 : 38) : 0;
        const gapH = H >= 340 ? 8 : 6;
        const subTotalH = (showRsi ? rsiH + gapH : 0) + (showAdx ? adxH + gapH : 0);
        const plotW = W - padL - padR;
        const plotH = H - padT - padB - subTotalH;
        const rsiTop = padT + plotH + gapH;
        const adxTop = showRsi ? (rsiTop + rsiH + gapH) : (padT + plotH + gapH);
        const toY = p => padT + ((maxP - p) / (maxP - minP)) * plotH;
        // Reserve top 13px of each sub-pane for the indicator title so curves never cross RSI 14 / ADX 14 text
        const toRsiY = v => (rsiTop + 13) + ((100 - Math.max(0, Math.min(100, v))) / 100) * (rsiH - 15);
        const toAdxY = v => (adxTop + 13) + ((60 - Math.max(5, Math.min(60, v))) / 55) * (adxH - 15);
        const stepX = plotW / totalSlots;
        this._lastStepX = stepX;
        const toX = idx => padL + (idx - startIdx + 0.5) * stepX;

        // 1. Pocket Option deep charcoal-slate background + misty mountain silhouette
        const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
        bgGrad.addColorStop(0, '#1b2232');
        bgGrad.addColorStop(0.65, '#161c2a');
        bgGrad.addColorStop(1, '#121723');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);

        drawBrokerMountains(ctx, W, 0, padT + plotH, padR);

        // Top-left authentic Pocket Option broker HUD (pair pill + live UTC clock + inline BB tag)
        ctx.save();
        drawRoundedRect(ctx, padL, 7, 118, 22, 6);
        ctx.fillStyle = 'rgba(28, 36, 54, 0.88)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
        ctx.lineWidth = 1;
        ctx.stroke();
        // Dual currency flag dots
        ctx.beginPath(); ctx.arc(padL + 11, 18, 4.2, 0, Math.PI * 2); ctx.fillStyle = '#2563eb'; ctx.fill();
        ctx.beginPath(); ctx.arc(padL + 18, 18, 4.2, 0, Math.PI * 2); ctx.fillStyle = '#ef4444'; ctx.fill();
        ctx.fillStyle = '#f1f5f9';
        ctx.font = '700 10.5px "Inter", sans-serif';
        ctx.fillText(sc.pair, padL + 27, 21.5);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '700 9px "JetBrains Mono", monospace';
        ctx.fillText(this.tfKey.toUpperCase(), padL + 90, 21.5);

        // Live broker clock & indicator tag underneath
        const nowSec = Math.floor(Date.now() / 1000);
        const tzH = -Math.round(new Date().getTimezoneOffset() / 60);
        const tzStr = `UTC${tzH >= 0 ? '+' : ''}${tzH}`;
        ctx.fillStyle = 'rgba(148, 163, 184, 0.68)';
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.fillText(`${formatClockTimeSec(nowSec)} ${tzStr}`, padL + 2, 41);
        const layerParts = [];
        if (showBb) layerParts.push('Bollinger 20/2.5');
        if (showEma) layerParts.push('EMA 9');
        const layerLabel = layerParts.length ? layerParts.join(' · ') : 'Чистые свечи (Price Action)';
        ctx.fillStyle = 'rgba(163, 230, 53, 0.65)';
        ctx.font = '600 9px "Inter", sans-serif';
        ctx.fillText(layerLabel, padL + 2, 53);
        ctx.restore();

        // Precompute live price Y from the actual live candle so panning left keeps the true live price line
        const lastBar = candles[candles.length - 1];
        const livePrice = lastBar[3];
        const liveX = toX(candles.length - 1);
        const liveY = toY(livePrice);

        // 2. Crisp razor-thin 1px broker grid & right price scale (anti-overlap)
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
        ctx.lineWidth = 1;
        const gridSteps = 5;
        for (let g = 0; g <= gridSteps; g++) {
            const y = Math.round(padT + (plotH * g) / gridSteps) + 0.5;
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W - padR, y); ctx.stroke();
            if (Math.abs(y - liveY) > 15) {
                const pVal = maxP - ((maxP - minP) * g) / gridSteps;
                ctx.fillStyle = '#738299';
                ctx.font = '10px "JetBrains Mono", monospace';
                ctx.fillText(pVal.toFixed(this.digits), W - padR + 7, y + 3.5);
            }
        }

        // Right price axis separator
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
        ctx.beginPath(); ctx.moveTo(W - padR + 0.5, 0); ctx.lineTo(W - padR + 0.5, H - padB); ctx.stroke();

        // Dynamic vertical grid & real broker clock timestamps along bottom
        ctx.fillStyle = '#64748b';
        ctx.font = '9.5px "JetBrains Mono", monospace';
        const stepSlots = Math.max(4, Math.round(totalSlots / 6));
        for (let idx = startIdx + 2; idx < startIdx + totalSlots - 1; idx += stepSlots) {
            const x = Math.round(toX(idx)) + 0.5;
            if (x > padL + 16 && x < W - padR - 24) {
                ctx.strokeStyle = 'rgba(255, 255, 255, 0.035)';
                ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - padB); ctx.stroke();
                const barUnix = this.anchorUnixSec + (idx - this.preCount) * this.tfSec;
                ctx.fillText(formatClockTime(barUnix), x - 14, H - 5);
            }
        }

        // 3. Authentic Pocket Option Bollinger Bands (olive cloud) & crisp teal EMA 9 — flush to left edge x=0
        const upPts = [], dnPts = [], emaPts = [];
        if (endIdx > startIdx) {
            upPts.push({ x: 0, y: toY(inds.bbUp[startIdx]) });
            dnPts.push({ x: 0, y: toY(inds.bbDn[startIdx]) });
            emaPts.push({ x: 0, y: toY(inds.ema[startIdx]) });
        }
        for (let i = startIdx; i < endIdx; i++) {
            const x = toX(i);
            upPts.push({ x, y: toY(inds.bbUp[i]) });
            dnPts.push({ x, y: toY(inds.bbDn[i]) });
            emaPts.push({ x, y: toY(inds.ema[i]) });
        }

        if (upPts.length >= 2) {
            if (showBb) {
                // Authentic Pocket Option sharp angular Bollinger Bands cloud & polylines
                ctx.beginPath();
                ctx.moveTo(upPts[0].x, upPts[0].y);
                for (let i = 1; i < upPts.length; i++) ctx.lineTo(upPts[i].x, upPts[i].y);
                for (let i = dnPts.length - 1; i >= 0; i--) ctx.lineTo(dnPts[i].x, dnPts[i].y);
                ctx.closePath();
                ctx.fillStyle = 'rgba(64, 120, 52, 0.28)';
                ctx.fill();

                ctx.beginPath();
                ctx.moveTo(upPts[0].x, upPts[0].y);
                for (let i = 1; i < upPts.length; i++) ctx.lineTo(upPts[i].x, upPts[i].y);
                ctx.strokeStyle = 'rgba(138, 184, 70, 0.80)';
                ctx.lineWidth = 1.15;
                ctx.stroke();

                ctx.beginPath();
                ctx.moveTo(dnPts[0].x, dnPts[0].y);
                for (let i = 1; i < dnPts.length; i++) ctx.lineTo(dnPts[i].x, dnPts[i].y);
                ctx.strokeStyle = 'rgba(168, 164, 68, 0.72)';
                ctx.lineWidth = 1.15;
                ctx.stroke();
            }

            if (showEma) {
                ctx.beginPath();
                ctx.moveTo(emaPts[0].x, emaPts[0].y);
                for (let i = 1; i < emaPts.length; i++) ctx.lineTo(emaPts[i].x, emaPts[i].y);
                ctx.strokeStyle = 'rgba(52, 211, 195, 0.88)';
                ctx.lineWidth = 1.2;
                ctx.stroke();
            }
        }

        // 4. Clean Wall (Ceiling / Floor) zone — tag placed in open right future space (NEVER overlaps candles!)
        if (sc.levelPrice && (this.mode !== 'idle' || this.showHint || this.options.loopDemo)) {
            const ly = Math.round(toY(sc.levelPrice)) + 0.5;
            const isCeil = sc.levelType === 'ceiling';
            ctx.fillStyle = isCeil ? 'rgba(239, 68, 68, 0.08)' : 'rgba(34, 197, 94, 0.08)';
            ctx.fillRect(0, ly - 4, W - padR, 8);

            ctx.save();
            ctx.setLineDash([5, 4]);
            ctx.strokeStyle = isCeil ? 'rgba(248, 113, 113, 0.72)' : 'rgba(74, 222, 128, 0.72)';
            ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(W - padR, ly); ctx.stroke();
            ctx.restore();

            const txt = isCeil ? 'ПОТОЛОК · СТЕНА' : 'ПОЛ · СТЕНА';
            ctx.font = '700 9px "Inter", sans-serif';
            const tw = ctx.measureText(txt).width + 12;
            const tx = W - padR - tw - 6;
            const ty = isCeil ? Math.max(padT + 2, ly - 20) : Math.min(padT + plotH - 18, ly + 5);
            drawRoundedRect(ctx, tx, ty, tw, 15, 4);
            ctx.fillStyle = isCeil ? 'rgba(185, 28, 28, 0.86)' : 'rgba(21, 128, 61, 0.86)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(txt, tx + 6, ty + 10.5);
        }

        // 5. Broker Expiry vertical line with white flag icon & «Время закрытия»
        const expX = Math.round(padL + (this.preCount - startIdx + 1) * stepX) + 0.5;
        if (expX < W - padR - 10) {
            ctx.save();
            ctx.strokeStyle = this.mode === 'playing' && !expiryDone
                ? 'rgba(251, 191, 36, 0.65)'
                : 'rgba(148, 163, 184, 0.28)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(expX, 16); ctx.lineTo(expX, padT + plotH); ctx.stroke();
            ctx.restore();

            // Crisp miniature flag icon at top of expiry line
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? '#fbbf24' : '#cbd5e1';
            ctx.fillRect(expX - 0.5, 6, 1.5, 11);
            ctx.fillRect(expX + 1, 6, 8, 6);

            const mm = Math.floor(remSec / 60);
            const ss = remSec % 60;
            const cdTxt = `${mm < 10 ? '0' : ''}${mm}:${ss < 10 ? '0' : ''}${ss}`;
            ctx.font = '600 9px "Inter", sans-serif';
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? '#fbbf24' : 'rgba(148, 163, 184, 0.72)';
            ctx.fillText('Время закрытия', expX + 12, 13);
            ctx.font = '700 9.5px "JetBrains Mono", monospace';
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? '#fde68a' : '#94a3b8';
            ctx.fillText(this.mode === 'playing' ? cdTxt : formatClockTimeSec(this.anchorUnixSec + this.tfSec), expX + 12, 24);
        }

        // 6. Tight, high-density Pocket Option candlesticks (minimal 1-2px inter-candle gap, ~86% fill!)
        const candleW = Math.max(4, Math.min(22, Math.round(stepX * 0.86)));
        let hiIdx = startIdx, loIdx = startIdx;
        for (let i = startIdx; i < endIdx; i++) {
            const [o, h, l, c] = candles[i];
            if (h > candles[hiIdx][1]) hiIdx = i;
            if (l < candles[loIdx][2]) loIdx = i;
            const x = Math.round(toX(i)) + 0.5;
            if (x - candleW / 2 > W - padR - 1) continue;
            const isUp = c >= o;
            const yH = Math.round(toY(h));
            const yL = Math.round(toY(l));
            const yTop = Math.round(toY(Math.max(o, c)));
            const yBot = Math.round(toY(Math.min(o, c)));
            const bodyH = Math.max(1.5, yBot - yTop);

            const col = isUp ? '#42c836' : '#ea431f';
            const wickCol = isUp ? '#52db46' : '#f55836';
            ctx.strokeStyle = wickCol;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, yH);
            ctx.lineTo(x, yL);
            ctx.stroke();

            ctx.fillStyle = col;
            ctx.fillRect(Math.round(x - candleW / 2), yTop, candleW, bodyH);
        }

        // Hide local hi/lo price text when swing ХАЙ/ЛОЙ labels are active so labels never collide
        const hasSwingCallout = (this.showHint || (this.mode !== 'idle' && expiryDone)) && (sc.tag === 'trend_up' || sc.tag === 'trend_down');
        if (!hasSwingCallout) {
            ctx.font = '600 9px "JetBrains Mono", monospace';
            const hiVal = candles[hiIdx][1], loVal = candles[loIdx][2];
            const hiX = toX(hiIdx), hiY = toY(hiVal);
            const loX = toX(loIdx), loY = toY(loVal);
            ctx.fillStyle = 'rgba(148, 163, 184, 0.62)';
            ctx.fillText(hiVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 46, hiX - 18)), Math.max(padT + 10, hiY - 5));
            ctx.fillText(loVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 46, loX - 18)), Math.min(padT + plotH - 4, loY + 11));
        }

        // 7. Entry lines & Live Trade Badge
        const sigX = padL + (this.preCount - startIdx) * stepX;

        const botY = toY(sc.botEntryPrice);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(139, 92, 246, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(sigX - stepX * 0.5, botY); ctx.lineTo(W - padR, botY); ctx.stroke();
        ctx.restore();

        const hasShift = Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7;
        const entryPx = sc.userEntryPrice;
        const entryY = toY(entryPx);

        if (hasShift) {
            const isBetter = sc.botDir === 'BUY' ? entryPx < sc.botEntryPrice : entryPx > sc.botEntryPrice;
            ctx.strokeStyle = isBetter ? '#38bdf8' : '#fbbf24';
            ctx.lineWidth = 1.4;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            // Place +2s badge cleanly to the right of the expiry line (never collides with $0/+$3.68 pill)
            const lbl = isBetter ? 'ВХОД +2с · ОТКАТ' : 'ВХОД +2с · ПОЗДНО';
            ctx.font = '700 8.5px "Inter", sans-serif';
            const lw = ctx.measureText(lbl).width + 10;
            const lx = Math.max(padL + 6, Math.min(W - padR - lw - 4, expX + 8));
            const lyTag = Math.max(padT + 4, Math.min(padT + plotH - 18, entryY - 19));
            drawRoundedRect(ctx, lx, lyTag, lw, 15, 4);
            ctx.fillStyle = isBetter ? 'rgba(2, 132, 199, 0.90)' : 'rgba(217, 119, 6, 0.90)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(lbl, lx + 5, lyTag + 10.5);
        }

        const activeChoice = this.options.loopDemo ? this.options.demoChoice : this.choice;
        let inTradeWinning = null;
        if (this.mode !== 'idle' && (activeChoice === 'BUY' || activeChoice === 'PUT')) {
            const evalPx = expiryDone ? this.allCandles[this.preCount][3] : livePrice;
            const winning = activeChoice === 'BUY' ? evalPx > entryPx : evalPx < entryPx;
            inTradeWinning = winning;
            const badgeColor = winning ? '#22c55e' : '#f04438';

            // Pocket Option signature translucent profit zone (above entry for BUY, below entry for PUT)
            const zoneW = Math.max(12, Math.min(W - padR, expX) - sigX);
            if (activeChoice === 'BUY') {
                const zGrad = ctx.createLinearGradient(0, entryY, 0, padT);
                zGrad.addColorStop(0, 'rgba(34, 197, 94, 0.13)');
                zGrad.addColorStop(1, 'rgba(34, 197, 94, 0.01)');
                ctx.fillStyle = zGrad;
                ctx.fillRect(sigX, padT, zoneW, Math.max(0, entryY - padT));
            } else {
                const zGrad = ctx.createLinearGradient(0, entryY, 0, padT + plotH);
                zGrad.addColorStop(0, 'rgba(240, 68, 56, 0.13)');
                zGrad.addColorStop(1, 'rgba(240, 68, 56, 0.01)');
                ctx.fillStyle = zGrad;
                ctx.fillRect(sigX, entryY, zoneW, Math.max(0, padT + plotH - entryY));
            }

            ctx.strokeStyle = winning ? 'rgba(34, 197, 94, 0.85)' : 'rgba(240, 68, 56, 0.85)';
            ctx.lineWidth = 1.25;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            ctx.beginPath();
            ctx.arc(sigX, entryY, 4, 0, Math.PI * 2);
            ctx.fillStyle = activeChoice === 'BUY' ? '#22c55e' : '#f04438';
            ctx.fill();
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 1.4;
            ctx.stroke();

            const payoutAmt = (this.stake * (1 + sc.payout / 100)).toFixed(2);
            const badgeTxt = winning ? `+$${payoutAmt}` : `$0`;
            ctx.font = '700 10.5px "JetBrains Mono", monospace';
            const bw = ctx.measureText(badgeTxt).width + 14;
            const bx = Math.max(padL + 6, Math.min(W - padR - bw - 6, sigX - bw / 2));
            const by = Math.max(padT + 4, entryY - 30);
            drawRoundedRect(ctx, bx, by, bw, 19, 9);
            ctx.fillStyle = '#101520';
            ctx.fill();
            ctx.strokeStyle = badgeColor;
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.fillStyle = winning ? '#4ade80' : '#ff6b5b';
            ctx.fillText(badgeTxt, bx + 7, by + 13);

            if (expiryDone) {
                const expBarX = toX(this.preCount);
                const closeY = toY(evalPx);
                const topZ = Math.min(entryY, closeY);
                const hZ = Math.max(3, Math.abs(closeY - entryY));
                ctx.fillStyle = winning ? 'rgba(34, 197, 94, 0.16)' : 'rgba(240, 68, 56, 0.16)';
                ctx.fillRect(expBarX - candleW * 0.9, topZ, candleW * 1.8, hZ);
                ctx.beginPath();
                ctx.arc(expBarX, closeY, 4, 0, Math.PI * 2);
                ctx.fillStyle = winning ? '#22c55e' : '#f04438';
                ctx.fill();
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 1.5;
                ctx.stroke();
            }
        }

        // 7b. X-Ray visual hints (when Hint toggled or after outcome)
        if (this.showHint || (this.mode !== 'idle' && expiryDone)) {
            this.drawVisualCallouts(ctx, candles, inds, toX, toY, padL, padT, plotW, plotH, W, padR, stepX);
        }

        // 8. Pocket Option live price hairline, pulsing dot, inline candle timer, and crisp blue price pill
        const lyRound = Math.round(liveY) + 0.5;
        ctx.strokeStyle = 'rgba(59, 130, 246, 0.52)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, lyRound); ctx.lineTo(W - padR, lyRound); ctx.stroke();

        if (liveX >= 0 && liveX < W - padR) {
            const pulse = 0.5 + 0.5 * Math.sin(ts * 0.004);
            ctx.beginPath();
            ctx.arc(liveX, liveY, 3.5 + pulse * 3.5, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(59, 130, 246, ${0.26 - pulse * 0.16})`;
            ctx.fill();
            ctx.beginPath();
            ctx.arc(liveX, liveY, 2.4, 0, Math.PI * 2);
            ctx.fillStyle = '#fff';
            ctx.fill();
        }

        // Inline candle timer right next to current price (like Pocket Option's "S15 / 00:14")
        if (liveX + 46 < W - padR) {
            const mmC = Math.floor(remSec / 60);
            const ssC = remSec % 60;
            const tStr = `${mmC < 10 ? '0' : ''}${mmC}:${ssC < 10 ? '0' : ''}${ssC}`;
            ctx.font = '600 9px "JetBrains Mono", monospace';
            ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
            ctx.fillText(this.tfKey.toUpperCase(), liveX + 10, lyRound - 3);
            ctx.fillStyle = 'rgba(203, 213, 225, 0.85)';
            ctx.fillText(tStr, liveX + 10, lyRound + 10);
        }

        drawRoundedRect(ctx, W - padR + 2, liveY - 9, padR - 4, 18, 3);
        ctx.fillStyle = inTradeWinning === true ? '#16a34a' : (inTradeWinning === false ? '#dc2626' : '#3b82f6');
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.fillText(livePrice.toFixed(this.digits), W - padR + 6, liveY + 3.5);

        // 8b. Interactive broker crosshair on hover
        if (this.hoverPos && this.hoverPos.x > 0 && this.hoverPos.x < W - padR && this.hoverPos.y > padT && this.hoverPos.y < padT + plotH) {
            const hx = Math.round(this.hoverPos.x) + 0.5;
            const hy = Math.round(this.hoverPos.y) + 0.5;
            ctx.save();
            ctx.setLineDash([3, 3]);
            ctx.strokeStyle = 'rgba(203, 213, 225, 0.28)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(0, hy); ctx.lineTo(W - padR, hy); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, H - padB); ctx.stroke();
            ctx.restore();

            const hovPrice = maxP - ((hy - padT) / plotH) * (maxP - minP);
            drawRoundedRect(ctx, W - padR + 2, hy - 8.5, padR - 4, 17, 3);
            ctx.fillStyle = '#334155';
            ctx.fill();
            ctx.fillStyle = '#f8fafc';
            ctx.font = '600 9.5px "JetBrains Mono", monospace';
            ctx.fillText(hovPrice.toFixed(this.digits), W - padR + 6, hy + 3.5);

            // Bottom clock badge on crosshair
            const hovIdx = (hx - padL) / stepX + startIdx - 0.5;
            const hovUnix = this.anchorUnixSec + (hovIdx - this.preCount) * this.tfSec;
            const tHov = formatClockTimeSec(hovUnix);
            ctx.font = '600 9px "JetBrains Mono", monospace';
            const twH = ctx.measureText(tHov).width + 10;
            const txH = Math.max(4, Math.min(W - padR - twH - 2, hx - twH / 2));
            drawRoundedRect(ctx, txH, H - padB + 3, twH, 16, 3);
            ctx.fillStyle = '#334155';
            ctx.fill();
            ctx.fillStyle = '#f8fafc';
            ctx.fillText(tHov, txH + 5, H - padB + 14);

            // OHLC readout bar for the hovered candle
            const barIdx = Math.round(hovIdx);
            if (barIdx >= startIdx && barIdx < endIdx) {
                const [bo, bh, bl, bc] = candles[barIdx];
                const d = this.digits;
                const ohlcTxt = `O ${bo.toFixed(d)}  H ${bh.toFixed(d)}  L ${bl.toFixed(d)}  C ${bc.toFixed(d)}`;
                ctx.font = '600 10px "JetBrains Mono", monospace';
                const ow = ctx.measureText(ohlcTxt).width + 16;
                const ox = Math.max(padL + 4, W - padR - ow - 8);
                const oy = padT + 4;
                drawRoundedRect(ctx, ox, oy, ow, 20, 5);
                ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
                ctx.fill();
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
                ctx.lineWidth = 1;
                ctx.stroke();
                ctx.fillStyle = bc >= bo ? '#4ade80' : '#ff6b5b';
                ctx.fillText(ohlcTxt, ox + 8, oy + 13.5);
            }
        }

        // 9. RSI 14 sub-panel (razor-thin Pocket Option style)
        if (showRsi) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(0, rsiTop - 4); ctx.lineTo(W - padR, rsiTop - 4); ctx.stroke();

            const y70 = toRsiY(70), y30 = toRsiY(30);
            ctx.fillStyle = 'rgba(148, 163, 184, 0.03)';
            ctx.fillRect(0, y70, W - padR, y30 - y70);

            [70, 50, 30].forEach(lvl => {
                const ry = Math.round(toRsiY(lvl)) + 0.5;
                ctx.strokeStyle = lvl === 70 ? 'rgba(138, 186, 78, 0.25)' : (lvl === 30 ? 'rgba(217, 119, 6, 0.28)' : 'rgba(255, 255, 255, 0.06)');
                ctx.beginPath(); ctx.moveTo(0, ry); ctx.lineTo(W - padR, ry); ctx.stroke();
                ctx.fillStyle = '#64748b';
                ctx.font = '9px "JetBrains Mono", monospace';
                ctx.fillText(String(lvl), W - padR + 7, ry + 3);
            });

            const rsiPts = [];
            for (let i = startIdx; i < endIdx; i++) rsiPts.push({ x: toX(i), y: toRsiY(inds.rsi[i]) });
            if (rsiPts.length >= 2) {
                ctx.beginPath();
                drawSmoothCurve(ctx, rsiPts);
                ctx.strokeStyle = '#a8eb34';
                ctx.lineWidth = 1.4;
                ctx.stroke();
            }
            const curRsi = inds.rsi[endIdx - 1];
            ctx.fillStyle = 'rgba(203, 213, 225, 0.8)';
            ctx.font = '700 9.5px "Inter", sans-serif';
            ctx.fillText('RSI 14', padL + 2, rsiTop + 8);
            ctx.fillStyle = curRsi >= 70 ? '#ff6b5b' : (curRsi <= 30 ? '#4ade80' : '#a3e635');
            ctx.font = '700 9.5px "JetBrains Mono", monospace';
            ctx.fillText(curRsi.toFixed(0), padL + 42, rsiTop + 8);
        }

        // 10. ADX 14 sub-panel (authentic Pocket Option orange line)
        if (showAdx) {
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(0, adxTop - 4); ctx.lineTo(W - padR, adxTop - 4); ctx.stroke();

            [45, 25, 10].forEach(lvl => {
                const ay = Math.round(toAdxY(lvl)) + 0.5;
                ctx.strokeStyle = lvl === 25 ? 'rgba(249, 115, 22, 0.24)' : 'rgba(255, 255, 255, 0.05)';
                ctx.beginPath(); ctx.moveTo(0, ay); ctx.lineTo(W - padR, ay); ctx.stroke();
                ctx.fillStyle = '#64748b';
                ctx.font = '9px "JetBrains Mono", monospace';
                ctx.fillText(String(lvl), W - padR + 7, ay + 3);
            });

            const adxPts = [];
            for (let i = startIdx; i < endIdx; i++) adxPts.push({ x: toX(i), y: toAdxY(inds.adx[i]) });
            if (adxPts.length >= 2) {
                ctx.beginPath();
                drawSmoothCurve(ctx, adxPts);
                ctx.strokeStyle = '#f97316';
                ctx.lineWidth = 1.4;
                ctx.stroke();
            }
            const curAdx = inds.adx[endIdx - 1];
            ctx.fillStyle = 'rgba(203, 213, 225, 0.8)';
            ctx.font = '700 9.5px "Inter", sans-serif';
            ctx.fillText('ADX 14', padL + 2, adxTop + 8);
            ctx.fillStyle = '#fb923c';
            ctx.font = '700 9.5px "JetBrains Mono", monospace';
            ctx.fillText(curAdx.toFixed(0), padL + 45, adxTop + 8);
        }

        // Subtle zoom / pan indicator pill when zoomed or scrolled (double-click to reset)
        if (Math.abs(this.zoomScale - 1.0) > 0.04 || this.panOffsetBars > 0.5) {
            const parts = [];
            if (Math.abs(this.zoomScale - 1.0) > 0.04) parts.push(`Зум ${this.zoomScale.toFixed(1)}x`);
            if (this.panOffsetBars > 0.5) parts.push(`История −${Math.round(this.panOffsetBars)}`);
            const zTxt = `${parts.join(' · ')} · 2× сброс`;
            ctx.font = '600 9px "JetBrains Mono", monospace';
            const zw = ctx.measureText(zTxt).width + 12;
            drawRoundedRect(ctx, padL, padT + plotH - 22, zw, 17, 4);
            ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.30)';
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = '#cbd5e1';
            ctx.fillText(zTxt, padL + 6, padT + plotH - 10.5);
        }

        ctx.restore();
    }

    drawVisualCallouts(ctx, candles, inds, toX, toY, padL, padT, plotW, plotH, W, padR, stepX) {
        const sc = this.scenario;
        const startIdx = this._effStartIdx || this.startIdx;
        const lastPreIdx = this.preCount - 1;
        if (lastPreIdx <= startIdx + 2) return;

        const drawTag = (x, y, text, bg, fg = '#fff') => {
            ctx.font = '700 9.5px "Inter", sans-serif';
            const tw = ctx.measureText(text).width + 12;
            const tx = Math.max(padL + 4, Math.min(W - padR - tw - 4, x - tw / 2));
            const ty = Math.max(padT + 4, Math.min(padT + plotH - 20, y));
            drawRoundedRect(ctx, tx, ty, tw, 17, 5);
            ctx.fillStyle = bg;
            ctx.fill();
            ctx.fillStyle = fg;
            ctx.fillText(text, tx + 6, ty + 11.5);
        };

        // 0. Market Structure callouts (Module 02): 3-candle Swing High / Swing Low + zigzag
        if (sc.tag === 'trend_up' || sc.tag === 'trend_down') {
            const rawSwings = [];
            for (let i = startIdx + 1; i <= lastPreIdx - 1; i++) {
                const isH = candles[i][1] > candles[i - 1][1] && candles[i][1] > candles[i + 1][1];
                const isL = candles[i][2] < candles[i - 1][2] && candles[i][2] < candles[i + 1][2];
                if (isH) rawSwings.push({ i, type: 'H', px: candles[i][1] });
                else if (isL) rawSwings.push({ i, type: 'L', px: candles[i][2] });
            }
            // Keep clean alternating swings so the zigzag is crisp and readable
            const swings = [];
            for (const sw of rawSwings) {
                const prev = swings[swings.length - 1];
                if (!prev) {
                    swings.push(sw);
                } else if (prev.type === sw.type) {
                    if ((sw.type === 'H' && sw.px > prev.px) || (sw.type === 'L' && sw.px < prev.px)) {
                        swings[swings.length - 1] = sw;
                    }
                } else if (sw.i - prev.i >= 2) {
                    swings.push(sw);
                }
            }
            if (swings.length >= 2) {
                ctx.save();
                ctx.beginPath();
                ctx.setLineDash([4, 3]);
                ctx.strokeStyle = 'rgba(251, 191, 36, 0.72)';
                ctx.lineWidth = 1.6;
                swings.forEach((sw, idx) => {
                    const sx = toX(sw.i), sy = toY(sw.px);
                    if (idx === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
                });
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.font = '800 8.5px "Inter", sans-serif';
                swings.slice(-5).forEach(sw => {
                    const sx = toX(sw.i), sy = toY(sw.px);
                    const isH = sw.type === 'H';
                    ctx.beginPath();
                    ctx.arc(sx, sy, 3.8, 0, Math.PI * 2);
                    ctx.fillStyle = isH ? '#ff5b4d' : '#4ade80';
                    ctx.fill();
                    ctx.fillStyle = isH ? '#fca5a5' : '#86efac';
                    ctx.textAlign = 'center';
                    ctx.fillText(isH ? 'ХАЙ' : 'ЛОЙ', sx, isH ? sy - 7 : sy + 12);
                });
                ctx.textAlign = 'left';
                ctx.restore();
            }
            // Place trend callout cleanly in top-center open sky (never collides with S15/00:00 timer or live price!)
            const tagX = Math.max(padL + 140, Math.min(toX(lastPreIdx) - 70, W - padR - 140));
            if (sc.tag === 'trend_up') {
                drawTag(tagX, padT + 4, 'Тренд вверх · HH / HL ✓', 'rgba(21, 128, 61, 0.94)');
            } else {
                drawTag(tagX, padT + 4, 'Тренд вниз · LH / LL ✓', 'rgba(21, 128, 61, 0.94)');
            }
            return;
        }
        if (sc.tag === 'mtf_conflict') {
            const lx = toX(lastPreIdx);
            const cy = toY(candles[lastPreIdx][1]);
            drawTag(lx - 26, cy - 28, 'Старший M1 вниз · потолок!', 'rgba(185, 28, 28, 0.94)');
            return;
        }
        if (sc.tag === 'range_box') {
            const x1 = toX(lastPreIdx - 6) - stepX * 0.35;
            const x2 = toX(lastPreIdx) + stepX * 0.35;
            let topP = -Infinity, botP = Infinity;
            for (let i = lastPreIdx - 6; i <= lastPreIdx; i++) {
                topP = Math.max(topP, candles[i][1]);
                botP = Math.min(botP, candles[i][2]);
            }
            const ry = toY(topP) - 5;
            const rh = Math.max(18, toY(botP) - toY(topP) + 10);
            ctx.save();
            ctx.setLineDash([4, 3]);
            drawRoundedRect(ctx, x1, ry, x2 - x1, rh, 6);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.9)';
            ctx.lineWidth = 1.6;
            ctx.stroke();
            ctx.restore();
            drawTag((x1 + x2) / 2, ry - 21, 'Боковик · нет тренда (ADX < 20)', 'rgba(180, 83, 9, 0.94)');
            return;
        }
        if (sc.tag === 'rsi_trap') {
            const lx = toX(lastPreIdx);
            const cy = toY(candles[lastPreIdx][1]);
            drawTag(lx - 30, cy - 28, 'RSI > 70 + ADX > 25 · сильный тренд!', 'rgba(185, 28, 28, 0.94)');
            return;
        }

        // 1. Wall touches (ceiling / floor)
        if (sc.tag === 'wall' && sc.levelPrice) {
            const isCeil = sc.levelType === 'ceiling';
            const touches = [];
            for (let i = startIdx + 1; i < lastPreIdx; i++) {
                const px = isCeil ? candles[i][1] : candles[i][2];
                const dist = Math.abs(px - sc.levelPrice);
                touches.push({ i, px, dist });
            }
            touches.sort((a, b) => a.dist - b.dist);
            const picked = [];
            for (const t of touches) {
                if (picked.every(p => Math.abs(p.i - t.i) >= 3)) picked.push(t);
                if (picked.length >= 2) break;
            }
            picked.forEach((p, idx) => {
                const cx = toX(p.i);
                const cy = toY(p.px);
                ctx.beginPath();
                ctx.arc(cx, cy, 8, 0, Math.PI * 2);
                ctx.strokeStyle = isCeil ? '#ff6b5b' : '#4ade80';
                ctx.lineWidth = 2;
                ctx.stroke();
                drawTag(cx, isCeil ? cy - 26 : cy + 11, `Отбой ${idx + 1}`, isCeil ? 'rgba(185, 28, 28, 0.92)' : 'rgba(21, 128, 61, 0.92)');
            });
            return;
        }

        // 1b. Fakeout (false breakout above ceiling)
        if (sc.tag === 'fakeout') {
            const lx = toX(lastPreIdx);
            const wy = toY(candles[lastPreIdx][1]);
            ctx.beginPath();
            ctx.arc(lx, wy, 10, 0, Math.PI * 2);
            ctx.strokeStyle = '#ff6b5b';
            ctx.lineWidth = 2.2;
            ctx.stroke();
            drawTag(lx, wy - 26, 'Ложный пробой (Fakeout)', 'rgba(185, 28, 28, 0.94)');
            return;
        }

        // 1c. Healthy EMA pullback in trend
        if (sc.tag === 'ema_pullback') {
            const lx = toX(lastPreIdx);
            const ey = toY(inds.ema[lastPreIdx]);
            ctx.beginPath();
            ctx.arc(lx, ey, 9, 0, Math.PI * 2);
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 2.2;
            ctx.stroke();
            drawTag(lx, ey + 13, 'Откат к EMA по тренду ✓', 'rgba(21, 128, 61, 0.94)');
            return;
        }

        // 1d. Chop / Doji saw
        if (sc.tag === 'chop') {
            const x1 = toX(lastPreIdx - 4) - stepX * 0.35;
            const x2 = toX(lastPreIdx) + stepX * 0.35;
            let topP = -Infinity, botP = Infinity;
            for (let i = lastPreIdx - 4; i <= lastPreIdx; i++) {
                topP = Math.max(topP, candles[i][1]);
                botP = Math.min(botP, candles[i][2]);
            }
            const ry = toY(topP) - 5;
            const rh = Math.max(18, toY(botP) - toY(topP) + 10);
            ctx.save();
            ctx.setLineDash([4, 3]);
            drawRoundedRect(ctx, x1, ry, x2 - x1, rh, 6);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.9)';
            ctx.lineWidth = 1.6;
            ctx.stroke();
            ctx.restore();
            drawTag((x1 + x2) / 2, ry - 21, 'Флэт-пила · доджи (рандом 50/50)', 'rgba(180, 83, 9, 0.94)');
            return;
        }

        // 1e. Abnormal news spike
        if (sc.tag === 'spike') {
            const lx = toX(lastPreIdx);
            const last = candles[lastPreIdx];
            const ry = toY(last[1]) - 5;
            const rh = Math.max(24, toY(last[2]) - toY(last[1]) + 10);
            ctx.save();
            ctx.setLineDash([4, 3]);
            drawRoundedRect(ctx, lx - stepX * 0.45, ry, stepX * 0.9, rh, 6);
            ctx.strokeStyle = '#ff6b5b';
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.restore();
            drawTag(lx, ry - 22, 'Аномальный спайк · пауза!', 'rgba(185, 28, 28, 0.94)');
            return;
        }

        // 2. Runaway train (no brake wick + stretched from EMA)
        if (sc.tag === 'train') {
            const x1 = toX(lastPreIdx - 3) - stepX * 0.35;
            const x2 = toX(lastPreIdx) + stepX * 0.35;
            let topP = -Infinity, botP = Infinity;
            for (let i = lastPreIdx - 3; i <= lastPreIdx; i++) {
                topP = Math.max(topP, candles[i][1]);
                botP = Math.min(botP, candles[i][2]);
            }
            const ry = toY(topP) - 5;
            const rh = Math.max(20, toY(botP) - toY(topP) + 10);
            ctx.save();
            ctx.setLineDash([4, 3]);
            drawRoundedRect(ctx, x1, ry, x2 - x1, rh, 6);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
            ctx.lineWidth = 1.6;
            ctx.stroke();
            ctx.restore();

            const lx = toX(lastPreIdx);
            const py = toY(candles[lastPreIdx][3]);
            const ey = toY(inds.ema[lastPreIdx]);
            ctx.save();
            ctx.setLineDash([2, 2]);
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(lx + 10, py); ctx.lineTo(lx + 10, ey); ctx.stroke();
            ctx.restore();
            drawTag((x1 + x2) / 2, ry - 21, 'Паровоз без тени · далеко от EMA', 'rgba(180, 83, 9, 0.94)');
            return;
        }

        // 3. Late chase (+2s jump)
        if (sc.tag === 'chase' && Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7) {
            const sx = toX(lastPreIdx) + stepX * 0.6;
            const yBot = toY(sc.botEntryPrice);
            const yUsr = toY(sc.userEntryPrice);
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 2.2;
            ctx.beginPath(); ctx.moveTo(sx, yBot); ctx.lineTo(sx, yUsr); ctx.stroke();
            drawTag(sx - 68, Math.min(yBot, yUsr) - 42, 'Цена уже улетела (+2с)', 'rgba(180, 83, 9, 0.94)');
            return;
        }

        // 4. Good entry: micro-pullback, brake wick, or clean open road
        if (sc.tag === 'good') {
            const lx = toX(lastPreIdx);
            const last = candles[lastPreIdx];
            const hasShift = Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7;
            if (hasShift) {
                drawTag(lx, toY(sc.userEntryPrice) + 12, 'Микро-откат · цена лучше бота', 'rgba(2, 132, 199, 0.94)');
                return;
            }
            const upWick = last[1] - Math.max(last[0], last[3]);
            const dnWick = Math.min(last[0], last[3]) - last[2];
            const barRng = Math.max(last[1] - last[2], 1e-6);
            if (sc.botDir === 'PUT' && upWick > 0.3 * barRng) {
                const wy = toY(last[1]);
                ctx.beginPath(); ctx.arc(lx, wy, 9, 0, Math.PI * 2);
                ctx.strokeStyle = '#4ade80'; ctx.lineWidth = 2; ctx.stroke();
                drawTag(lx, wy - 26, 'Тень торможения сверху', 'rgba(21, 128, 61, 0.94)');
                return;
            }
            if (sc.botDir === 'BUY' && dnWick > 0.3 * barRng) {
                const wy = toY(last[2]);
                ctx.beginPath(); ctx.arc(lx, wy, 9, 0, Math.PI * 2);
                ctx.strokeStyle = '#4ade80'; ctx.lineWidth = 2; ctx.stroke();
                drawTag(lx, wy + 12, 'Тень торможения снизу', 'rgba(21, 128, 61, 0.94)');
                return;
            }
            const dirUp = sc.botDir === 'BUY';
            const cy = toY(last[3]);
            drawTag(lx, dirUp ? cy - 30 : cy + 16, dirUp ? 'Свободный ход вверх' : 'Свободный ход вниз', 'rgba(21, 128, 61, 0.92)');
        }
    }
}

function tfSelectorMarkup(id) {
    return `
        <div class="tf-bar" id="${id}" role="group" aria-label="Таймфрейм свечи">
            ${['s5', 's10', 's15', 's30', 'm1'].map(tf => `
                <button type="button" class="tf-btn ${state.selectedTf === tf ? 'active' : ''}" data-tf="${tf}">${tf.toUpperCase()}</button>
            `).join('')}
            <span class="tf-sep" aria-hidden="true"></span>
            <button type="button" class="speed-btn ${state.speedMult > 1 ? 'fast' : ''}" data-role="speed" title="Темп воспроизведения (1x реальное время / 3x ускорение)">${state.speedMult > 1 ? '⚡ 3x' : 'Темп 1x'}</button>
        </div>
    `;
}

function bindTfSelector(id, getEngine, onChange) {
    const bar = document.getElementById(id);
    if (!bar) return;
    bar.addEventListener('click', (e) => {
        const spBtn = e.target.closest('[data-role="speed"]');
        if (spBtn) {
            sfxClick();
            state.speedMult = state.speedMult === 1 ? 3 : 1;
            spBtn.textContent = state.speedMult > 1 ? '⚡ 3x' : 'Темп 1x';
            spBtn.classList.toggle('fast', state.speedMult > 1);
            const eng = getEngine();
            if (eng) eng.setSpeed(state.speedMult);
            return;
        }
        const btn = e.target.closest('.tf-btn');
        if (!btn) return;
        const tf = btn.dataset.tf;
        if (!tf || tf === state.selectedTf) return;
        sfxClick();
        state.selectedTf = tf;
        bar.querySelectorAll('.tf-btn').forEach(b => b.classList.toggle('active', b.dataset.tf === tf));
        const eng = getEngine();
        if (eng) eng.setTimeframe(tf);
        if (onChange) onChange(tf);
    });
}

// ==================== STRUCTURED LESSON CONTENT ====================
const LAYER_TOUR_STEPS = [
    {
        key: 'candles',
        label: '1. Свечи',
        layers: { ema: false, bb: false, rsi: false, adx: false },
        desc: '<strong>Слой 1 · Чистые свечи (Price Action):</strong> сначала смотрим только на цену — растут ли максимумы и минимумы (HH/HL вверх), падают (LH/LL вниз) или стоят в боковике.',
    },
    {
        key: 'ema',
        label: '2. + EMA 9',
        layers: { ema: true, bb: false, rsi: false, adx: false },
        desc: '<strong>Слой 2 · EMA 9 (бирюзовая линия):</strong> показывает короткий тренд и работает как «резинка». Цена над EMA — сильнее покупатели; здоровый откат к EMA — точка входа.',
    },
    {
        key: 'bb',
        label: '3. + Bollinger 20/2.5',
        layers: { ema: true, bb: true, rsi: false, adx: false },
        desc: '<strong>Слой 3 · Bollinger Bands 20/2.5 (оливковый канал):</strong> показывает границы волатильности. Узкий канал — затишье; прилипание свечей к краю — сильный импульс.',
    },
    {
        key: 'rsi',
        label: '4. + RSI 14',
        layers: { ema: true, bb: true, rsi: true, adx: false },
        desc: '<strong>Слой 4 · RSI 14 (перегрев 0–100):</strong> зоны >70 и <30 показывают перегрев, но в сильном тренде RSI может долго висеть выше 70 — продавать только по RSI нельзя!',
    },
    {
        key: 'adx',
        label: '5. + ADX 14',
        layers: { ema: true, bb: true, rsi: true, adx: true },
        desc: '<strong>Слой 5 · ADX 14 (сила тренда):</strong> измеряет не направление, а силу движения. ADX < 20 — боковик/пила (лучше пропуск), ADX > 25 — активный тренд.',
    },
];

const LESSON_META = {
    structure: {
        title: 'Структура рынка: тренд, боковик, MTF и слои графика',
        subtitle: 'Сначала учимся читать направление цены (HH/HL), проверять старший таймфрейм M1 и включать индикаторы по одному, чтобы график не пугал.',
        badge: '4 правила · тур 30с · 5 кейсов',
        audio: '/audio/trainer/structure.mp3',
        audioLabel: 'Голосовой разбор · Структура рынка',
        hasLayerTour: true,
        rules: [
            {
                kind: 'go', tag: 'Тренд · HH / HL', title: 'Импульс и коррекция по тренду',
                text: 'Восходящий тренд — каждый новый пик и дно выше предыдущих (HH/HL). Лучший вход — после спокойного отката, а не на пике.',
                demoId: 's1', demoChoice: 'BUY', demoTf: 's15',
                caption: 'Пример 1 (Тренд HH/HL): цена идёт ступеньками вверх, коррекция даёт чистый вход в продолжение',
            },
            {
                kind: 'stop', tag: 'Боковик · ADX < 20', title: 'Нет структуры — горизонтальный коридор',
                text: 'Когда пики и впадины на одном уровне, а ADX < 20 — тренда нет. В боковике движение хаотично, лучше пропустить.',
                demoId: 's4', demoChoice: 'BUY', demoTf: 's15',
                caption: 'Пример 2 (Боковик): цена болтается в узком коридоре без структуры (ADX 14) → лотерея ($0)',
            },
            {
                kind: 'warn', tag: 'Старший TF · MTF', title: 'Зачем смотреть M1 поверх S15',
                text: 'Перед входом на S15 загляни на M1: если старший график уверенно падает, локальный отскок вверх на S15 — частая ловушка.',
                demoId: 's2', demoChoice: 'BUY', demoTf: 'm1',
                caption: 'Пример 3 (Включён старший M1!): видно глобальный спад и потолок — на S15 это выглядело как рост, но M1 предупредил ($0)',
            },
            {
                kind: 'stop', tag: 'Ловушка индикатора', title: 'Почему RSI > 70 в тренде — не повод продавать',
                text: 'Главная ошибка новичков: увидеть RSI 84 и сразу нажать ВНИЗ. При ADX > 25 высокий RSI означает сильный тренд, а не разворот!',
                demoId: 's5', demoChoice: 'PUT', demoTf: 's15',
                caption: 'Пример 4 (Ловушка RSI): RSI 84 и ADX 27 — тренд вверх сильный, продажа против него закрывается в минус ($0)',
            },
        ],
    },
    walls: {
        title: 'Уровни: потолок, пол и ложный пробой',
        subtitle: 'Нажимай на любую карточку слева, чтобы переключить живой график справа и сравнить сценарии глазами.',
        badge: '3 сценария · 5 кейсов',
        audio: '/audio/trainer/walls.mp3',
        audioLabel: 'Голосовой разбор · Уровни',
        rules: [
            {
                kind: 'stop', tag: 'Пропуск · Стена', title: 'Потолок сверху / пол снизу',
                text: 'Если цена уже 2–3 раза отскакивала от уровня, а сигнал зовёт прямо в эту стену — пропускай.',
                demoId: 'w1', demoChoice: 'BUY',
                caption: 'Пример 1 (Удар в потолок): вход ВВЕРХ вплотную к стене → цена отбивается вниз ($0)',
            },
            {
                kind: 'stop', tag: 'Ловушка · Fakeout', title: 'Ложный пробой без закрепления',
                text: 'Свеча чуть высунулась за потолок, заманила в покупку и резко слилась обратно в канал — не входи на первом проколе.',
                demoId: 'w2', demoChoice: 'BUY',
                caption: 'Пример 2 (Ложный пробой): свеча проколола потолок, заманила в BUY и резко вернулась под уровень ($0)',
            },
            {
                kind: 'go', tag: 'Рабочий вход', title: 'Свободный ход внутри канала',
                text: 'Цена в середине канала, до противоположной границы Боллинджера есть запас пространства — забираем.',
                demoId: 'w3', demoChoice: 'BUY',
                caption: 'Пример 3 (Свободная дорога): стены сверху нет, цена спокойно идёт вверх в плюс',
            },
        ],
    },
    train: {
        title: 'Импульс: паровоз, тень и откат к EMA',
        subtitle: 'Нажимай на карточки слева, чтобы сравнить опасный паровоз (−2.3% EV на S5 +2с) и эталонный откат к EMA.',
        badge: '3 сценария · 5 кейсов',
        audio: '/audio/trainer/train.mp3',
        audioLabel: 'Голосовой разбор · Импульс',
        rules: [
            {
                kind: 'stop', tag: 'Зона пропуска', title: 'Паровоз без теней за Боллинджером',
                text: 'По нашей реальной базе на S5 клик +2с против паровоза даёт −2.3% EV (против +2.8% на обычном рынке). Пропускаем.',
                demoId: 't1', demoChoice: 'PUT',
                caption: 'Пример 1 (Паровоз без теней): серия свечей вдоль границы BB переезжает ранний разворот ($0)',
            },
            {
                kind: 'go', tag: 'Эталонный вход', title: 'Здоровый откат к EMA 9 по тренду',
                text: 'Тренд идёт вверх, цена спокойно коснулась бирюзовой EMA и пошла дальше — «резинка» разряжена, вход чистый.',
                demoId: 't2', demoChoice: 'BUY',
                caption: 'Пример 2 (Откат к EMA): цена коснулась EMA 9 по тренду вверх и уверенно закрылась в плюс',
            },
            {
                kind: 'go', tag: 'Разворот', title: 'Длинная тень торможения',
                text: 'Появился выраженный фитиль у края Боллинджера — импульс выдохся, разворотный сигнал работает надёжно.',
                demoId: 't3', demoChoice: 'PUT',
                caption: 'Пример 3 (Тень торможения): длинный верхний фитиль показал выдох импульса → чистый разворот ВНИЗ',
            },
        ],
    },
    noise: {
        title: 'Фильтр рынка: пила, доджи и спайк',
        subtitle: 'Нажимай на карточки слева, чтобы увидеть разницу между шумной пилой, аномальным спайком и чистым рынком.',
        badge: '3 сценария · 5 кейсов',
        audio: '/audio/trainer/noise.mp3',
        audioLabel: 'Голосовой разбор · Фильтр шума',
        rules: [
            {
                kind: 'stop', tag: 'Пропуск · Пила', title: 'Флэт-пила и доджи вокруг EMA',
                text: 'Мелкие тела, тени в обе стороны, зелёные и красные свечи чередуются — здесь монетка 50/50. Ждём выход.',
                demoId: 'n1', demoChoice: 'BUY',
                caption: 'Пример 1 (Флэт-пила): мелкие свечи вокруг EMA — движение хаотичное, вход здесь лотерея ($0)',
            },
            {
                kind: 'stop', tag: 'Пропуск · Шторм', title: 'Аномальный спайк (свеча в 3–4 раза больше)',
                text: 'Вышла новость или вброс ликвидности — следующие 2–3 свечи цена дико штормит в обе стороны. Делаем паузу.',
                demoId: 'n2', demoChoice: 'BUY',
                caption: 'Пример 2 (Аномальный спайк): после гигантской свечи цена резко откатывает в обратную сторону ($0)',
            },
            {
                kind: 'go', tag: 'Рабочий рынок', title: 'Ровные свечи нормального размера',
                text: 'Спокойная волатильность, понятная волна, нет хаотичной пилы — именно в таком рынке модель даёт максимальный плюс.',
                demoId: 'n3', demoChoice: 'BUY',
                caption: 'Пример 3 (Рабочий рынок): ровные свечи без пилы и спайков → уверенное движение в плюс',
            },
        ],
    },
    timing: {
        title: 'Тайминг: микро-откат против позднего входа (+2с)',
        subtitle: 'Нажимай на карточки слева: по базе на клике +2с S15 держит +6.8% EV, S10 держит +2.3% EV.',
        badge: '3 сценария · 5 кейсов',
        audio: '/audio/trainer/timing.mp3',
        audioLabel: 'Голосовой разбор · Тайминг',
        rules: [
            {
                kind: 'stop', tag: 'Поздний вход', title: 'Цена уже выстрелила в сторону сигнала',
                text: 'Жёлтая линия +2с хуже цены бота — после резкого рывка идёт передышка назад. Бот выиграет, а поздний клик проиграет.',
                demoId: 'm1', demoChoice: 'BUY',
                caption: 'Пример 1 (Поздний рывок +2с): бот в плюсе, а клик на макушке закрывается в минус ($0)',
            },
            {
                kind: 'go', tag: 'Снайперский вход', title: 'Микро-откат против сигнала',
                text: 'Синяя линия +2с лучше цены бота — ты входишь с дополнительным запасом прочности и выше винрейтом.',
                demoId: 'm2', demoChoice: 'BUY',
                caption: 'Пример 2 (Микро-откат +2с): цена на секунду просела против сигнала → вход выгоднее бота в плюс',
            },
            {
                kind: 'warn', tag: 'Выбор темпа', title: 'S15 и S10 прощают задержку',
                text: 'Если на S5 цена часто успевает убежать за 2 секунды — переключайся на S10 или S15: там эдж сохраняется гораздо лучше.',
                demoId: 'm4', demoChoice: 'PUT',
                caption: 'Пример 3 (Спокойный S15): микро-откат вверх перед сигналом ВНИЗ → чистый плюс с запасом',
            },
        ],
    },
};

function cleanupEngines() {
    if (state.chartEngine) { state.chartEngine.destroy(); state.chartEngine = null; }
    if (state.lessonEngine) { state.lessonEngine.destroy(); state.lessonEngine = null; }
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }
    if (state.layerTourTimerId) { clearInterval(state.layerTourTimerId); state.layerTourTimerId = null; }
    stopActiveAudio();
}

function renderApp() {
    cleanupEngines();
    document.querySelectorAll('.mod-tab').forEach(b => {
        const isAct = b.dataset.mod === state.module;
        b.classList.toggle('active', isAct);
        if (isAct && window.innerWidth <= 820) {
            b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        }
    });
    renderDoneBadges();

    if (state.module === 'setup') {
        renderSetupModule();
    } else if (state.module === 'exam') {
        if (state.arenaMode === 'free' && state.view === 'practice') renderPracticeView();
        else if (state.view === 'lesson') renderExamIntro();
        else if (state.view === 'practice') renderPracticeView();
        else renderSummaryView();
    } else {
        if (state.view === 'lesson') renderLessonView(state.module);
        else if (state.view === 'practice') renderPracticeView();
        else renderSummaryView();
    }
}

// ==================== MODULE 0: 3-STEP ONBOARDING ====================
function renderSetupModule() {
    stopActiveAudio();
    const root = document.getElementById('appRoot');
    const step = state.setupStep || 1;

    const stepperHtml = `
        <div class="setup-stepper-bar">
            <div class="setup-stepper" role="tablist" aria-label="Шаги первого модуля">
                <button type="button" class="setup-step-btn ${step === 1 ? 'active' : ''}" data-step="1">
                    <span class="setup-step-num">1</span>Свеча
                </button>
                <button type="button" class="setup-step-btn ${step === 2 ? 'active' : ''}" data-step="2">
                    <span class="setup-step-num">2</span>Настройка
                </button>
                <button type="button" class="setup-step-btn ${step === 3 ? 'active' : ''}" data-step="3">
                    <span class="setup-step-num">3</span>Риск и квиз
                </button>
            </div>
            <button type="button" class="pill-btn pill-primary" id="btnJumpToCharts">
                <span>Сразу к графикам →</span>
            </button>
        </div>
    `;

    let bodyHtml = '';

    if (step === 1) {
        bodyHtml = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Как читать свечу за 10 секунд</h2>
                    <p class="card-sub">Если ты впервые видишь свечной график — вот вся анатомия одной свечи, которая понадобится во всех уроках.</p>
                </div>
                <span class="badge badge-purple">Шаг 1 из 3</span>
            </div>

            ${voicePlayerMarkup('vpCandle', 'Голосовой разбор · Как читать свечу')}

            <div class="candle-anatomy">
                <div class="candle-svg-box">
                    <svg viewBox="0 0 540 220" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Строение зелёной свечи, красной свечи и свечи торможения с длинной тенью">
                        <defs>
                            <linearGradient id="bullGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stop-color="#34e870"/>
                                <stop offset="100%" stop-color="#15803d"/>
                            </linearGradient>
                            <linearGradient id="bearGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stop-color="#ff6250"/>
                                <stop offset="100%" stop-color="#b91c1c"/>
                            </linearGradient>
                            <filter id="glowG" x="-30%" y="-20%" width="160%" height="140%">
                                <feDropShadow dx="0" dy="0" stdDeviation="5" flood-color="#22c55e" flood-opacity="0.32"/>
                            </filter>
                            <filter id="glowR" x="-30%" y="-20%" width="160%" height="140%">
                                <feDropShadow dx="0" dy="0" stdDeviation="5" flood-color="#ff4b3a" flood-opacity="0.32"/>
                            </filter>
                        </defs>

                        <!-- Subtle grid lines -->
                        <line x1="16" y1="45" x2="524" y2="45" stroke="rgba(148,163,184,0.08)" stroke-dasharray="4 4"/>
                        <line x1="16" y1="110" x2="524" y2="110" stroke="rgba(148,163,184,0.08)" stroke-dasharray="4 4"/>
                        <line x1="16" y1="175" x2="524" y2="175" stroke="rgba(148,163,184,0.08)" stroke-dasharray="4 4"/>

                        <!-- 1. BULL CANDLE (GREEN) -->
                        <line x1="112" y1="30" x2="112" y2="188" stroke="#4ade80" stroke-width="2.6" stroke-linecap="round"/>
                        <rect x="94" y="64" width="36" height="88" rx="5" fill="url(#bullGrad)" filter="url(#glowG)"/>
                        <line x1="116" y1="32" x2="152" y2="32" stroke="rgba(148,163,184,0.5)" stroke-width="1"/>
                        <circle cx="112" cy="32" r="3" fill="#4ade80"/>
                        <text x="157" y="35" fill="#94a3b8" font-size="10.5" font-family="Inter, sans-serif" font-weight="500">Максимум (тень)</text>

                        <line x1="132" y1="68" x2="152" y2="68" stroke="rgba(74,222,128,0.65)" stroke-width="1"/>
                        <text x="157" y="71" fill="#86efac" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Закрытие ▲</text>

                        <line x1="132" y1="108" x2="152" y2="108" stroke="rgba(148,163,184,0.45)" stroke-width="1"/>
                        <text x="157" y="111" fill="#f8fafc" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Тело свечи</text>

                        <line x1="132" y1="148" x2="152" y2="148" stroke="rgba(74,222,128,0.65)" stroke-width="1"/>
                        <text x="157" y="151" fill="#cbd5e1" font-size="10.5" font-family="Inter, sans-serif" font-weight="600">Открытие</text>

                        <line x1="116" y1="186" x2="152" y2="186" stroke="rgba(148,163,184,0.5)" stroke-width="1"/>
                        <circle cx="112" cy="186" r="3" fill="#4ade80"/>
                        <text x="157" y="189" fill="#94a3b8" font-size="10.5" font-family="Inter, sans-serif" font-weight="500">Минимум (тень)</text>

                        <text x="112" y="210" text-anchor="middle" fill="#4ade80" font-size="11" font-family="Manrope, Inter, sans-serif" font-weight="800" letter-spacing="0.04em">РОСТ (ВВЕРХ)</text>

                        <!-- 2. BEAR CANDLE (RED) -->
                        <line x1="300" y1="30" x2="300" y2="188" stroke="#ff6b5b" stroke-width="2.6" stroke-linecap="round"/>
                        <rect x="282" y="64" width="36" height="88" rx="5" fill="url(#bearGrad)" filter="url(#glowR)"/>
                        <line x1="320" y1="68" x2="338" y2="68" stroke="rgba(255,107,91,0.65)" stroke-width="1"/>
                        <text x="343" y="71" fill="#cbd5e1" font-size="10.5" font-family="Inter, sans-serif" font-weight="600">Открытие</text>

                        <line x1="320" y1="148" x2="338" y2="148" stroke="rgba(255,107,91,0.65)" stroke-width="1"/>
                        <text x="343" y="151" fill="#fca5a5" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Закрытие ▼</text>

                        <text x="300" y="210" text-anchor="middle" fill="#ff6b5b" font-size="11" font-family="Manrope, Inter, sans-serif" font-weight="800" letter-spacing="0.04em">ПАДЕНИЕ (ВНИЗ)</text>

                        <!-- 3. BRAKE WICK CANDLE (REJECTION) -->
                        <line x1="464" y1="30" x2="464" y2="162" stroke="#ff6b5b" stroke-width="2.6" stroke-linecap="round"/>
                        <circle cx="464" cy="48" r="16" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="3 3"/>
                        <rect x="448" y="124" width="32" height="24" rx="4" fill="url(#bearGrad)"/>
                        <text x="464" y="22" text-anchor="middle" fill="#fde68a" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Длинная тень</text>
                        <text x="464" y="210" text-anchor="middle" fill="#fde68a" font-size="11" font-family="Manrope, Inter, sans-serif" font-weight="800" letter-spacing="0.04em">ТОРМОЖЕНИЕ</text>
                    </svg>
                </div>

                <div class="candle-notes">
                    <div class="cn-item cn-bull">
                        <strong style="color:#4ade80">Тело свечи (прямоугольник)</strong>
                        <span>Показывает, куда и насколько сильно сдвинулась цена за время свечи. Большое тело без теней — <b>сильный «паровоз»</b>.</span>
                    </div>
                    <div class="cn-item cn-wick">
                        <strong style="color:#fbbf24">Тень / фитиль (тонкая линия)</strong>
                        <span>Показывает, докуда цена доходила, но её оттолкнули обратно. Длинная тень у границы канала — <b>импульс затормозил</b>.</span>
                    </div>
                    <div class="cn-item cn-doji">
                        <strong style="color:#38bdf8">Крошечное тело с тенями (Доджи)</strong>
                        <span>Цена почти не сдвинулась — на рынке <b>неопределённость (пила)</b>. Такие участки лучше пропускать.</span>
                    </div>
                </div>
            </div>

            <div class="step-footer">
                <button type="button" class="act-btn btn-primary" id="btnStepNext">Далее: Настройка терминала и бота →</button>
            </div>
        </section>`;
    } else if (step === 2) {
        bodyHtml = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Настройка терминала и работа с ValutaBot</h2>
                    <p class="card-sub">Базовая конфигурация, которая убирает визуальный шум с графика и раскрывает весь функционал бота.</p>
                </div>
                <span class="badge badge-purple">Шаг 2 из 3</span>
            </div>

            ${voicePlayerMarkup('vpSetup', 'Голосовой разбор · Настройка')}

            <div class="setup-grid">
                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-cyan">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 14l4-4 4 4 5-6"/></svg>
                        </div>
                        <h3>Индикаторы в Pocket Option</h3>
                    </div>
                    <p class="info-desc">Добавь на график только чистую базу — ничего лишнего:</p>
                    <table class="param-table">
                        <thead><tr><th>Индикатор</th><th>Параметры</th><th>Роль</th></tr></thead>
                        <tbody>
                            <tr><td><strong>Bollinger Bands</strong></td><td><span class="code-chip">20 / 2.5</span></td><td>Границы канала и «паровоз»</td></tr>
                            <tr><td><strong>Moving Average</strong></td><td><span class="code-chip">EMA 9</span></td><td>Линия средней цены («резинка»)</td></tr>
                            <tr><td><strong>RSI</strong> <i>(опц.)</i></td><td><span class="code-chip">14</span></td><td>Зоны перегрева &gt;70 / &lt;30</td></tr>
                            <tr><td><strong>ADX</strong> <i>(опц.)</i></td><td><span class="code-chip">14</span></td><td>Сила тренда (&lt;25 спокойный)</td></tr>
                        </tbody>
                    </table>
                </div>

                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-purple">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                        </div>
                        <h3>Весь функционал ValutaBot</h3>
                    </div>
                    <ul class="clean-list">
                        <li><strong>Две колонки активов:</strong> <span class="code-chip">FX LIVE</span> для живого рынка в будни и <span class="code-chip">OTC 24/7</span> для круглосуточной торговли.</li>
                        <li><strong>Линейка таймфреймов:</strong> переключай темп от <span class="code-chip">S5 / S10 / S15 / S30</span> до <span class="code-chip">M1 / M3 / M5</span> синхронно с терминалом.</li>
                        <li><strong>Живой светофор (<span class="code-chip">0:00</span>):</strong> зелёный цвет подсказывает точный момент запуска анализа к открытию свечи.</li>
                        <li><strong>Погода рынка и шкала %:</strong> сессия, фаза, уровень шума и фактический винрейт пары на одном экране.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-green">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                        </div>
                        <h3>Дисциплина и риск-менеджмент</h3>
                    </div>
                    <ul class="clean-list">
                        <li><strong>Фиксированная ставка:</strong> держи <span class="code-chip">1% – 3%</span> от депозита на каждую сделку.</li>
                        <li><strong>Без догона (мартингейла):</strong> удвоение после минуса превращает обычную просадку в потерю счёта.</li>
                        <li><strong>Правило 3 минусов:</strong> три минуса подряд — закрываешь терминал минимум на 30 минут.</li>
                        <li><strong>Новостной фильтр:</strong> делай паузу ±5 минут вокруг важных новостей по USD и EUR.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-amber">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
                        </div>
                        <h3>Быстрый чеклист перед кликом</h3>
                    </div>
                    <ul class="clean-list">
                        <li>Таймфрейм в терминале совпадает с ботом, а светофор загорелся <strong>зелёным</strong>.</li>
                        <li>Впереди <strong>нет потолка или пола</strong>, в который упрётся цена.</li>
                        <li>Ты не встаёшь против <strong>«паровоза» без теней</strong> и не догоняешь свечу далеко от EMA.</li>
                        <li>За 2 секунды переключения цена <strong>не успела улететь</strong> в сторону сигнала.</li>
                    </ul>
                </div>
            </div>

            ${renderSessionsCardMarkup()}

            <div class="step-footer">
                <button type="button" class="btn-step-back" id="btnStepBack">← Назад: Свеча</button>
                <button type="button" class="act-btn btn-primary" id="btnStepNext">Далее: Риск и проверка базы →</button>
            </div>
        </section>`;
    } else {
        bodyHtml = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Интерактивный калькулятор риска: Флэт vs Догон</h2>
                    <p class="card-sub">Покрути ползунки и посмотри реальную математику: почему выплата решает безубыток, а догон сжигает депозит на первой же серии из 5 минусов.</p>
                </div>
                <span class="badge badge-green">Шаг 3 из 3</span>
            </div>

            <div class="calc-grid">
                <div class="calc-controls">
                    <div class="slider-row">
                        <label><span>Твой депозит</span><strong id="calcDepLbl">$100</strong></label>
                        <input type="range" id="calcDep" min="20" max="2000" step="10" value="100">
                    </div>
                    <div class="slider-row">
                        <label><span>Ставка (% от банка)</span><strong id="calcPctLbl">2.0%</strong></label>
                        <input type="range" id="calcPct" min="1" max="5" step="0.5" value="2">
                    </div>
                    <div class="slider-row">
                        <label><span>Выплата пары (Payout)</span><strong id="calcPayLbl">84%</strong></label>
                        <input type="range" id="calcPay" min="65" max="92" step="1" value="84">
                    </div>
                </div>

                <div>
                    <div class="calc-metrics">
                        <div class="calc-stat">
                            <div class="lbl">1 ставка</div>
                            <div class="val" id="calcStakeVal">$2.00</div>
                        </div>
                        <div class="calc-stat">
                            <div class="lbl">Безубыток (WR)</div>
                            <div class="val" id="calcBeVal" style="color:var(--cyan)">54.3%</div>
                        </div>
                        <div class="calc-stat">
                            <div class="lbl">Плюс за сделку</div>
                            <div class="val" id="calcWinVal" style="color:var(--green)">+$1.68</div>
                        </div>
                    </div>

                    <div class="compare-bars">
                        <div>
                            <div class="cbar-head">
                                <span><strong>Флэт</strong> после 5 минусов подряд</span>
                                <strong id="calcFlatRes" style="color:var(--green)">Остаток $90.00 (−10%)</strong>
                            </div>
                            <div class="cbar-track"><div class="cbar-fill" id="calcFlatBar" style="width:90%;background:var(--green)"></div></div>
                        </div>
                        <div>
                            <div class="cbar-head">
                                <span><strong>Догон (x2.2)</strong> после 5 минусов подряд</span>
                                <strong id="calcMartRes" style="color:var(--red)">Остаток $14.30 (−86%)</strong>
                            </div>
                            <div class="cbar-track"><div class="cbar-fill" id="calcMartBar" style="width:14%;background:var(--red)"></div></div>
                        </div>
                    </div>
                </div>
            </div>
        </section>

        <section class="card">
            <details class="mistakes-details">
                <summary>
                    <div>
                        <span style="font-size:17px;font-weight:800">7 главных ошибок, на которых сливают депозит</span>
                        <span class="badge badge-amber" style="margin-left:8px">Развернуть список</span>
                    </div>
                    <span class="md-arrow">▼</span>
                </summary>
                <p class="card-sub" style="margin:8px 0 14px">Не книжная теория, а реальные причины потерь по нашей статистике торговли.</p>

                <div class="mistakes-grid">
                    <div class="mistake-card"><div class="mistake-num">01</div><div><h4>Догон (мартингейл)</h4><p>Серия из 5 минусов подряд бывает даже при винрейте 60%. На флэте ты теряешь 10%, на догоне — почти весь банк.</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">02</div><div><h4>Тильт и «отыгрыш»</h4><p>После 2–3 минусов хочется срочно отбиться, ставки идут подряд без анализа. Правило 3 минусов → пауза 30 мин спасает счёт.</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">03</div><div><h4>Торговля в флэт-пиле (доджи)</h4><p>Когда скучно ждать, рука тянется кликнуть в узком боковике с мелкими свечами. Там нет преимущества — чистая монетка.</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">04</div><div><h4>Вход в стену и ложный пробой</h4><p>Покупка прямо под потолком или на первом проколе уровня без закрепления — любимая ловушка рынка.</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">05</div><div><h4>Против паровоза на S5 (+2с)</h4><p>По нашей живой базе вход против 3+ свечей без теней на S5 при клике +2с даёт <strong>−2.3% EV</strong> (против +2.8% на обычном S5).</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">06</div><div><h4>Догон улетевшей свечи (+2с)</h4><p>Задержка свайпа + рывок цены = покупка на самой макушке перед естественной передышкой назад.</p></div></div>
                    <div class="mistake-card"><div class="mistake-num">07</div><div><h4>Игнор низкой выплаты</h4><p>При выплате 70% нужно выигрывать 58.8% сделок только ради нуля. Выбирай пары с выплатой от 80–92%.</p></div></div>
                </div>
            </details>
        </section>

        <section class="card" id="quizCard"></section>`;
    }

    root.innerHTML = stepperHtml + bodyHtml;

    const goStep = (n) => {
        sfxClick();
        state.setupStep = n;
        saveLastPos();
        renderSetupModule();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    root.querySelectorAll('.setup-step-btn').forEach(btn => {
        btn.onclick = () => {
            const n = Number(btn.dataset.step);
            if (n !== state.setupStep) goStep(n);
        };
    });

    const btnJump = document.getElementById('btnJumpToCharts');
    if (btnJump) btnJump.onclick = () => { sfxClick(); switchModule('structure'); };

    const btnNext = document.getElementById('btnStepNext');
    if (btnNext) btnNext.onclick = () => goStep(step + 1);

    const btnBack = document.getElementById('btnStepBack');
    if (btnBack) btnBack.onclick = () => goStep(step - 1);

    if (step === 1) bindVoicePlayer('vpCandle', '/audio/trainer/candle.mp3');
    if (step === 2) bindVoicePlayer('vpSetup', '/audio/trainer/setup.mp3');
    if (step === 3) {
        bindRiskCalculator();
        renderSetupQuiz();
    }
}

function bindRiskCalculator() {
    const depEl = document.getElementById('calcDep');
    const pctEl = document.getElementById('calcPct');
    const payEl = document.getElementById('calcPay');
    if (!depEl || !pctEl || !payEl) return;

    const recalc = () => {
        const dep = Number(depEl.value);
        const pct = Number(pctEl.value);
        const pay = Number(payEl.value);
        const stake = dep * (pct / 100);
        const be = (100 / (100 + pay)) * 100;
        const winAmt = stake * (pay / 100);

        // 5 consecutive losses: flat vs x2.2 martingale
        const flatLoss = stake * 5;
        const flatRem = Math.max(0, dep - flatLoss);
        let martLoss = 0, curStake = stake;
        for (let i = 0; i < 5; i++) { martLoss += curStake; curStake *= 2.2; }
        const martRem = Math.max(0, dep - martLoss);

        document.getElementById('calcDepLbl').textContent = `$${dep}`;
        document.getElementById('calcPctLbl').textContent = `${pct.toFixed(1)}%`;
        document.getElementById('calcPayLbl').textContent = `${pay}%`;
        document.getElementById('calcStakeVal').textContent = `$${stake.toFixed(2)}`;
        const beEl = document.getElementById('calcBeVal');
        beEl.textContent = `${be.toFixed(1)}%`;
        beEl.style.color = pay < 78 ? 'var(--red)' : (pay < 82 ? 'var(--amber)' : 'var(--cyan)');
        document.getElementById('calcWinVal').textContent = `+$${winAmt.toFixed(2)}`;

        const flatPctRem = (flatRem / dep) * 100;
        const martPctRem = (martRem / dep) * 100;
        document.getElementById('calcFlatRes').textContent = `Остаток $${flatRem.toFixed(0)} (−${Math.round(100 - flatPctRem)}%)`;
        document.getElementById('calcFlatBar').style.width = `${Math.max(2, flatPctRem)}%`;
        document.getElementById('calcMartRes').textContent = martRem <= 0
            ? `СЛИВ ДЕПОЗИТА (−100%)`
            : `Остаток $${martRem.toFixed(0)} (−${Math.round(100 - martPctRem)}%)`;
        document.getElementById('calcMartBar').style.width = `${Math.max(2, martPctRem)}%`;
    };

    [depEl, pctEl, payEl].forEach(el => el.addEventListener('input', recalc));
    recalc();
}

function renderSetupQuiz() {
    const card = document.getElementById('quizCard');
    if (!card) return;
    if (state.quizIdx >= SETUP_QUIZ.length) {
        state.progress.setup = true;
        saveProgress();
        card.innerHTML = `
            <div class="card-head">
                <div>
                    <h2>Разминка завершена: ${state.quizScore} из ${SETUP_QUIZ.length}</h2>
                    <p class="card-sub">База закреплена. Переходим к живому графику — разберём структуру рынка, старший таймфрейм и слои индикаторов.</p>
                </div>
                <span class="badge badge-green">Пройдено</span>
            </div>
            <button type="button" class="act-btn btn-primary" id="btnGoMod1">Перейти к Модулю 2: Структура рынка →</button>
        `;
        document.getElementById('btnGoMod1').onclick = () => switchModule('structure');
        return;
    }

    const q = SETUP_QUIZ[state.quizIdx];
    card.innerHTML = `
        <div class="card-head">
            <div>
                <h2>Проверка базы</h2>
                <p class="card-sub">Вопрос ${state.quizIdx + 1} из ${SETUP_QUIZ.length}</p>
            </div>
            <span class="badge badge-purple">${state.quizIdx + 1} / ${SETUP_QUIZ.length}</span>
        </div>
        <div class="quiz-q">${q.q}</div>
        <div class="quiz-opts" id="quizOpts">
            ${q.options.map((opt, idx) => `<button type="button" class="quiz-opt" data-idx="${idx}">${opt}</button>`).join('')}
        </div>
        <div class="feedback-box" id="quizFeedback">
            <div class="feedback-title" id="qfTitle"></div>
            <div class="feedback-text" id="qfText"></div>
            <button type="button" class="act-btn btn-primary" id="btnNextQuiz">Следующий вопрос →</button>
        </div>
    `;

    card.querySelectorAll('.quiz-opt').forEach(btn => {
        btn.onclick = () => {
            const chosen = Number(btn.dataset.idx);
            const ok = chosen === q.correct;
            if (ok) { state.quizScore++; sfxWin(); } else { sfxLoss(); }
            card.querySelectorAll('.quiz-opt').forEach((b, i) => {
                b.disabled = true;
                if (i === q.correct) b.classList.add('correct');
                else if (i === chosen) b.classList.add('wrong');
            });
            const fb = document.getElementById('quizFeedback');
            fb.className = `feedback-box show ${ok ? 'ok' : 'bad'}`;
            document.getElementById('qfTitle').textContent = ok ? 'Верно' : 'Есть нюанс';
            document.getElementById('qfText').textContent = q.explain;
        };
    });

    document.getElementById('btnNextQuiz').onclick = () => {
        sfxClick();
        state.quizIdx++;
        renderSetupQuiz();
    };
}

// ==================== LESSON INTRO (STRUCTURED CARDS + CALM LIVE PREVIEW) ====================
function renderLessonView(mod) {
    const meta = LESSON_META[mod];
    const root = document.getElementById('appRoot');
    let activeRuleIdx = 0;
    let activeLayers = { ema: true, bb: true, rsi: true, adx: true };
    let activeLayerStepIdx = 0;

    const layerTourHtml = meta.hasLayerTour ? `
        <div class="layer-tour-box" id="layerTourBox">
            <div class="layer-tour-head">
                <span class="layer-tour-title">Слои графика (нажимай по одному или запусти тур):</span>
                <button type="button" class="layer-tour-btn" id="btnLayerTour">▶ Тур 30с по слоям</button>
            </div>
            <div class="layer-chips" id="layerChips">
                <button type="button" class="layer-chip on locked" data-layer="candles">1. Свечи</button>
                <button type="button" class="layer-chip on" data-layer="ema">2. EMA 9</button>
                <button type="button" class="layer-chip on" data-layer="bb">3. Bollinger 20/2.5</button>
                <button type="button" class="layer-chip on" data-layer="rsi">4. RSI 14</button>
                <button type="button" class="layer-chip on" data-layer="adx">5. ADX 14</button>
            </div>
            <div class="layer-desc" id="layerDesc"><strong>Все слои включены:</strong> нажми на любой индикатор выше, чтобы скрыть его, или запусти <b>Тур 30с по слоям</b> для пошагового разбора от чистых свечей.</div>
        </div>
    ` : '';

    const swingRuleHtml = mod === 'structure' ? `
        <div class="swing-rule-card">
            <div class="swing-rule-head">
                <div>
                    <h3>Правило 3 свечей: как безошибочно находить пик (ХАЙ) и дно (ЛОЙ)</h3>
                    <p>Чтобы не гадать на живом графике, где реальный разворот HH/HL, проверяй любые 3 свечи подряд:</p>
                </div>
                <span class="badge badge-amber">Схема 10 сек</span>
            </div>
            <div class="swing-svg-wrap">
                <svg viewBox="0 0 620 185" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Правило трёх свечей: Свинг Хай, Свинг Лой и контр-пример Не свинг">
                    <!-- Panel 1: SWING HIGH -->
                    <rect x="6" y="6" width="194" height="173" rx="12" fill="rgba(7,11,22,0.85)" stroke="rgba(255,91,77,0.34)"/>
                    <line x1="22" y1="54" x2="184" y2="54" stroke="rgba(255,91,77,0.55)" stroke-width="1.2" stroke-dasharray="4 3"/>
                    <!-- Candle 1 -->
                    <line x1="60" y1="68" x2="60" y2="128" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/>
                    <rect x="51" y="80" width="18" height="36" rx="3" fill="#22c55e"/>
                    <text x="60" y="143" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">1</text>
                    <!-- Candle 2 (Highest) -->
                    <line x1="103" y1="40" x2="103" y2="114" stroke="#ff6b5b" stroke-width="2.2" stroke-linecap="round"/>
                    <rect x="94" y="58" width="18" height="40" rx="3" fill="#ff4b3a"/>
                    <circle cx="103" cy="40" r="4" fill="#ff4b3a"/>
                    <rect x="82" y="16" width="42" height="17" rx="5" fill="rgba(185,28,28,0.92)"/>
                    <text x="103" y="28" text-anchor="middle" fill="#fff" font-size="9.5" font-family="Manrope, Inter, sans-serif" font-weight="800">ХАЙ</text>
                    <text x="103" y="143" text-anchor="middle" fill="#fca5a5" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">2</text>
                    <!-- Candle 3 -->
                    <line x1="146" y1="72" x2="146" y2="132" stroke="#ff6b5b" stroke-width="2" stroke-linecap="round"/>
                    <rect x="137" y="84" width="18" height="34" rx="3" fill="#ef4444"/>
                    <text x="146" y="143" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">3</text>
                    <text x="103" y="165" text-anchor="middle" fill="#fca5a5" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Центр (2) выше соседей</text>

                    <!-- Panel 2: SWING LOW -->
                    <rect x="213" y="6" width="194" height="173" rx="12" fill="rgba(7,11,22,0.85)" stroke="rgba(74,222,128,0.34)"/>
                    <line x1="229" y1="112" x2="391" y2="112" stroke="rgba(74,222,128,0.55)" stroke-width="1.2" stroke-dasharray="4 3"/>
                    <!-- Candle 1 -->
                    <line x1="267" y1="42" x2="267" y2="98" stroke="#ff6b5b" stroke-width="2" stroke-linecap="round"/>
                    <rect x="258" y="54" width="18" height="32" rx="3" fill="#ef4444"/>
                    <text x="267" y="34" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">1</text>
                    <!-- Candle 2 (Lowest) -->
                    <line x1="310" y1="58" x2="310" y2="128" stroke="#4ade80" stroke-width="2.2" stroke-linecap="round"/>
                    <rect x="301" y="72" width="18" height="38" rx="3" fill="#22c55e"/>
                    <circle cx="310" cy="128" r="4" fill="#22c55e"/>
                    <rect x="289" y="135" width="42" height="17" rx="5" fill="rgba(21,128,61,0.94)"/>
                    <text x="310" y="147" text-anchor="middle" fill="#fff" font-size="9.5" font-family="Manrope, Inter, sans-serif" font-weight="800">ЛОЙ</text>
                    <text x="310" y="34" text-anchor="middle" fill="#86efac" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">2</text>
                    <!-- Candle 3 -->
                    <line x1="353" y1="44" x2="353" y2="100" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/>
                    <rect x="344" y="56" width="18" height="32" rx="3" fill="#22c55e"/>
                    <text x="353" y="34" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">3</text>
                    <text x="310" y="168" text-anchor="middle" fill="#86efac" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">Центр (2) ниже соседей</text>

                    <!-- Panel 3: NOT A SWING -->
                    <rect x="420" y="6" width="194" height="173" rx="12" fill="rgba(7,11,22,0.85)" stroke="rgba(245,158,11,0.42)" stroke-dasharray="5 3"/>
                    <!-- Candle 1 -->
                    <line x1="474" y1="84" x2="474" y2="134" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/>
                    <rect x="465" y="96" width="18" height="28" rx="3" fill="#22c55e"/>
                    <text x="474" y="147" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">1</text>
                    <!-- Candle 2 -->
                    <line x1="517" y1="62" x2="517" y2="112" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/>
                    <rect x="508" y="72" width="18" height="30" rx="3" fill="#22c55e"/>
                    <text x="517" y="147" text-anchor="middle" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">2</text>
                    <!-- Candle 3 (Higher!) -->
                    <line x1="560" y1="36" x2="560" y2="92" stroke="#4ade80" stroke-width="2.2" stroke-linecap="round"/>
                    <rect x="551" y="48" width="18" height="34" rx="3" fill="#34e870"/>
                    <text x="560" y="147" text-anchor="middle" fill="#fcd34d" font-size="10" font-family="JetBrains Mono, monospace" font-weight="700">3 ▲</text>
                    <rect x="472" y="15" width="90" height="18" rx="5" fill="rgba(180,83,9,0.92)"/>
                    <text x="517" y="27.5" text-anchor="middle" fill="#fff" font-size="9.5" font-family="Manrope, Inter, sans-serif" font-weight="800">НЕ СВИНГ (?)</text>
                    <text x="517" y="166" text-anchor="middle" fill="#fde68a" font-size="10.5" font-family="Inter, sans-serif" font-weight="700">3-я выше — пика ещё нет</text>
                </svg>
            </div>
        </div>
    ` : '';

    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>${meta.title}</h2>
                    <p class="card-sub">${meta.subtitle}</p>
                </div>
                <span class="badge badge-purple">${meta.badge}</span>
            </div>

            ${meta.audio ? voicePlayerMarkup('vpLesson', meta.audioLabel) : ''}

            <div class="lesson-split">
                <div class="rule-stack" id="lessonRuleStack">
                    ${meta.rules.map((r, idx) => `
                        <button type="button" class="rule-card ${r.kind} ${idx === 0 ? 'active' : ''}" data-ridx="${idx}">
                            <div class="rule-top">
                                <span class="rule-tag">${r.tag}</span>
                                <span class="rule-cta">${idx === 0 ? '● На графике' : 'Показать пример →'}</span>
                            </div>
                            <h4>${r.title}</h4>
                            <p>${r.text}</p>
                        </button>
                    `).join('')}
                </div>

                <div>
                    <div class="chart-frame">
                        <div class="chart-toolbar">
                            <div class="legend-items">
                                <span id="legBb"><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2.5</span>
                                <span id="legEma"><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                            </div>
                            ${tfSelectorMarkup('lessonTfBar')}
                        </div>
                        <canvas id="lessonCanvas"></canvas>
                        <div class="live-caption" id="lessonCaption">${meta.rules[0].caption}</div>
                    </div>
                    ${layerTourHtml}
                </div>
            </div>

            ${swingRuleHtml}

            <button type="button" class="act-btn btn-primary" id="btnStartPractice">
                Начать практику на реальных графиках →
            </button>
        </section>
    `;

    if (meta.audio) bindVoicePlayer('vpLesson', meta.audio);

    const syncLayerUi = (descHtml) => {
        if (!meta.hasLayerTour) return;
        const chips = document.querySelectorAll('#layerChips .layer-chip');
        chips.forEach(ch => {
            const k = ch.dataset.layer;
            if (k === 'candles') ch.classList.add('on');
            else ch.classList.toggle('on', Boolean(activeLayers[k]));
        });
        const legBb = document.getElementById('legBb');
        const legEma = document.getElementById('legEma');
        if (legBb) legBb.style.opacity = activeLayers.bb ? '1' : '0.32';
        if (legEma) legEma.style.opacity = activeLayers.ema ? '1' : '0.32';
        const descEl = document.getElementById('layerDesc');
        if (descEl && descHtml) descEl.innerHTML = descHtml;
        if (state.lessonEngine) state.lessonEngine.setLayers(activeLayers);
    };

    const stopLayerTour = () => {
        if (state.layerTourTimerId) {
            clearInterval(state.layerTourTimerId);
            state.layerTourTimerId = null;
        }
        const btn = document.getElementById('btnLayerTour');
        if (btn) {
            btn.classList.remove('running');
            btn.textContent = '▶ Тур 30с по слоям';
        }
    };

    const mountDemo = (idx) => {
        activeRuleIdx = idx;
        const rule = meta.rules[idx] || meta.rules[0];
        const demoSc = TRAINER_SCENARIOS.find(s => s.id === rule.demoId) || TRAINER_SCENARIOS[0];
        const useTf = rule.demoTf || state.selectedTf || 's15';
        if (rule.demoTf) {
            state.selectedTf = rule.demoTf;
            const tfBar = document.getElementById('lessonTfBar');
            if (tfBar) tfBar.querySelectorAll('.tf-btn').forEach(b => b.classList.toggle('active', b.dataset.tf === useTf));
        }
        // For rule cards that mention RSI/ADX, make sure those layers are visible so the student sees them
        if (meta.hasLayerTour && idx > 0) {
            stopLayerTour();
            activeLayers = { ema: true, bb: true, rsi: true, adx: true };
            syncLayerUi('<strong>Все слои включены:</strong> можешь отключать любые чипы выше, чтобы сравнить чистый график с индикаторами.');
        }
        if (state.lessonEngine) { state.lessonEngine.destroy(); state.lessonEngine = null; }
        const canvas = document.getElementById('lessonCanvas');
        state.lessonEngine = new PoChartEngine(canvas, demoSc, {
            loopDemo: true,
            demoChoice: rule.demoChoice,
            stake: 2.0,
            tf: useTf,
            speedMult: state.speedMult,
            showHint: true,
            layers: activeLayers,
        });
        state.lessonEngine.triggerPlay(rule.demoChoice);

        const capEl = document.getElementById('lessonCaption');
        if (capEl) capEl.textContent = rule.caption;

        document.querySelectorAll('#lessonRuleStack .rule-card').forEach((card, i) => {
            const isAct = i === idx;
            card.classList.toggle('active', isAct);
            const cta = card.querySelector('.rule-cta');
            if (cta) cta.textContent = isAct ? '● На графике' : 'Показать пример →';
        });
    };

    mountDemo(0);

    if (meta.hasLayerTour) {
        const chipsWrap = document.getElementById('layerChips');
        if (chipsWrap) {
            chipsWrap.addEventListener('click', (e) => {
                const chip = e.target.closest('.layer-chip');
                if (!chip) return;
                sfxClick();
                stopLayerTour();
                const k = chip.dataset.layer;
                if (k === 'candles') {
                    activeLayers = { ema: false, bb: false, rsi: false, adx: false };
                    syncLayerUi(LAYER_TOUR_STEPS[0].desc);
                    return;
                }
                activeLayers[k] = !activeLayers[k];
                const stepDef = LAYER_TOUR_STEPS.find(s => s.key === k);
                syncLayerUi(stepDef ? stepDef.desc : null);
            });
        }
        const tourBtn = document.getElementById('btnLayerTour');
        if (tourBtn) {
            tourBtn.onclick = () => {
                sfxClick();
                if (state.layerTourTimerId) {
                    stopLayerTour();
                    return;
                }
                activeLayerStepIdx = 0;
                const applyStep = (i) => {
                    const st = LAYER_TOUR_STEPS[i];
                    activeLayers = Object.assign({}, st.layers);
                    syncLayerUi(st.desc);
                    tourBtn.classList.add('running');
                    tourBtn.textContent = `■ Шаг ${i + 1}/5 · Стоп`;
                };
                applyStep(0);
                state.layerTourTimerId = setInterval(() => {
                    activeLayerStepIdx++;
                    if (activeLayerStepIdx >= LAYER_TOUR_STEPS.length) {
                        stopLayerTour();
                        return;
                    }
                    applyStep(activeLayerStepIdx);
                }, 6000);
            };
        }
    }

    document.getElementById('lessonRuleStack').addEventListener('click', (e) => {
        const card = e.target.closest('.rule-card');
        if (!card) return;
        const idx = Number(card.dataset.ridx);
        if (Number.isNaN(idx) || idx === activeRuleIdx) return;
        sfxClick();
        mountDemo(idx);
    });

    bindTfSelector('lessonTfBar', () => state.lessonEngine);

    document.getElementById('btnStartPractice').onclick = () => {
        sfxClick();
        startPractice(mod);
    };
}

function renderSkillMapMarkup() {
    const defs = [
        { k: 'structure', name: 'Структура рынка и MTF', mod: 'structure' },
        { k: 'levels', name: 'Уровни и ложный пробой', mod: 'walls' },
        { k: 'impulse', name: 'Паровоз и откат к EMA', mod: 'train' },
        { k: 'noise', name: 'Фильтр пилы и спайков', mod: 'noise' },
        { k: 'timing', name: 'Тайминг и микро-откат +2с', mod: 'timing' },
        { k: 'discipline', name: 'Общая дисциплина', mod: 'exam' },
    ];
    return `
        <div class="skill-list">
            ${defs.map(d => {
                const s = state.skills[d.k] || { ok: 0, tot: 0 };
                const pct = s.tot > 0 ? Math.round((s.ok / s.tot) * 100) : null;
                const col = pct === null ? 'var(--muted)' : (pct >= 75 ? 'var(--green)' : (pct >= 55 ? 'var(--amber)' : 'var(--red)'));
                return `
                    <div class="skill-row">
                        <div class="skill-meta">
                            <span>${d.name}</span>
                            <strong style="color:${col}">${pct === null ? 'нет данных' : `${pct}% (${s.ok}/${s.tot})`}</strong>
                        </div>
                        <div class="cp-track"><div class="cp-fill" style="width:${pct ?? 0}%;background:${col}"></div></div>
                    </div>
                `;
            }).join('')}
        </div>
    `;
}

function renderExamIntro() {
    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Арена трейдера · Экзамен и Свободный режим</h2>
                    <p class="card-sub">Все 8 реальных сценариев рынка вперемешку: уровни, ложный пробой, паровоз, откат к EMA, флэт-пила, спайк и тайминг +2с.</p>
                </div>
                <span class="badge badge-amber">${TRAINER_SCENARIOS.length} реальных графиков</span>
            </div>

            <div class="arena-switch" role="tablist">
                <button type="button" class="arena-tab ${state.arenaMode === 'exam' ? 'active' : ''}" id="tabArenaExam">Экзамен $100 (15 сделок)</button>
                <button type="button" class="arena-tab ${state.arenaMode === 'free' ? 'active' : ''}" id="tabArenaFree">∞ Свободная тренировка</button>
            </div>

            ${voicePlayerMarkup('vpExam', 'Голосовой разбор · Арена и экзамен')}

            ${state.arenaMode === 'exam' ? `
            <div class="setup-grid">
                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-amber">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        </div>
                        <h3>Условия экзамена</h3>
                    </div>
                    <ul class="clean-list">
                        <li>Виртуальный баланс: <strong>$100.00</strong>, фиксированная ставка <strong>$2.00</strong> (2%).</li>
                        <li><strong>15 реальных ситуаций</strong> по всем 8 рыночным сценариям без подсказок.</li>
                        <li>Таймфрейм (<span class="code-chip">S5–M1</span>) и темп (<span class="code-chip">1x / 3x</span>) переключаются прямо в терминале.</li>
                    </ul>
                </div>
                <div class="info-box">
                    <div class="info-head">
                        <div class="icon-box icon-green">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
                        </div>
                        <h3>Твоя карта навыков</h3>
                    </div>
                    ${renderSkillMapMarkup()}
                </div>
            </div>
            <button type="button" class="act-btn btn-primary" id="btnStartExam">
                Начать экзамен ($100 банк · 15 сделок) →
            </button>
            ` : `
            <div class="info-box">
                <div class="info-head">
                    <div class="icon-box icon-cyan">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                    </div>
                    <h3>Бесконечный тренажёр без таймера</h3>
                </div>
                <p class="info-desc">Случайный поток из всех ${TRAINER_SCENARIOS.length} реальных графиков с живым счётчиком точности, серии и спасённых денег. Внутри можно включить режим «Чистый график» (3 кнопки: КУПИТЬ / ПРОДАТЬ / ПРОПУСТИТЬ) для самостоятельного чтения структуры без подсказки бота.</p>
                ${renderSkillMapMarkup()}
            </div>
            <button type="button" class="act-btn btn-primary" id="btnStartFree">
                Запустить свободную тренировку (${TRAINER_SCENARIOS.length} графиков) →
            </button>
            `}

            ${state.mistakeIds.length > 0 ? `
            <button type="button" class="act-btn btn-mistakes" id="btnArenaMistakes">
                Закрепить мои ошибки (${state.mistakeIds.length}) →
            </button>` : ''}
        </section>
    `;
    bindVoicePlayer('vpExam', '/audio/trainer/exam.mp3');
    document.getElementById('tabArenaExam').onclick = () => { sfxClick(); state.arenaMode = 'exam'; renderExamIntro(); };
    document.getElementById('tabArenaFree').onclick = () => { sfxClick(); state.arenaMode = 'free'; renderExamIntro(); };
    const bExam = document.getElementById('btnStartExam');
    if (bExam) bExam.onclick = () => { sfxClick(); state.arenaMode = 'exam'; startPractice('exam'); };
    const bFree = document.getElementById('btnStartFree');
    if (bFree) bFree.onclick = () => { sfxClick(); state.arenaMode = 'free'; startFreeRound(); };
    const bMist = document.getElementById('btnArenaMistakes');
    if (bMist) bMist.onclick = () => { sfxClick(); startMistakeDrill(state.mistakeIds); };
}

// ==================== INTERACTIVE PRACTICE ARENA ====================
function startPractice(mod) {
    state.isMistakeDrill = false;
    state.roundMistakeIds = [];
    state.cases = TRAINER_SCENARIOS.filter(s => s.module === mod);
    state.caseIdx = 0;
    state.correctCount = 0;
    state.totalCount = state.cases.length;
    state.balance = 100.0;
    state.savedBySkip = 0.0;
    state.mistakesByTag = {};
    state.view = 'practice';
    renderPracticeView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function startMistakeDrill(ids) {
    const idSet = new Set(ids || []);
    const list = TRAINER_SCENARIOS.filter(s => idSet.has(s.id));
    if (!list.length) {
        startFreeRound();
        return;
    }
    state.isMistakeDrill = true;
    state.roundMistakeIds = [];
    state.cases = list;
    state.caseIdx = 0;
    state.correctCount = 0;
    state.totalCount = list.length;
    state.balance = 100.0;
    state.savedBySkip = 0.0;
    state.mistakesByTag = {};
    state.view = 'practice';
    renderPracticeView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function pickNextFreeScenario() {
    const filter = state.freeRegimeFilter || 'all';
    const matching = filter === 'all'
        ? TRAINER_SCENARIOS
        : TRAINER_SCENARIOS.filter(s => computeMarketRegime(s).cls === filter);
    const source = matching.length > 0 ? matching : TRAINER_SCENARIOS;
    const validIds = new Set(source.map(s => s.id));
    state.freeDeck = (state.freeDeck || []).filter(id => validIds.has(id));
    if (state.freeDeck.length === 0) {
        const ids = source.map(s => s.id);
        for (let i = ids.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [ids[i], ids[j]] = [ids[j], ids[i]];
        }
        // Avoid immediate repeat across deck boundary
        if (ids.length > 1 && ids[ids.length - 1] === state.freeLastId) {
            [ids[0], ids[ids.length - 1]] = [ids[ids.length - 1], ids[0]];
        }
        state.freeDeck = ids;
    }
    const nextId = state.freeDeck.pop();
    const chosen = source.find(s => s.id === nextId) || source[0];
    state.freeLastId = chosen.id;
    return chosen;
}

function startFreeRound() {
    state.isMistakeDrill = false;
    state.cases = [pickNextFreeScenario()];
    state.caseIdx = 0;
    state.view = 'practice';
    renderPracticeView();
}

function renderPracticeView() {
    cleanupEngines();
    const sc = state.cases[state.caseIdx];
    if (!sc) {
        state.view = 'summary';
        renderSummaryView();
        return;
    }

    state.answered = false;
    state.hintUsed = false;
    const isDrill = Boolean(state.isMistakeDrill);
    const isExam = !isDrill && state.module === 'exam' && state.arenaMode === 'exam';
    const isFree = !isDrill && state.module === 'exam' && state.arenaMode === 'free';
    const canBlind = isFree || state.module === 'structure';
    const isBlind = canBlind && state.freeBlindMode;
    const canHint = isDrill || (!isExam && !isFree);
    const nativeTf = sc.tf || 's15';
    const activeTfKey = state.selectedTf || nativeTf;
    const activeSeries = (sc.tfSeries && sc.tfSeries[activeTfKey])
        ? sc.tfSeries[activeTfKey]
        : { preCount: sc.preCount, candles: sc.candles };
    const liveInds = computeIndicators(activeSeries.candles);
    const liveIdx = Math.max(0, Math.min(activeSeries.candles.length - 1, (activeSeries.preCount || 24) - 1));
    const curRsi = Math.round(liveInds.rsi[liveIdx]);
    const curAdx = Math.round(liveInds.adx[liveIdx]);
    const regime = computeMarketRegime(sc);
    const freeWr = state.freeTotal > 0 ? Math.round((state.freeCorrect / state.freeTotal) * 100) : 0;

    const rsiExplain = curRsi >= 70
        ? `<strong>RSI ${curRsi} (перегрев &gt;70):</strong> цена росла быстро. Внимание: при ADX &gt; 25 высокий RSI означает сильный тренд — продавать без тени торможения опасно!`
        : (curRsi <= 30
            ? `<strong>RSI ${curRsi} (перепроданность &lt;30):</strong> цена падала быстро. При ADX &gt; 25 низкий RSI означает сильный тренд вниз — не лови падающий нож без тени.`
            : `<strong>RSI ${curRsi} (нейтральная зона 30–70):</strong> рынок без сильного перегрева, ход цены свободный.`);
    const adxExplain = curAdx >= 25
        ? `<strong>ADX ${curAdx} (сильный тренд &gt;25):</strong> на рынке активный импульс — работать против него без явной тени торможения рискованно.`
        : (curAdx < 20
            ? `<strong>ADX ${curAdx} (боковик/пила &lt;20):</strong> тренда нет, цена часто пилит в узком коридоре — будь осторожен.`
            : `<strong>ADX ${curAdx} (умеренный 20–25):</strong> спокойное рабочее движение без крайностей.`);
    const beWr = (100 / (100 + sc.payout) * 100).toFixed(1);
    const botActionBtn = sc.botDir === 'BUY'
        ? `<button type="button" class="act-btn btn-buy" id="btnEnterBot">▲ ВОЙТИ ВВЕРХ (по боту)</button>`
        : `<button type="button" class="act-btn btn-put" id="btnEnterBot">▼ ВОЙТИ ВНИЗ (по боту)</button>`;

    const root = document.getElementById('appRoot');
    root.innerHTML = `
        ${isExam ? `
        <div class="exam-hud">
            <div class="hud-box"><div class="lbl">Баланс</div><div class="val" id="hudBal">$${state.balance.toFixed(2)}</div></div>
            <div class="hud-box"><div class="lbl">Сделка</div><div class="val">${state.caseIdx + 1} / ${state.cases.length}</div></div>
            <div class="hud-box"><div class="lbl">Спасено</div><div class="val" id="hudSaved" style="color:var(--green)">+$${state.savedBySkip.toFixed(2)}</div></div>
            <div class="hud-box"><div class="lbl">Таймер</div><div class="val" id="hudTimer" style="color:var(--amber)">12с</div></div>
        </div>` : ''}

        ${isFree ? `
        <div class="exam-hud">
            <div class="hud-box"><div class="lbl">Точность</div><div class="val" id="hudFreeWr" style="color:${freeWr >= 70 ? 'var(--green)' : 'var(--text)'}">${freeWr}%</div></div>
            <div class="hud-box"><div class="lbl">Сделок</div><div class="val" id="hudFreeTot">${state.freeTotal}</div></div>
            <div class="hud-box"><div class="lbl">Серия</div><div class="val" id="hudFreeStreak" style="color:var(--cyan)">${state.freeStreak} <span style="font-size:12px;color:var(--muted)">(топ ${state.freeBestStreak})</span></div></div>
            <div class="hud-box"><div class="lbl">Спасено</div><div class="val" id="hudFreeSaved" style="color:var(--green)">+$${state.freeSaved.toFixed(2)}</div></div>
        </div>` : ''}

        <section class="card">
            <div class="arena-header">
                <span class="badge ${isDrill ? 'badge-amber' : 'badge-purple'}" id="caseBadge">${isDrill ? `Работа над ошибками · ${state.caseIdx + 1} / ${state.cases.length}` : (isFree ? `Свободный режим · Кейс #${state.freeTotal + 1}` : `Кейс ${state.caseIdx + 1} / ${state.cases.length} · Оцени график`)}</span>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                    ${canHint ? `
                    <button type="button" class="pill-btn" id="btnToggleHint" title="Подсветить ключевой паттерн прямо на графике">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                        <span>Подсказка</span>
                    </button>` : ''}
                    ${canBlind ? `
                    <button type="button" class="pill-btn ${isBlind ? 'active' : ''}" id="btnBlindMode">
                        <span>${isBlind ? 'Чистый график: ВКЛ' : 'Чистый график'}</span>
                    </button>` : ''}
                    ${isFree ? `<button type="button" class="pill-btn" id="btnResetFree">Сбросить счёт</button>` : `<button type="button" class="pill-btn" id="btnBackLesson">← К правилу</button>`}
                </div>
            </div>

            ${isFree ? `
            <div class="regime-filter-bar" id="freeRegimeBar" aria-label="Фильтр состояния рынка">
                ${[
                    { k: 'all', lbl: 'Все рынки' },
                    { k: 'vol-calm', lbl: 'Спокойный' },
                    { k: 'vol-trend', lbl: 'Тренд' },
                    { k: 'vol-high', lbl: 'Волатильный' },
                    { k: 'vol-low', lbl: 'Сжатие' },
                ].map(item => {
                    const cnt = item.k === 'all'
                        ? TRAINER_SCENARIOS.length
                        : TRAINER_SCENARIOS.filter(x => computeMarketRegime(x).cls === item.k).length;
                    return `<button type="button" class="rf-chip ${state.freeRegimeFilter === item.k ? 'active' : ''}" data-rf="${item.k}">${item.lbl} <span>${cnt}</span></button>`;
                }).join('')}
            </div>` : ''}

            <div class="signal-strip">
                <div class="sig-cell">
                    <div class="lbl">Актив</div>
                    <div class="val">${sc.pair}</div>
                </div>
                <div class="sig-cell">
                    <div class="lbl">Таймфрейм</div>
                    <div class="val" id="sigTfVal">${state.selectedTf.toUpperCase()}</div>
                </div>
                <div class="sig-cell ${isBlind ? '' : (sc.botDir === 'BUY' ? 'buy' : 'put')}" id="sigBotCell">
                    <div class="lbl">Сигнал бота</div>
                    <div class="val" id="sigBotVal">${isBlind ? 'Скрыт · Price Action' : `${sc.botDir === 'BUY' ? '▲ ВВЕРХ' : '▼ ВНИЗ'} ${sc.botProb}%`}</div>
                </div>
                <button type="button" class="sig-cell sig-info-btn" id="btnPayoutHelp" aria-expanded="false">
                    <div class="sig-lbl-row"><span class="lbl">Выплата</span><span class="sig-help-dot">?</span></div>
                    <div class="val">${sc.payout}%</div>
                </button>
                <button type="button" class="sig-cell sig-info-btn" id="btnIndHelp" aria-expanded="false">
                    <div class="sig-lbl-row"><span class="lbl">RSI / ADX</span><span class="sig-help-dot">?</span></div>
                    <div class="val" id="sigRsiAdxVal"><span style="color:${curRsi >= 70 ? '#ff6b5b' : (curRsi <= 30 ? '#4ade80' : 'inherit')}">${curRsi}</span> / <span style="color:${curAdx >= 25 ? '#fbbf24' : 'inherit'}">${curAdx}</span></div>
                </button>
            </div>

            <div class="ind-popover" id="indPopover" role="region" aria-live="polite">
                <div class="ind-popover-head">
                    <strong id="indPopoverTitle">Расшифровка индикаторов</strong>
                    <button type="button" class="ind-popover-close" id="btnClosePopover" aria-label="Закрыть подсказку">✕</button>
                </div>
                <div id="indPopoverBody"></div>
            </div>

            <div class="chart-frame">
                <div class="chart-toolbar">
                    <div class="legend-items">
                        <span class="vol-pill ${regime.cls}" title="Фактическая волатильность последних 5 свечей относительно предыдущего диапазона">Рынок: ${regime.label} (${regime.ratio.toFixed(1)}x)</span>
                        <span><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2.5</span>
                        <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        <span><i class="lg-dot" style="background:#8b5cf6"></i>Вход бота</span>
                        ${Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7 ? '<span><i class="lg-dot" style="background:#fbbf24"></i>Цена +2с</span>' : ''}
                    </div>
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                        ${tfSelectorMarkup('practiceTfBar')}
                        <span class="status-pill" id="chartStatus" style="color:#a78bfa">● Ожидание решения</span>
                    </div>
                </div>
                <div class="tf-mtf-notice ${state.selectedTf !== nativeTf ? 'show' : ''}" id="tfMtfNotice">
                    <span id="tfMtfText">Обзор старшего/младшего TF (<strong>${state.selectedTf.toUpperCase()}</strong>) — сама сделка откроется на таймфрейме сигнала (<strong>${nativeTf.toUpperCase()}</strong>).</span>
                    <button type="button" class="tf-mtf-back" id="btnBackNativeTf">Вернуться на ${nativeTf.toUpperCase()}</button>
                </div>
                <canvas id="trainerCanvas"></canvas>
            </div>

            <div class="prompt-banner">${isBlind ? 'Режим чистого графика: оцени структуру (HH/HL), старший TF M1, уровни и индикаторы сам — КУПИТЬ, ПРОДАТЬ или ПРОПУСТИТЬ?' : sc.prompt}</div>

            ${isBlind ? `
            <div class="action-row">
                <button type="button" class="act-btn btn-buy" id="btnBuy">▲ КУПИТЬ</button>
                <button type="button" class="act-btn btn-put" id="btnPut">▼ ПРОДАТЬ</button>
                <button type="button" class="act-btn btn-skip" id="btnSkip">ПРОПУСТИТЬ</button>
            </div>` : `
            <div class="action-row two-cols">
                ${botActionBtn}
                <button type="button" class="act-btn btn-skip" id="btnSkip">ПРОПУСТИТЬ (фильтр)</button>
            </div>`}

            <div class="feedback-box" id="caseFeedback">
                <div class="feedback-title" id="fbTitle"></div>
                <div class="feedback-text" id="fbText"></div>
                <button type="button" class="act-btn btn-primary" id="btnNextCase">
                    ${isFree ? 'Следующий случайный график →' : (state.caseIdx + 1 < state.cases.length ? 'Следующий график →' : 'Посмотреть итог →')}
                </button>
            </div>
        </section>
    `;

    const canvas = document.getElementById('trainerCanvas');
    state.chartEngine = new PoChartEngine(canvas, sc, {
        stake: state.stake,
        tf: state.selectedTf,
    });

    const updateMtfNotice = (tf) => {
        const notice = document.getElementById('tfMtfNotice');
        const txt = document.getElementById('tfMtfText');
        if (!notice) return;
        const isOther = tf !== nativeTf;
        notice.classList.toggle('show', isOther && !state.answered);
        if (txt && isOther) {
            txt.innerHTML = `Обзор <strong>${tf.toUpperCase()}</strong> (MTF) — сама сделка откроется на таймфрейме сигнала (<strong>${nativeTf.toUpperCase()}</strong>).`;
        }
    };

    const syncRsiAdxCell = () => {
        const raCell = document.getElementById('sigRsiAdxVal');
        if (raCell && state.chartEngine && state.chartEngine.inds) {
            const idx = Math.max(0, state.chartEngine.preCount - 1);
            const r = Math.round(state.chartEngine.inds.rsi[idx]);
            const a = Math.round(state.chartEngine.inds.adx[idx]);
            raCell.innerHTML = `<span style="color:${r >= 70 ? '#ff6b5b' : (r <= 30 ? '#4ade80' : 'inherit')}">${r}</span> / <span style="color:${a >= 25 ? '#fbbf24' : 'inherit'}">${a}</span>`;
        }
    };

    bindTfSelector('practiceTfBar', () => state.chartEngine, (tf) => {
        const tfCell = document.getElementById('sigTfVal');
        if (tfCell) tfCell.textContent = tf.toUpperCase();
        updateMtfNotice(tf);
        syncRsiAdxCell();
    });

    const btnBackNativeTf = document.getElementById('btnBackNativeTf');
    if (btnBackNativeTf) {
        btnBackNativeTf.onclick = () => {
            sfxClick();
            state.selectedTf = nativeTf;
            if (state.chartEngine) state.chartEngine.setTimeframe(nativeTf);
            const tfBar = document.getElementById('practiceTfBar');
            if (tfBar) tfBar.querySelectorAll('.tf-btn').forEach(b => b.classList.toggle('active', b.dataset.tf === nativeTf));
            const tfCell = document.getElementById('sigTfVal');
            if (tfCell) tfCell.textContent = nativeTf.toUpperCase();
            updateMtfNotice(nativeTf);
            syncRsiAdxCell();
        };
    }

    // Clickable mobile-friendly popovers for RSI/ADX & Payout
    const popover = document.getElementById('indPopover');
    const popTitle = document.getElementById('indPopoverTitle');
    const popBody = document.getElementById('indPopoverBody');
    const btnIndHelp = document.getElementById('btnIndHelp');
    const btnPayoutHelp = document.getElementById('btnPayoutHelp');
    const btnClosePopover = document.getElementById('btnClosePopover');
    let activePopKind = null;

    const closePop = () => {
        activePopKind = null;
        if (popover) popover.classList.remove('open');
        if (btnIndHelp) { btnIndHelp.classList.remove('open'); btnIndHelp.setAttribute('aria-expanded', 'false'); }
        if (btnPayoutHelp) { btnPayoutHelp.classList.remove('open'); btnPayoutHelp.setAttribute('aria-expanded', 'false'); }
    };
    const togglePop = (kind) => {
        sfxClick();
        if (activePopKind === kind) { closePop(); return; }
        closePop();
        activePopKind = kind;
        if (!popover || !popTitle || !popBody) return;
        if (kind === 'ind') {
            popTitle.textContent = `Как читать RSI ${sc.rsi} и ADX ${sc.adx} на этом графике`;
            popBody.innerHTML = `<ul><li>${rsiExplain}</li><li>${adxExplain}</li></ul>`;
            if (btnIndHelp) { btnIndHelp.classList.add('open'); btnIndHelp.setAttribute('aria-expanded', 'true'); }
        } else {
            popTitle.textContent = `Математика выплаты ${sc.payout}%`;
            popBody.innerHTML = `<ul><li><strong>Точка безубыточности:</strong> <span class="code-chip">${beWr}%</span> — нужно выигрывать чаще этой цифры, чтобы расти на дистанции.</li><li><strong>Прибыль со ставки $${state.stake.toFixed(2)}:</strong> +$${(state.stake * sc.payout / 100).toFixed(2)} при плюсе и −$${state.stake.toFixed(2)} при минусе.</li></ul>`;
            if (btnPayoutHelp) { btnPayoutHelp.classList.add('open'); btnPayoutHelp.setAttribute('aria-expanded', 'true'); }
        }
        popover.classList.add('open');
    };
    if (btnIndHelp) btnIndHelp.onclick = () => togglePop('ind');
    if (btnPayoutHelp) btnPayoutHelp.onclick = () => togglePop('payout');
    if (btnClosePopover) btnClosePopover.onclick = () => { sfxClick(); closePop(); };

    const btnBack = document.getElementById('btnBackLesson');
    if (btnBack) {
        btnBack.onclick = () => {
            sfxClick();
            state.view = 'lesson';
            renderApp();
        };
    }
    const btnHint = document.getElementById('btnToggleHint');
    if (btnHint) {
        btnHint.onclick = () => {
            sfxClick();
            state.hintUsed = !state.hintUsed;
            btnHint.classList.toggle('hint-active', state.hintUsed);
            if (state.chartEngine) state.chartEngine.setHint(state.hintUsed);
        };
    }
    const btnBlind = document.getElementById('btnBlindMode');
    if (btnBlind) {
        btnBlind.onclick = () => {
            sfxClick();
            state.freeBlindMode = !state.freeBlindMode;
            renderPracticeView();
        };
    }
    const btnResetFree = document.getElementById('btnResetFree');
    if (btnResetFree) {
        btnResetFree.onclick = () => {
            sfxClick();
            state.freeTotal = 0; state.freeCorrect = 0; state.freeStreak = 0; state.freeBestStreak = 0; state.freeSaved = 0;
            state.freeDeck = [];
            startFreeRound();
        };
    }
    const rfBar = document.getElementById('freeRegimeBar');
    if (rfBar) {
        rfBar.addEventListener('click', (e) => {
            const btn = e.target.closest('.rf-chip');
            if (!btn) return;
            const rf = btn.dataset.rf;
            if (!rf || rf === state.freeRegimeFilter) return;
            sfxClick();
            state.freeRegimeFilter = rf;
            state.freeDeck = [];
            startFreeRound();
        });
    }
    const btnBuy = document.getElementById('btnBuy');
    const btnPut = document.getElementById('btnPut');
    const btnEnterBot = document.getElementById('btnEnterBot');
    if (btnBuy) btnBuy.onclick = () => handleDecision('BUY');
    if (btnPut) btnPut.onclick = () => handleDecision('PUT');
    if (btnEnterBot) btnEnterBot.onclick = () => handleDecision(sc.botDir);
    document.getElementById('btnSkip').onclick = () => handleDecision('SKIP');
    document.getElementById('btnNextCase').onclick = () => {
        sfxClick();
        if (isFree) {
            startFreeRound();
        } else {
            state.caseIdx++;
            renderPracticeView();
        }
    };

    if (isExam) {
        state.timeLeft = 12;
        state.timerId = setInterval(() => {
            state.timeLeft--;
            const el = document.getElementById('hudTimer');
            if (el) {
                el.textContent = `${Math.max(0, state.timeLeft)}с`;
                el.style.color = state.timeLeft <= 3 ? 'var(--red)' : 'var(--amber)';
            }
            if (state.timeLeft <= 0) {
                clearInterval(state.timerId);
                state.timerId = null;
                if (!state.answered) handleDecision('SKIP', true);
            }
        }, 1000);
    }
}

function handleDecision(choice, timedOut = false) {
    if (state.answered) return;
    state.answered = true;
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }

    ['btnBuy', 'btnPut', 'btnEnterBot', 'btnSkip'].forEach(id => {
        const b = document.getElementById(id);
        if (b) b.disabled = true;
    });
    if (choice === 'SKIP') sfxClick(); else sfxOrder();

    const sc = state.cases[state.caseIdx];
    // Lock expiry execution to the signal's native timeframe and explicitly notify if switched from MTF view
    const nativeTf = sc.tf || 's15';
    const switchedFromOtherTf = state.selectedTf !== nativeTf;
    if (switchedFromOtherTf) {
        state.selectedTf = nativeTf;
        if (state.chartEngine) state.chartEngine.setTimeframe(nativeTf);
        const tfBar = document.getElementById('practiceTfBar');
        if (tfBar) tfBar.querySelectorAll('.tf-btn').forEach(b => b.classList.toggle('active', b.dataset.tf === nativeTf));
        const tfCell = document.getElementById('sigTfVal');
        if (tfCell) tfCell.textContent = nativeTf.toUpperCase();
    }
    const notice = document.getElementById('tfMtfNotice');
    if (notice) notice.classList.remove('show');

    const statusEl = document.getElementById('chartStatus');
    if (statusEl) {
        const tfPrefix = switchedFromOtherTf ? `Переключено на ${nativeTf.toUpperCase()} (TF сигнала) · ` : '';
        statusEl.textContent = choice === 'SKIP'
            ? `● ${tfPrefix}Пропуск · смотрим закрытие (${TF_SECONDS[nativeTf]}с)`
            : `● ${tfPrefix}Сделка открыта · экспирация ${nativeTf.toUpperCase()} (${TF_SECONDS[nativeTf]}с)`;
        statusEl.style.color = '#fbbf24';
    }

    if (state.chartEngine) {
        if (choice === 'SKIP') state.chartEngine.setSpeed(Math.max(state.speedMult, 3));
        state.chartEngine.options.onExpiryDone = () => {
            finalizeCase(sc, choice, timedOut);
        };
        state.chartEngine.triggerPlay(choice);
    }
}

function finalizeCase(sc, choice, timedOut) {
    const exitPx = state.chartEngine ? state.chartEngine.getExpiryClosePrice() : sc.candles[sc.preCount][3];
    const userEntry = sc.userEntryPrice;
    const isDecisionRight = choice === sc.expected;

    let tradeWon = null;
    let pnlDelta = 0;
    if (choice === 'BUY' || choice === 'PUT') {
        tradeWon = choice === 'BUY' ? exitPx > userEntry : exitPx < userEntry;
        pnlDelta = tradeWon ? state.stake * (sc.payout / 100) : -state.stake;
        state.balance = Math.max(0, state.balance + pnlDelta);
    } else if (choice === 'SKIP' && sc.expected === 'SKIP') {
        state.savedBySkip += state.stake;
    }

    recordSkill(sc.skill, isDecisionRight);
    recordMistake(sc.id, isDecisionRight);

    if (isDecisionRight) {
        state.correctCount++;
        if (choice === 'SKIP') sfxSkipOk(); else sfxWin();
    } else {
        sfxLoss();
        state.mistakesByTag[sc.tag] = (state.mistakesByTag[sc.tag] || 0) + 1;
    }

    if (state.module === 'exam' && state.arenaMode === 'free') {
        state.freeTotal++;
        if (isDecisionRight) {
            state.freeCorrect++;
            state.freeStreak++;
            state.freeBestStreak = Math.max(state.freeBestStreak, state.freeStreak);
            if (choice === 'SKIP') state.freeSaved += state.stake;
        } else {
            state.freeStreak = 0;
        }
        const wr = Math.round((state.freeCorrect / Math.max(1, state.freeTotal)) * 100);
        const eWr = document.getElementById('hudFreeWr');
        const eTot = document.getElementById('hudFreeTot');
        const eStr = document.getElementById('hudFreeStreak');
        const eSav = document.getElementById('hudFreeSaved');
        if (eWr) { eWr.textContent = `${wr}%`; eWr.style.color = wr >= 70 ? 'var(--green)' : 'var(--amber)'; }
        if (eTot) eTot.textContent = String(state.freeTotal);
        if (eStr) eStr.innerHTML = `${state.freeStreak} <span style="font-size:12px;color:var(--muted)">(топ ${state.freeBestStreak})</span>`;
        if (eSav) eSav.textContent = `+$${state.freeSaved.toFixed(2)}`;
    }

    const hudBal = document.getElementById('hudBal');
    if (hudBal) hudBal.textContent = `$${state.balance.toFixed(2)}`;
    const hudSaved = document.getElementById('hudSaved');
    if (hudSaved) hudSaved.textContent = `+$${state.savedBySkip.toFixed(2)}`;

    const statusEl = document.getElementById('chartStatus');
    if (statusEl) {
        if (choice === 'SKIP') {
            statusEl.textContent = isDecisionRight ? '● Пропуск спас ставку' : '● Цена ушла по сигналу';
            statusEl.style.color = isDecisionRight ? '#4ade80' : '#fcd34d';
        } else {
            statusEl.textContent = tradeWon ? `● ПЛЮС (+$${pnlDelta.toFixed(2)})` : `● МИНУС (-$${state.stake.toFixed(2)})`;
            statusEl.style.color = tradeWon ? '#4ade80' : '#ff6b5b';
        }
    }

    const badgeEl = document.getElementById('caseBadge');
    if (badgeEl) badgeEl.textContent = `Паттерн: ${sc.title}`;
    const sigBotVal = document.getElementById('sigBotVal');
    const sigBotCell = document.getElementById('sigBotCell');
    if (sigBotVal) sigBotVal.textContent = `${sc.botDir === 'BUY' ? '▲ ВВЕРХ' : '▼ ВНИЗ'} ${sc.botProb}%`;
    if (sigBotCell) sigBotCell.className = `sig-cell ${sc.botDir === 'BUY' ? 'buy' : 'put'}`;

    const fb = document.getElementById('caseFeedback');
    if (!fb) return;
    fb.className = `feedback-box show ${isDecisionRight ? 'ok' : 'bad'}`;
    const titleEl = document.getElementById('fbTitle');
    const textEl = document.getElementById('fbText');

    const prefix = timedOut ? 'Время вышло (автопропуск). ' : '';
    if (isDecisionRight) {
        titleEl.textContent = choice === 'SKIP' ? 'Отличный пропуск' : 'Точный вход';
        textEl.textContent = prefix + sc.explainOk;
    } else {
        titleEl.textContent = `Ошибка · верное решение: ${sc.expected === 'SKIP' ? 'ПРОПУСТИТЬ' : (sc.expected === 'BUY' ? 'КУПИТЬ' : 'ПРОДАТЬ')}`;
        textEl.textContent = prefix + sc.explainBad;
    }
}

// ==================== SUMMARY VIEW ====================
function renderSummaryView() {
    cleanupEngines();
    const pct = Math.round((state.correctCount / Math.max(1, state.totalCount)) * 100);
    if (pct >= 60) {
        state.progress[state.module] = true;
        saveProgress();
    }

    const tagNames = {
        trend_up: 'Чтение восходящего тренда (HH/HL)',
        trend_down: 'Чтение нисходящего тренда (LH/LL)',
        mtf_conflict: 'Игнор старшего таймфрейма (M1)',
        range_box: 'Торговля в боковике без тренда (ADX < 20)',
        rsi_trap: 'Продажа по перегретому RSI против сильного тренда',
        wall: 'Вход в потолок или пол',
        fakeout: 'Ложный пробой (Fakeout)',
        train: 'Вход против паровоза без теней',
        ema_pullback: 'Пропуск здорового отката к EMA',
        chop: 'Торговля в флэт-пиле (доджи)',
        spike: 'Вход сразу после аномального спайка',
        chase: 'Поздний вход после рывка +2с',
        good: 'Пропуск чистых рабочих сигналов',
    };
    const topMistake = Object.entries(state.mistakesByTag).sort((a, b) => b[1] - a[1])[0];
    const nextModMap = { structure: 'walls', walls: 'train', train: 'noise', noise: 'timing', timing: 'exam', exam: 'exam' };
    const nextMod = nextModMap[state.module] || 'exam';

    const pnl = state.balance - 100.0;
    const rank = pct >= 90 ? 'Снайпер ValutaBot' : (pct >= 75 ? 'Уверенный результат' : 'Стоит закрепить ещё раунд');

    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>${rank}</h2>
                    <p class="card-sub">Итоги раунда по реальным рыночным сценариям</p>
                </div>
                <span class="badge ${pct >= 75 ? 'badge-green' : 'badge-amber'}">${state.correctCount} / ${state.totalCount} (${pct}%)</span>
            </div>

            <div class="summary-grid ${state.module === 'exam' ? '' : 'cols-2'}">
                <div class="hud-box">
                    <div class="lbl">Точность</div>
                    <div class="val" style="color:${pct >= 75 ? 'var(--green)' : 'var(--amber)'}">${pct}%</div>
                </div>
                <div class="hud-box">
                    <div class="lbl">Спасено</div>
                    <div class="val" style="color:var(--green)">+$${state.savedBySkip.toFixed(2)}</div>
                </div>
                ${state.module === 'exam' ? `
                <div class="hud-box">
                    <div class="lbl">Итоговый баланс</div>
                    <div class="val">$${state.balance.toFixed(2)}</div>
                </div>
                <div class="hud-box">
                    <div class="lbl">Чистый PnL</div>
                    <div class="val" style="color:${pnl >= 0 ? 'var(--green)' : 'var(--red)'}">${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}</div>
                </div>` : ''}
            </div>

            ${state.module === 'exam' && pct >= 70 ? `
            <div class="cta-bridge">
                <div>
                    <h3>Ты готов к реальным сигналам TradeAI</h3>
                    <p>Точность <strong>${pct}%</strong> и <strong>+$${state.savedBySkip.toFixed(2)}</strong> спасённых пропусками — отличная дисциплина. Переходи в TradeAI, чтобы применять навыки на реальных сигналах бота.</p>
                </div>
                <button type="button" class="act-btn btn-buy" style="padding:12px 18px" id="btnBridgeOpenBot">Открыть TradeAI →</button>
            </div>` : ''}

            <div class="info-box" style="margin-bottom:14px">
                <div class="info-head">
                    <div class="icon-box icon-purple">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                    </div>
                    <h3>Диагностика</h3>
                </div>
                <p style="font-size:13.5px;color:var(--text-2);margin-bottom:10px">
                    ${topMistake
                        ? `Чаще всего ошибка встречалась здесь: <strong style="color:var(--text)">${tagNames[topMistake[0]] || topMistake[0]}</strong> (${topMistake[1]} раз). Пройди этот блок ещё раз, чтобы закрепить навык.`
                        : 'Ноль ошибок. Ты забрал все сильные входы и спокойно пропустил каждую ловушку.'}
                </p>
                ${renderSkillMapMarkup()}
            </div>

            ${state.roundMistakeIds.length > 0 ? `
            <button type="button" class="act-btn btn-mistakes" style="margin-bottom:10px" id="btnSummaryMistakes">
                Разобрать только мои ошибки (${state.roundMistakeIds.length}) →
            </button>` : ''}

            <div class="summary-actions">
                <button type="button" class="act-btn btn-skip" id="btnRetry">Пройти ещё раз</button>
                <button type="button" class="act-btn btn-primary" style="margin-top:0" id="btnNextMod">
                    ${state.module === 'exam' ? 'Свободная тренировка →' : 'Следующий модуль →'}
                </button>
            </div>
        </section>
    `;

    const btnBridge = document.getElementById('btnBridgeOpenBot');
    if (btnBridge) btnBridge.onclick = () => { sfxClick(); navigateToBot(); };
    const btnSumMist = document.getElementById('btnSummaryMistakes');
    if (btnSumMist) btnSumMist.onclick = () => { sfxClick(); startMistakeDrill(state.roundMistakeIds); };
    document.getElementById('btnRetry').onclick = () => { sfxClick(); startPractice(state.module); };
    document.getElementById('btnNextMod').onclick = () => {
        sfxClick();
        if (state.module === 'exam') {
            state.arenaMode = 'free';
            startFreeRound();
        } else {
            switchModule(nextMod);
        }
    };
}

function switchModule(mod) {
    state.module = mod;
    state.view = 'lesson';
    state.quizIdx = 0;
    state.quizScore = 0;
    saveLastPos();
    renderApp();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ==================== INIT ====================
document.getElementById('moduleNav').addEventListener('click', (e) => {
    const btn = e.target.closest('.mod-tab');
    if (!btn) return;
    sfxClick();
    switchModule(btn.dataset.mod);
});

const btnSfx = document.getElementById('btnSfxToggle');
btnSfx.onclick = () => {
    state.sfxOn = !state.sfxOn;
    btnSfx.classList.toggle('active', state.sfxOn);
    const sp = btnSfx.querySelector('span');
    if (sp) sp.textContent = state.sfxOn ? 'Звук' : 'Без звука';
};

// ==================== CHEAT SHEET DRAWER & 1-CLICK COPY ====================
const CHEAT_SHEET_TEXT = `📋 ШПАРГАЛКА ТРЕЙДЕРА — VALUTABOT + POCKET OPTION (ВСЕ 8 СЦЕНАРИЕВ)

1) ИНДИКАТОРЫ В POCKET OPTION:
• Bollinger Bands: 20 / 2.5 (границы канала и «паровоз»)
• Moving Average: EMA 9 (линия средней цены / «резинка»)
• Опционально: RSI 14 (>70 / <30), ADX 14 (<25 спокойный рынок)

2) ПЯТЬ СТОП-СЦЕНАРИЕВ (ПРОПУСКАЕМ):
⛔ Удар в стену — цена 2–3 раза билась в потолок (для ВВЕРХ) или в пол (для ВНИЗ).
⛔ Ложный пробой (Fakeout) — свеча только высунулась за потолок без закрепления.
⛔ Паровоз без теней — 3–5 свечей у края BB далеко от EMA (по базе на S5 +2с: −2.3% EV).
⛔ Флэт-пила (доджи) — мелкие свечи с тенями в обе стороны вокруг EMA (рандом 50/50).
⛔ Аномальный спайк / Поздний рывок (+2с) — гигантская новостная свеча или цена уже улетела.

3) ТРИ ЗЕЛЁНЫХ СЦЕНАРИЯ (ЛУЧШИЕ ВХОДЫ):
✅ Здоровый откат к EMA 9 по тренду — «резинка» разряжена, движение продолжается.
✅ Тень торможения у края BB — длинный фитиль после импульса (чистый разворот).
✅ Свободная дорога / Микро-откат (+2с) — середина канала или вход лучше цены бота.

4) МАТЕМАТИКА И РИСК-МЕНЕДЖМЕНТ:
• Точка безубыточности: 92% → 52.1% | 84% → 54.3% | 70% → 58.8%.
• Клик +2с (данные бота): S15 (+6.8% EV) и S10 (+2.3% EV) прощают задержку лучше S5.
• Ставка флэт 1%–3%, БЕЗ догона. 3 минуса подряд → пауза 30 минут.

5) СЛОВАРЬ (КОРОТКО):
• Структура (HH/HL): пики и впадины растут = тренд вверх; снижаются (LH/LL) = вниз; на одном уровне = боковик.
• MTF: сверься со старшим M1 перед входом на S15, чтобы не купить под глобальным потолком.
• RSI >70 / <30 — перегрев (в сильном тренде ADX >25 не продаём по одному RSI!). ADX <20 — боковик.
• Экспирация — время до закрытия сделки. EV — средний плюс/минус на дистанции в % от ставки.
• FX LIVE — реальный рынок в будни; OTC — синтетические котировки брокера 24/7.`;

const cheatBackdrop = document.getElementById('cheatBackdrop');
const btnCheatSheet = document.getElementById('btnCheatSheet');
const btnCloseCheat = document.getElementById('btnCloseCheat');
const btnCopyCheat = document.getElementById('btnCopyCheat');
const copyCheatLabel = document.getElementById('copyCheatLabel');

function openCheatSheet() {
    if (!cheatBackdrop) return;
    cheatBackdrop.classList.add('open');
    cheatBackdrop.setAttribute('aria-hidden', 'false');
}

function closeCheatSheet() {
    if (!cheatBackdrop) return;
    cheatBackdrop.classList.remove('open');
    cheatBackdrop.setAttribute('aria-hidden', 'true');
}

if (btnCheatSheet) btnCheatSheet.onclick = () => { sfxClick(); openCheatSheet(); };
if (btnCloseCheat) btnCloseCheat.onclick = () => { sfxClick(); closeCheatSheet(); };
if (cheatBackdrop) {
    cheatBackdrop.addEventListener('click', (e) => {
        if (e.target === cheatBackdrop) closeCheatSheet();
    });
}
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && cheatBackdrop && cheatBackdrop.classList.contains('open')) {
        closeCheatSheet();
    }
});

if (btnCopyCheat) {
    btnCopyCheat.onclick = async () => {
        sfxWin();
        let copied = false;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(CHEAT_SHEET_TEXT);
                copied = true;
            }
        } catch (_) {}
        if (!copied) {
            try {
                const ta = document.createElement('textarea');
                ta.value = CHEAT_SHEET_TEXT;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
                copied = true;
            } catch (_) {}
        }
        if (copyCheatLabel) {
            copyCheatLabel.textContent = copied ? 'Скопировано в буфер ✓' : 'Выдели и скопируй вручную';
            setTimeout(() => { copyCheatLabel.textContent = 'Скопировать шпаргалку'; }, 2400);
        }
    };
}

// ==================== TELEGRAM WEBAPP INTEGRATION (PRESERVE INITDATA ON BACK-TO-BOT) ====================
try {
    const tgApp = window.Telegram && window.Telegram.WebApp;
    if (tgApp) {
        tgApp.ready();
        tgApp.expand();
    }
} catch (_) {}

function navigateToBot() {
    const search = window.location.search || '';
    let hash = window.location.hash || '';
    try {
        const tgApp = window.Telegram && window.Telegram.WebApp;
        if (tgApp && tgApp.initData && !hash.includes('tgWebAppData=')) {
            const sep = hash && hash.length > 1 ? '&' : '#';
            hash = `${hash}${sep}tgWebAppData=${encodeURIComponent(tgApp.initData)}`;
        }
    } catch (_) {}
    window.location.assign(`/${search}${hash}`);
}

const btnOpenBot = document.getElementById('btnOpenBot');
if (btnOpenBot) {
    btnOpenBot.addEventListener('click', (e) => {
        const search = window.location.search || '';
        const hash = window.location.hash || '';
        const hasTgInit = Boolean(window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initData);
        if (search || hash || hasTgInit) {
            e.preventDefault();
            navigateToBot();
        }
    });
}

renderApp();
