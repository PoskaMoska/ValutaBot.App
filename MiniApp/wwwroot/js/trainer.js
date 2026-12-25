import { SETUP_QUIZ, TRAINER_SCENARIOS } from './trainer-data.js?v=20261225_v9';

const STORAGE_KEY = 'vbot_trainer_progress_v3';
const SKILLS_KEY = 'vbot_trainer_skills_v1';
const VOICEOVER_ENABLED = false; // Enable once ElevenLabs / real studio MP3s are placed in /audio/trainer/

const TF_SECONDS = { s5: 5, s10: 10, s15: 15, s30: 30, m1: 60 };

const state = {
    module: 'setup',
    arenaMode: 'exam', // 'exam' | 'free' inside Module 06
    sfxOn: true,
    selectedTf: 's15',
    speedMult: 1,
    progress: loadProgress(),
    skills: loadSkills(),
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
    hintUsed: false,
    chartEngine: null,
    lessonEngine: null,
    activeAudio: null,
    audioRafId: null,
};

function loadProgress() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
    catch (_) { return {}; }
}

function loadSkills() {
    try { return JSON.parse(localStorage.getItem(SKILLS_KEY) || '{}') || {}; }
    catch (_) { return {}; }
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
    const mods = ['setup', 'walls', 'train', 'noise', 'timing', 'exam'];
    let doneCount = 0;
    mods.forEach(m => {
        const done = Boolean(state.progress[m]);
        if (done) doneCount++;
        const el = document.getElementById(`done-${m}`);
        if (el) el.textContent = done ? '✓' : '';
    });
    const txt = document.getElementById('courseProgressText');
    const fill = document.getElementById('courseProgressFill');
    if (txt) txt.textContent = `${doneCount} / ${mods.length}`;
    if (fill) fill.style.width = `${(doneCount / mods.length) * 100}%`;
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

function voicePlayerMarkup(id, label) {
    if (!VOICEOVER_ENABLED) return '';
    return `
        <div class="voice-player" id="${id}">
            <button type="button" class="vp-play" data-role="play" aria-label="Воспроизвести озвучку">▶</button>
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
    const audio = new Audio(`${audioUrl}?v=20261225_v4`);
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
    audio.addEventListener('ended', () => { stopLoop(); btn.textContent = '▶'; fill.style.transform = 'scaleX(1)'; });
    audio.addEventListener('pause', () => { stopLoop(); btn.textContent = '▶'; syncUI(); });
    audio.addEventListener('play', () => { btn.textContent = '⏸'; startSmoothLoop(); });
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

// ==================== INDICATORS MATH (BB 14/2, EMA 9, RSI 14) ====================
function computeIndicators(candles) {
    const closes = candles.map(c => c[3]);
    const ema = [];
    const alpha = 2 / (9 + 1);
    for (let i = 0; i < closes.length; i++) {
        ema.push(i === 0 ? closes[i] : alpha * closes[i] + (1 - alpha) * ema[i - 1]);
    }
    const bbMid = [], bbUp = [], bbDn = [];
    const win = 14;
    for (let i = 0; i < closes.length; i++) {
        const from = Math.max(0, i - win + 1);
        const len = i - from + 1;
        let sum = 0;
        for (let j = from; j <= i; j++) sum += closes[j];
        const mean = sum / len;
        let sq = 0;
        for (let j = from; j <= i; j++) sq += (closes[j] - mean) ** 2;
        const std = Math.sqrt(sq / len);
        bbMid.push(mean);
        bbUp.push(mean + 2 * std);
        bbDn.push(mean - 2 * std);
    }
    const rsi = [];
    let avgGain = 0, avgLoss = 0;
    const rsiPeriod = 14;
    for (let i = 0; i < closes.length; i++) {
        if (i === 0) { rsi.push(50); continue; }
        const diff = closes[i] - closes[i - 1];
        const g = Math.max(0, diff);
        const l = Math.max(0, -diff);
        if (i <= rsiPeriod) {
            avgGain = (avgGain * (i - 1) + g) / i;
            avgLoss = (avgLoss * (i - 1) + l) / i;
        } else {
            avgGain = (avgGain * (rsiPeriod - 1) + g) / rsiPeriod;
            avgLoss = (avgLoss * (rsiPeriod - 1) + l) / rsiPeriod;
        }
        const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
        rsi.push(avgLoss === 0 && avgGain === 0 ? 50 : 100 - 100 / (1 + rs));
    }
    return { ema, bbMid, bbUp, bbDn, rsi };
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
        this.startIdx = 5; // 19 pre-candles + post-candles
        this.digits = scenario.pair.includes('JPY') ? 3 : 5;
        this.tfKey = options.tf || state.selectedTf || 's15';
        this.tfSec = TF_SECONDS[this.tfKey] || 15;
        this.speedMult = options.speedMult || state.speedMult || 1;

        this.mode = 'idle';
        this.choice = null;
        this.stake = options.stake || 2.0;
        this.showHint = Boolean(options.showHint);
        this.playStartTs = 0;
        this.expiryFired = false;
        this.completeFired = false;
        this.rafId = null;
        this.destroyed = false;

        this.curMinP = null;
        this.curMaxP = null;
        this.loadSeriesForTf(this.tfKey);
        this.start();
    }

    loadSeriesForTf(tfKey) {
        const series = this.scenario.tfSeries && this.scenario.tfSeries[tfKey];
        if (series && series.candles && series.candles.length) {
            this.allCandles = series.candles;
            this.preCount = series.preCount;
        } else {
            this.allCandles = this.scenario.candles;
            this.preCount = this.scenario.preCount;
        }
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

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const W = Math.floor(rect.width);
        const H = Math.floor(rect.height);
        if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
            canvas.width = W * dpr;
            canvas.height = H * dpr;
        }
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);

        const { candles, expiryDone, remSec } = this.buildLiveSeries(ts);
        const inds = computeIndicators(candles);
        const startIdx = this.startIdx;
        const endIdx = candles.length;
        const maxBars = this.options.loopDemo ? (this.preCount + 2) : this.allCandles.length;
        const totalSlots = maxBars - startIdx + 1.2;

        // Smooth Y-axis bounds
        let targetMin = Infinity, targetMax = -Infinity;
        for (let i = startIdx; i < endIdx; i++) {
            const c = candles[i];
            targetMin = Math.min(targetMin, c[2], inds.bbDn[i]);
            targetMax = Math.max(targetMax, c[1], inds.bbUp[i]);
        }
        const sc = this.scenario;
        if (sc.levelPrice && (this.mode !== 'idle' || sc.module === 'walls' || this.options.loopDemo)) {
            targetMin = Math.min(targetMin, sc.levelPrice);
            targetMax = Math.max(targetMax, sc.levelPrice);
        }
        if (sc.userEntryPrice) {
            targetMin = Math.min(targetMin, sc.userEntryPrice);
            targetMax = Math.max(targetMax, sc.userEntryPrice);
        }
        const padP = Math.max((targetMax - targetMin) * 0.14, 1e-5);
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

        const padL = 12, padR = 68, padT = 20, padB = 22;
        const rsiH = H >= 290 ? 64 : 52;
        const gapH = 12;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB - rsiH - gapH;
        const rsiTop = padT + plotH + gapH;
        const toY = p => padT + ((maxP - p) / (maxP - minP)) * plotH;
        const toRsiY = v => rsiTop + ((100 - Math.max(0, Math.min(100, v))) / 100) * rsiH;
        const stepX = plotW / totalSlots;
        const toX = idx => padL + (idx - startIdx + 0.5) * stepX;

        // 1. Deep stylish background
        const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
        bgGrad.addColorStop(0, '#0e1629');
        bgGrad.addColorStop(0.6, '#09101f');
        bgGrad.addColorStop(1, '#060a14');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);

        const radGrad = ctx.createRadialGradient(W * 0.44, padT + plotH * 0.35, 10, W * 0.44, padT + plotH * 0.35, W * 0.55);
        radGrad.addColorStop(0, 'rgba(56, 189, 248, 0.055)');
        radGrad.addColorStop(1, 'rgba(15, 23, 42, 0)');
        ctx.fillStyle = radGrad;
        ctx.fillRect(0, 0, W, H);

        // Subtle pair watermark
        ctx.fillStyle = 'rgba(148, 163, 184, 0.045)';
        ctx.font = '800 28px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(sc.pair, padL + plotW / 2, padT + plotH / 2 + 10);
        ctx.textAlign = 'left';

        // 2. Grid & price scale
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.06)';
        ctx.lineWidth = 1;
        for (let g = 0; g <= 4; g++) {
            const y = Math.round(padT + (plotH * g) / 4) + 0.5;
            ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
            const pVal = maxP - ((maxP - minP) * g) / 4;
            ctx.fillStyle = '#64748b';
            ctx.font = '10.5px "JetBrains Mono", monospace';
            ctx.fillText(pVal.toFixed(this.digits), W - padR + 7, y + 3.5);
        }

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.beginPath(); ctx.moveTo(W - padR + 0.5, 0); ctx.lineTo(W - padR + 0.5, H - padB); ctx.stroke();

        // Dynamic time marks matching selected TF
        ctx.fillStyle = '#64748b';
        ctx.font = '10px "JetBrains Mono", monospace';
        const markIndices = [startIdx + 2, startIdx + 8, startIdx + 14, this.preCount, this.preCount + 3];
        for (const idx of markIndices) {
            const x = toX(idx);
            if (x > padL + 12 && x < W - padR - 20) {
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.04)';
                ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
                const offsetSec = (idx - this.preCount) * this.tfSec;
                ctx.fillText(formatTimeOffset(offsetSec), x - 14, H - 6);
            }
        }

        // 3. Smooth Bollinger Bands & EMA 9
        const upPts = [], dnPts = [], emaPts = [];
        for (let i = startIdx; i < endIdx; i++) {
            const x = toX(i);
            upPts.push({ x, y: toY(inds.bbUp[i]) });
            dnPts.push({ x, y: toY(inds.bbDn[i]) });
            emaPts.push({ x, y: toY(inds.ema[i]) });
        }

        if (upPts.length >= 2) {
            ctx.beginPath();
            drawSmoothCurve(ctx, upPts);
            for (let i = dnPts.length - 1; i >= 0; i--) ctx.lineTo(dnPts[i].x, dnPts[i].y);
            ctx.closePath();
            const bbGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
            bbGrad.addColorStop(0, 'rgba(132, 204, 22, 0.10)');
            bbGrad.addColorStop(0.5, 'rgba(34, 197, 94, 0.04)');
            bbGrad.addColorStop(1, 'rgba(234, 179, 8, 0.08)');
            ctx.fillStyle = bbGrad;
            ctx.fill();

            ctx.beginPath();
            drawSmoothCurve(ctx, upPts);
            ctx.strokeStyle = 'rgba(163, 230, 53, 0.52)';
            ctx.lineWidth = 1.2;
            ctx.stroke();

            ctx.beginPath();
            drawSmoothCurve(ctx, dnPts);
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.46)';
            ctx.lineWidth = 1.2;
            ctx.stroke();

            ctx.save();
            ctx.beginPath();
            drawSmoothCurve(ctx, emaPts);
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 1.9;
            ctx.shadowColor = 'rgba(34, 211, 238, 0.4)';
            ctx.shadowBlur = 6;
            ctx.stroke();
            ctx.restore();
        }

        // 4. Wall (Ceiling / Floor) zone
        if (sc.levelPrice && (this.mode !== 'idle' || sc.module === 'walls' || this.options.loopDemo)) {
            const ly = toY(sc.levelPrice);
            const isCeil = sc.levelType === 'ceiling';
            ctx.fillStyle = isCeil ? 'rgba(255, 75, 58, 0.11)' : 'rgba(34, 197, 94, 0.11)';
            ctx.fillRect(padL, ly - 5, plotW, 10);

            ctx.save();
            ctx.setLineDash([6, 4]);
            ctx.strokeStyle = isCeil ? 'rgba(255, 75, 58, 0.85)' : 'rgba(34, 197, 94, 0.85)';
            ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(padL, ly); ctx.lineTo(W - padR, ly); ctx.stroke();
            ctx.restore();

            const txt = isCeil ? 'ПОТОЛОК · СТЕНА' : 'ПОЛ · СТЕНА';
            ctx.font = '700 10px "Plus Jakarta Sans", sans-serif';
            const tw = ctx.measureText(txt).width + 14;
            drawRoundedRect(ctx, padL + 8, isCeil ? ly - 24 : ly + 8, tw, 18, 5);
            ctx.fillStyle = isCeil ? 'rgba(185, 28, 28, 0.88)' : 'rgba(21, 128, 61, 0.88)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(txt, padL + 15, (isCeil ? ly - 11.5 : ly + 20.5));
        }

        // 5. Expiry vertical line with honest real-time countdown
        const expX = padL + (this.preCount - startIdx + 1) * stepX;
        if (expX < W - padR) {
            ctx.save();
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = this.mode === 'playing' && !expiryDone
                ? 'rgba(251, 191, 36, 0.72)'
                : 'rgba(148, 163, 184, 0.28)';
            ctx.lineWidth = 1.25;
            ctx.beginPath(); ctx.moveTo(expX, padT); ctx.lineTo(expX, padT + plotH); ctx.stroke();
            ctx.restore();

            const mm = Math.floor(remSec / 60);
            const ss = remSec % 60;
            const flagTxt = `${mm < 10 ? '0' : ''}${mm}:${ss < 10 ? '0' : ''}${ss}`;
            ctx.font = '700 10.5px "JetBrains Mono", monospace';
            const fw = ctx.measureText(flagTxt).width + 16;
            drawRoundedRect(ctx, expX - fw / 2, 2, fw, 17, 5);
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? 'rgba(245, 158, 11, 0.92)' : 'rgba(30, 41, 59, 0.92)';
            ctx.fill();
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? '#090d16' : '#cbd5e1';
            ctx.fillText(flagTxt, expX - fw / 2 + 8, 14);
        }

        // 6. Balanced candlesticks + local min/max tags
        const candleW = Math.max(6, Math.min(18, stepX * 0.62));
        let hiIdx = startIdx, loIdx = startIdx;
        for (let i = startIdx; i < endIdx; i++) {
            const [o, h, l, c] = candles[i];
            if (h > candles[hiIdx][1]) hiIdx = i;
            if (l < candles[loIdx][2]) loIdx = i;
            const x = toX(i);
            const isUp = c >= o;
            const yH = toY(h);
            const yL = toY(l);
            const yTop = toY(Math.max(o, c));
            const yBot = toY(Math.min(o, c));
            const bodyH = Math.max(2, yBot - yTop);

            ctx.strokeStyle = isUp ? '#4ade80' : '#ff6b5b';
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            ctx.moveTo(Math.round(x) + 0.5, yH);
            ctx.lineTo(Math.round(x) + 0.5, yL);
            ctx.stroke();

            const grad = ctx.createLinearGradient(0, yTop, 0, yTop + bodyH);
            if (isUp) {
                grad.addColorStop(0, '#2ce065');
                grad.addColorStop(1, '#16a34a');
            } else {
                grad.addColorStop(0, '#ff5947');
                grad.addColorStop(1, '#dc2626');
            }
            drawRoundedRect(ctx, x - candleW / 2, yTop, candleW, bodyH, 1.6);
            ctx.fillStyle = grad;
            ctx.fill();
        }

        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        const hiVal = candles[hiIdx][1], loVal = candles[loIdx][2];
        const hiX = toX(hiIdx), hiY = toY(hiVal);
        const loX = toX(loIdx), loY = toY(loVal);
        ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
        ctx.fillText(hiVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 48, hiX - 18)), Math.max(padT + 10, hiY - 5));
        ctx.fillText(loVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 48, loX - 18)), Math.min(padT + plotH - 4, loY + 11));

        // 7. Entry lines & Live Trade Badge
        const sigX = padL + (this.preCount - startIdx) * stepX;
        const lastBar = candles[endIdx - 1];
        const livePrice = lastBar[3];
        const liveX = toX(endIdx - 1);
        const liveY = toY(livePrice);

        const botY = toY(sc.botEntryPrice);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(139, 92, 246, 0.65)';
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(sigX - stepX * 0.5, botY); ctx.lineTo(W - padR, botY); ctx.stroke();
        ctx.restore();

        const hasShift = Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7;
        const entryPx = sc.userEntryPrice;
        const entryY = toY(entryPx);

        if (hasShift) {
            const isBetter = sc.botDir === 'BUY' ? entryPx < sc.botEntryPrice : entryPx > sc.botEntryPrice;
            ctx.strokeStyle = isBetter ? '#38bdf8' : '#fbbf24';
            ctx.lineWidth = 1.7;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            const lbl = isBetter ? 'ВХОД +2с · МИКРО-ОТКАТ' : 'ВХОД +2с · ПОЗДНО';
            ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
            const lw = ctx.measureText(lbl).width + 12;
            const lx = Math.max(padL + 6, Math.min(W - padR - lw - 6, sigX - lw * 0.4));
            drawRoundedRect(ctx, lx, entryY - 22, lw, 17, 4);
            ctx.fillStyle = isBetter ? 'rgba(2, 132, 199, 0.92)' : 'rgba(217, 119, 6, 0.92)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(lbl, lx + 6, entryY - 10);
        }

        const activeChoice = this.options.loopDemo ? this.options.demoChoice : this.choice;
        if (this.mode !== 'idle' && (activeChoice === 'BUY' || activeChoice === 'PUT')) {
            const evalPx = expiryDone ? this.allCandles[this.preCount][3] : livePrice;
            const winning = activeChoice === 'BUY' ? evalPx > entryPx : evalPx < entryPx;
            const badgeColor = winning ? '#16a34a' : '#dc2626';

            ctx.strokeStyle = winning ? 'rgba(34, 197, 94, 0.85)' : 'rgba(255, 75, 58, 0.85)';
            ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            ctx.beginPath();
            ctx.arc(sigX, entryY, 4.5, 0, Math.PI * 2);
            ctx.fillStyle = activeChoice === 'BUY' ? '#22c55e' : '#ff4b3a';
            ctx.fill();
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            const payoutAmt = (this.stake * (1 + sc.payout / 100)).toFixed(2);
            const badgeTxt = winning ? `+$${payoutAmt}` : `$0`;
            ctx.font = '800 11px "JetBrains Mono", monospace';
            const bw = ctx.measureText(badgeTxt).width + 16;
            const bx = Math.max(padL + 6, Math.min(W - padR - bw - 6, sigX - bw / 2));
            const by = Math.max(padT + 4, entryY - 28);
            drawRoundedRect(ctx, bx, by, bw, 20, 10);
            ctx.fillStyle = '#090d16';
            ctx.fill();
            ctx.strokeStyle = badgeColor;
            ctx.lineWidth = 1.7;
            ctx.stroke();
            ctx.fillStyle = winning ? '#4ade80' : '#ff6b5b';
            ctx.fillText(badgeTxt, bx + 8, by + 13.5);

            // Visual outcome highlight on the expiry candle once closed
            if (expiryDone) {
                const expBarX = toX(this.preCount);
                const closeY = toY(evalPx);
                const topZ = Math.min(entryY, closeY);
                const hZ = Math.max(3, Math.abs(closeY - entryY));
                ctx.fillStyle = winning ? 'rgba(34, 197, 94, 0.16)' : 'rgba(255, 75, 58, 0.16)';
                ctx.fillRect(expBarX - candleW * 0.7, topZ, candleW * 1.4, hZ);
                ctx.beginPath();
                ctx.arc(expBarX, closeY, 4.5, 0, Math.PI * 2);
                ctx.fillStyle = winning ? '#22c55e' : '#ff4b3a';
                ctx.fill();
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 1.6;
                ctx.stroke();
            }
        }

        // 7b. X-Ray visual hints (when Hint toggled or after outcome)
        if (this.showHint || (this.mode !== 'idle' && expiryDone)) {
            this.drawVisualCallouts(ctx, candles, inds, toX, toY, padL, padT, plotW, plotH, W, padR, stepX);
        }

        // 8. Live price line, calm pulsing dot, and right-axis pill
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = 'rgba(96, 165, 250, 0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, liveY); ctx.lineTo(W - padR, liveY); ctx.stroke();
        ctx.restore();

        const pulse = 0.5 + 0.5 * Math.sin(ts * 0.004);
        ctx.beginPath();
        ctx.arc(liveX, liveY, 4 + pulse * 4.5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(96, 165, 250, ${0.28 - pulse * 0.18})`;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(liveX, liveY, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();

        drawRoundedRect(ctx, W - padR + 2, liveY - 9, padR - 4, 18, 4);
        ctx.fillStyle = lastBar[3] >= lastBar[0] ? '#16a34a' : '#dc2626';
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = '700 10px "JetBrains Mono", monospace';
        ctx.fillText(livePrice.toFixed(this.digits), W - padR + 6, liveY + 3.5);

        // 9. RSI 14 sub-panel
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, rsiTop - 4); ctx.lineTo(W - padR, rsiTop - 4); ctx.stroke();

        const y70 = toRsiY(70), y30 = toRsiY(30);
        ctx.fillStyle = 'rgba(148, 163, 184, 0.035)';
        ctx.fillRect(padL, y70, plotW, y30 - y70);

        [70, 50, 30].forEach(lvl => {
            const ry = Math.round(toRsiY(lvl)) + 0.5;
            ctx.save();
            ctx.setLineDash(lvl === 50 ? [2, 3] : [4, 4]);
            ctx.strokeStyle = lvl === 70 ? 'rgba(255, 75, 58, 0.34)' : (lvl === 30 ? 'rgba(34, 197, 94, 0.34)' : 'rgba(148, 163, 184, 0.12)');
            ctx.beginPath(); ctx.moveTo(padL, ry); ctx.lineTo(W - padR, ry); ctx.stroke();
            ctx.restore();
            ctx.fillStyle = '#64748b';
            ctx.font = '9.5px "JetBrains Mono", monospace';
            ctx.fillText(String(lvl), W - padR + 7, ry + 3);
        });

        const rsiPts = [];
        for (let i = startIdx; i < endIdx; i++) rsiPts.push({ x: toX(i), y: toRsiY(inds.rsi[i]) });
        if (rsiPts.length >= 2) {
            ctx.save();
            ctx.beginPath();
            drawSmoothCurve(ctx, rsiPts);
            ctx.strokeStyle = '#a3e635';
            ctx.lineWidth = 1.6;
            ctx.shadowColor = 'rgba(163, 230, 53, 0.3)';
            ctx.shadowBlur = 4;
            ctx.stroke();
            ctx.restore();
        }
        const curRsi = inds.rsi[endIdx - 1];
        ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
        ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
        ctx.fillText('RSI 14', padL + 4, rsiTop + 9);
        ctx.fillStyle = curRsi >= 70 ? '#ff6b5b' : (curRsi <= 30 ? '#4ade80' : '#a3e635');
        ctx.font = '700 9.5px "JetBrains Mono", monospace';
        ctx.fillText(curRsi.toFixed(0), padL + 44, rsiTop + 9);

        ctx.restore();
    }

    drawVisualCallouts(ctx, candles, inds, toX, toY, padL, padT, plotW, plotH, W, padR, stepX) {
        const sc = this.scenario;
        const startIdx = this.startIdx;
        const lastPreIdx = this.preCount - 1;
        if (lastPreIdx <= startIdx + 2) return;

        const drawTag = (x, y, text, bg, fg = '#fff') => {
            ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
            const tw = ctx.measureText(text).width + 12;
            const tx = Math.max(padL + 4, Math.min(W - padR - tw - 4, x - tw / 2));
            const ty = Math.max(padT + 4, Math.min(padT + plotH - 20, y));
            drawRoundedRect(ctx, tx, ty, tw, 17, 5);
            ctx.fillStyle = bg;
            ctx.fill();
            ctx.fillStyle = fg;
            ctx.fillText(text, tx + 6, ty + 11.5);
        };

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
            drawTag(sx, Math.min(yBot, yUsr) - 22, 'Цена уже улетела (+2с)', 'rgba(180, 83, 9, 0.94)');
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
            <button type="button" class="speed-btn ${state.speedMult > 1 ? 'fast' : ''}" data-role="speed" title="Темп воспроизведения (1x реальное время / 3x ускорение)">${state.speedMult}x</button>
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
            spBtn.textContent = `${state.speedMult}x`;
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
const LESSON_META = {
    walls: {
        title: 'Уровни: потолок, пол и ложный пробой',
        subtitle: 'Учимся отличать чистый вход от удара лбом в стену и самой частой ловушки новичков — ложного пробоя (Fakeout).',
        badge: '5 реальных кейсов',
        audio: '/audio/trainer/walls.mp3',
        audioLabel: 'Голосовой разбор · Уровни',
        demoId: 'w1',
        demoChoice: 'BUY',
        rules: [
            { kind: 'stop', tag: 'Пропуск · Стена', title: 'Потолок сверху / пол снизу', text: 'Если цена уже 2–3 раза отскакивала от уровня, а сигнал зовёт прямо в эту стену — пропускай.' },
            { kind: 'stop', tag: 'Ловушка · Fakeout', title: 'Ложный пробой без закрепления', text: 'Свеча чуть высунулась за потолок, заманила в покупку и резко слилась обратно в канал — не входи на первом проколе.' },
            { kind: 'go', tag: 'Рабочий вход', title: 'Свободный ход внутри канала', text: 'Цена в середине канала, до противоположной границы Боллинджера есть запас пространства — забираем.' },
        ],
        caption: 'Живой пример: вход ВВЕРХ вплотную к потолку — цена отбивается от уровня и уходит вниз',
    },
    train: {
        title: 'Импульс: паровоз, тень и откат к EMA',
        subtitle: 'Различаем опасный безоткатный паровоз (−2.3% EV на S5 +2с) и эталонный откат к EMA по тренду.',
        badge: '5 реальных кейсов',
        audio: '/audio/trainer/train.mp3',
        audioLabel: 'Голосовой разбор · Импульс',
        demoId: 't1',
        demoChoice: 'PUT',
        rules: [
            { kind: 'go', tag: 'Эталонный вход', title: 'Здоровый откат к EMA 9 по тренду', text: 'Тренд идёт вверх, цена спокойно коснулась бирюзовой EMA и пошла дальше — «резинка» разряжена, вход чистый.' },
            { kind: 'stop', tag: 'Зона пропуска', title: 'Паровоз без теней за Боллинджером', text: 'По нашей реальной базе на S5 клик +2с против паровоза даёт −2.3% EV (против +2.8% на обычном рынке). Пропускаем.' },
            { kind: 'go', tag: 'Разворот', title: 'Длинная тень торможения', text: 'Появился выраженный фитиль у края Боллинджера — импульс выдохся, разворотный сигнал работает надёжно.' },
        ],
        caption: 'Живой пример: плотная серия свечей без верхних теней легко переезжает ранний разворот',
    },
    noise: {
        title: 'Фильтр рынка: пила, доджи и спайк',
        subtitle: '50% всех лишних минусов случаются не из-за плохих сигналов, а из-за торговли в «мёртвом» или штормовом рынке.',
        badge: '5 реальных кейсов',
        audio: '/audio/trainer/noise.mp3',
        audioLabel: 'Голосовой разбор · Фильтр шума',
        demoId: 'n1',
        demoChoice: 'BUY',
        rules: [
            { kind: 'stop', tag: 'Пропуск · Пила', title: 'Флэт-пила и доджи вокруг EMA', text: 'Мелкие тела, тени в обе стороны, зелёные и красные свечи чередуются — здесь монетка 50/50. Ждём выход.' },
            { kind: 'stop', tag: 'Пропуск · Шторм', title: 'Аномальный спайк (свеча в 3–4 раза больше)', text: 'Вышла новость или вброс ликвидности — следующие 2–3 свечи цена дико штормит в обе стороны. Делаем паузу.' },
            { kind: 'go', tag: 'Рабочий рынок', title: 'Ровные свечи нормального размера', text: 'Спокойная волатильность, понятная волна, нет хаотичной пилы — именно в таком рынке модель даёт максимальный плюс.' },
        ],
        caption: 'Живой пример: узкая пила из доджи вокруг EMA — движение хаотичное, вход здесь превращается в лотерею',
    },
    timing: {
        title: 'Тайминг: микро-откат против позднего входа (+2с)',
        subtitle: 'По нашей живой статистике на клике +2с: S15 держит +6.8% EV, S10 держит +2.3% EV, а S5 требует снайперской точности.',
        badge: '5 реальных кейсов',
        audio: '/audio/trainer/timing.mp3',
        audioLabel: 'Голосовой разбор · Тайминг',
        demoId: 'm1',
        demoChoice: 'BUY',
        rules: [
            { kind: 'stop', tag: 'Поздний вход', title: 'Цена уже выстрелила в сторону сигнала', text: 'Жёлтая линия +2с хуже цены бота — после резкого рывка идёт передышка назад. Бот выиграет, а поздний клик проиграет.' },
            { kind: 'go', tag: 'Снайперский вход', title: 'Микро-откат против сигнала', text: 'Синяя линия +2с лучше цены бота — ты входишь с дополнительным запасом прочности и выше винрейтом.' },
            { kind: 'warn', tag: 'Выбор темпа', title: 'S15 и S10 прощают задержку', text: 'Если на S5 цена часто успевает убежать за 2 секунды — переключайся на S10 или S15: там эдж сохраняется гораздо лучше.' },
        ],
        caption: 'Живой пример: вход бота закрывается в плюс, а поздний клик на макушке выбивает на откате',
    },
};

function cleanupEngines() {
    if (state.chartEngine) { state.chartEngine.destroy(); state.chartEngine = null; }
    if (state.lessonEngine) { state.lessonEngine.destroy(); state.lessonEngine = null; }
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }
    stopActiveAudio();
}

function renderApp() {
    cleanupEngines();
    document.querySelectorAll('.mod-tab').forEach(b => b.classList.toggle('active', b.dataset.mod === state.module));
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

// ==================== MODULE 0: SETUP & FULL BOT FEATURES ====================
function renderSetupModule() {
    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Настройка терминала и работа с ValutaBot</h2>
                    <p class="card-sub">Базовая конфигурация, которая убирает визуальный шум с графика и раскрывает весь функционал бота.</p>
                </div>
                <span class="badge badge-purple">Модуль 1 из 5 · 2 мин</span>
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
                            <tr><td><strong>Bollinger Bands</strong></td><td><span class="code-chip">20 / 2</span></td><td>Границы канала и «паровоз»</td></tr>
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
        </section>

        <section class="card">
            <div class="card-head">
                <div>
                    <h2>Интерактивный калькулятор риска: Флэт vs Догон</h2>
                    <p class="card-sub">Покрути ползунки и посмотри реальную математику: почему выплата решает безубыток, а догон сжигает депозит на первой же серии из 5 минусов.</p>
                </div>
                <span class="badge badge-green">Реальная математика</span>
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
            <div class="card-head">
                <div>
                    <h2>7 главных ошибок, на которых сливают депозит</h2>
                    <p class="card-sub">Не книжная теория, а реальные причины потерь по нашей статистике торговли.</p>
                </div>
                <span class="badge badge-amber">Знать наизусть</span>
            </div>

            <div class="mistakes-grid">
                <div class="mistake-card"><div class="mistake-num">01</div><div><h4>Догон (мартингейл)</h4><p>Серия из 5 минусов подряд бывает даже при винрейте 60%. На флэте ты теряешь 10%, на догоне — почти весь банк.</p></div></div>
                <div class="mistake-card"><div class="mistake-num">02</div><div><h4>Тильт и «отыгрыш»</h4><p>После 2–3 минусов хочется срочно отбиться, ставки идут подряд без анализа. Правило 3 минусов → пауза 30 мин спасает счёт.</p></div></div>
                <div class="mistake-card"><div class="mistake-num">03</div><div><h4>Торговля в флэт-пиле (доджи)</h4><p>Когда скучно ждать, рука тянется кликнуть в узком боковике с мелкими свечами. Там нет преимущества — чистая монетка.</p></div></div>
                <div class="mistake-card"><div class="mistake-num">04</div><div><h4>Вход в стену и ложный пробой</h4><p>Покупка прямо под потолком или на первом проколе уровня без закрепления — любимая ловушка рынка.</p></div></div>
                <div class="mistake-card"><div class="mistake-num">05</div><div><h4>Против паровоза на S5 (+2с)</h4><p>По нашей живой базе вход против 3+ свечей без теней на S5 при клике +2с даёт <strong>−2.3% EV</strong> (против +2.8% на обычном S5).</p></div></div>
                <div class="mistake-card"><div class="mistake-num">06</div><div><h4>Догон улетевшей свечи (+2с)</h4><p>Задержка свайпа + рывок цены = покупка на самой макушке перед естественной передышкой назад.</p></div></div>
                <div class="mistake-card"><div class="mistake-num">07</div><div><h4>Игнор низкой выплаты</h4><p>При выплате 70% нужно выигрывать 58.8% сделок только ради нуля. Выбирай пары с выплатой от 80–92%.</p></div></div>
            </div>
        </section>

        <section class="card" id="quizCard"></section>
    `;

    bindVoicePlayer('vpSetup', '/audio/trainer/setup.mp3');
    bindRiskCalculator();
    renderSetupQuiz();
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
                    <p class="card-sub">База закреплена. Переходим к живому графику — потренируем чтение потолка и пола.</p>
                </div>
                <span class="badge badge-green">Пройдено</span>
            </div>
            <button type="button" class="act-btn btn-primary" id="btnGoMod1">Перейти к Модулю 2: Потолок и пол →</button>
        `;
        document.getElementById('btnGoMod1').onclick = () => switchModule('walls');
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
    const demoSc = TRAINER_SCENARIOS.find(s => s.id === meta.demoId) || TRAINER_SCENARIOS[0];
    const root = document.getElementById('appRoot');

    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <div>
                    <h2>${meta.title}</h2>
                    <p class="card-sub">${meta.subtitle}</p>
                </div>
                <span class="badge badge-purple">${meta.badge}</span>
            </div>

            ${voicePlayerMarkup('vpLesson', meta.audioLabel)}

            <div class="lesson-split">
                <div class="rule-stack">
                    ${meta.rules.map(r => `
                        <div class="rule-card ${r.kind}">
                            <span class="rule-tag">${r.tag}</span>
                            <h4>${r.title}</h4>
                            <p>${r.text}</p>
                        </div>
                    `).join('')}
                </div>

                <div class="chart-frame">
                    <div class="chart-toolbar">
                        <div class="legend-items">
                            <span><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2</span>
                            <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        </div>
                        ${tfSelectorMarkup('lessonTfBar')}
                    </div>
                    <canvas id="lessonCanvas"></canvas>
                    <div class="live-caption">${meta.caption}</div>
                </div>
            </div>

            <button type="button" class="act-btn btn-primary" id="btnStartPractice">
                Начать практику на реальных графиках →
            </button>
        </section>
    `;

    bindVoicePlayer('vpLesson', meta.audio);

    const canvas = document.getElementById('lessonCanvas');
    state.lessonEngine = new PoChartEngine(canvas, demoSc, {
        loopDemo: true,
        demoChoice: meta.demoChoice,
        stake: 2.0,
        tf: state.selectedTf,
    });
    state.lessonEngine.triggerPlay(meta.demoChoice);

    bindTfSelector('lessonTfBar', () => state.lessonEngine);

    document.getElementById('btnStartPractice').onclick = () => {
        sfxClick();
        startPractice(mod);
    };
}

function renderSkillMapMarkup() {
    const defs = [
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
                <span class="badge badge-amber">35 реальных графиков</span>
            </div>

            <div class="arena-switch" role="tablist">
                <button type="button" class="arena-tab ${state.arenaMode === 'exam' ? 'active' : ''}" id="tabArenaExam">Экзамен $100 (15 сделок)</button>
                <button type="button" class="arena-tab ${state.arenaMode === 'free' ? 'active' : ''}" id="tabArenaFree">∞ Свободная тренировка</button>
            </div>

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
                <p class="info-desc">Случайный поток из всех 35 реальных графиков с живым счётчиком точности, серии и спасённых денег — идеально для разминки на 5 минут перед реальной торговлей.</p>
                ${renderSkillMapMarkup()}
            </div>
            <button type="button" class="act-btn btn-primary" id="btnStartFree">
                Запустить свободную тренировку →
            </button>
            `}
        </section>
    `;
    document.getElementById('tabArenaExam').onclick = () => { sfxClick(); state.arenaMode = 'exam'; renderExamIntro(); };
    document.getElementById('tabArenaFree').onclick = () => { sfxClick(); state.arenaMode = 'free'; renderExamIntro(); };
    const bExam = document.getElementById('btnStartExam');
    if (bExam) bExam.onclick = () => { sfxClick(); state.arenaMode = 'exam'; startPractice('exam'); };
    const bFree = document.getElementById('btnStartFree');
    if (bFree) bFree.onclick = () => { sfxClick(); state.arenaMode = 'free'; startFreeRound(); };
}

// ==================== INTERACTIVE PRACTICE ARENA ====================
function startPractice(mod) {
    state.cases = TRAINER_SCENARIOS.filter(s => s.module === mod);
    state.caseIdx = 0;
    state.correctCount = 0;
    state.totalCount = state.cases.length;
    state.balance = 100.0;
    state.savedBySkip = 0.0;
    state.mistakesByTag = {};
    state.view = 'practice';
    renderPracticeView();
}

function pickNextFreeScenario() {
    const pool = TRAINER_SCENARIOS.filter(s => s.id !== state.freeLastId);
    const chosen = pool[Math.floor(Math.random() * pool.length)] || TRAINER_SCENARIOS[0];
    state.freeLastId = chosen.id;
    return chosen;
}

function startFreeRound() {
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
    const isExam = state.module === 'exam' && state.arenaMode === 'exam';
    const isFree = state.module === 'exam' && state.arenaMode === 'free';
    const canHint = !isExam && !isFree;
    const freeWr = state.freeTotal > 0 ? Math.round((state.freeCorrect / state.freeTotal) * 100) : 0;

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
                <span class="badge badge-purple">${isFree ? `Свободный режим · ${sc.title}` : `${sc.title} · ${state.caseIdx + 1} / ${state.cases.length}`}</span>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                    ${canHint ? `
                    <button type="button" class="pill-btn" id="btnToggleHint" title="Подсветить ключевой паттерн прямо на графике">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                        <span>Подсказка</span>
                    </button>` : ''}
                    ${isFree ? `<button type="button" class="pill-btn" id="btnResetFree">Сбросить счёт</button>` : `<button type="button" class="pill-btn" id="btnBackLesson">← К правилу</button>`}
                </div>
            </div>

            <div class="signal-strip">
                <div class="sig-cell">
                    <div class="lbl">Актив</div>
                    <div class="val">${sc.pair}</div>
                </div>
                <div class="sig-cell">
                    <div class="lbl">Таймфрейм</div>
                    <div class="val" id="sigTfVal">${state.selectedTf.toUpperCase()}</div>
                </div>
                <div class="sig-cell ${sc.botDir === 'BUY' ? 'buy' : 'put'}">
                    <div class="lbl">Сигнал бота</div>
                    <div class="val">${sc.botDir === 'BUY' ? '▲ ВВЕРХ' : '▼ ВНИЗ'} ${sc.botProb}%</div>
                </div>
                <div class="sig-cell">
                    <div class="lbl">Выплата</div>
                    <div class="val">${sc.payout}%</div>
                </div>
                <div class="sig-cell">
                    <div class="lbl">RSI / ADX</div>
                    <div class="val">${sc.rsi} / ${sc.adx}</div>
                </div>
            </div>

            <div class="chart-frame">
                <div class="chart-toolbar">
                    <div class="legend-items">
                        <span><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2</span>
                        <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        <span><i class="lg-dot" style="background:#8b5cf6"></i>Вход бота</span>
                        ${Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7 ? '<span><i class="lg-dot" style="background:#fbbf24"></i>Цена +2с</span>' : ''}
                    </div>
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                        ${tfSelectorMarkup('practiceTfBar')}
                        <span class="status-pill" id="chartStatus" style="color:#a78bfa">● Ожидание решения</span>
                    </div>
                </div>
                <canvas id="trainerCanvas"></canvas>
            </div>

            <div class="prompt-banner">${sc.prompt}</div>

            <div class="action-row">
                <button type="button" class="act-btn btn-buy" id="btnBuy">▲ КУПИТЬ</button>
                <button type="button" class="act-btn btn-put" id="btnPut">▼ ПРОДАТЬ</button>
                <button type="button" class="act-btn btn-skip" id="btnSkip">ПРОПУСТИТЬ</button>
            </div>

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

    bindTfSelector('practiceTfBar', () => state.chartEngine, (tf) => {
        const tfCell = document.getElementById('sigTfVal');
        if (tfCell) tfCell.textContent = tf.toUpperCase();
    });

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
    const btnResetFree = document.getElementById('btnResetFree');
    if (btnResetFree) {
        btnResetFree.onclick = () => {
            sfxClick();
            state.freeTotal = 0; state.freeCorrect = 0; state.freeStreak = 0; state.freeBestStreak = 0; state.freeSaved = 0;
            startFreeRound();
        };
    }
    document.getElementById('btnBuy').onclick = () => handleDecision('BUY');
    document.getElementById('btnPut').onclick = () => handleDecision('PUT');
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

    ['btnBuy', 'btnPut', 'btnSkip'].forEach(id => {
        const b = document.getElementById(id);
        if (b) b.disabled = true;
    });
    if (choice === 'SKIP') sfxClick(); else sfxOrder();

    const sc = state.cases[state.caseIdx];
    const statusEl = document.getElementById('chartStatus');
    if (statusEl) {
        statusEl.textContent = choice === 'SKIP'
            ? `● Пропуск · ждём закрытие (${TF_SECONDS[state.selectedTf]}с)`
            : `● Сделка открыта · экспирация ${TF_SECONDS[state.selectedTf]}с`;
        statusEl.style.color = '#fbbf24';
    }

    if (state.chartEngine) {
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
    const nextModMap = { walls: 'train', train: 'noise', noise: 'timing', timing: 'exam', exam: 'exam' };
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

            <div class="summary-grid">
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

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <button type="button" class="act-btn btn-skip" id="btnRetry">Пройти ещё раз</button>
                <button type="button" class="act-btn btn-primary" style="margin-top:0" id="btnNextMod">
                    ${state.module === 'exam' ? 'Свободная тренировка →' : 'Следующий модуль →'}
                </button>
            </div>
        </section>
    `;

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
    renderApp();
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
• Bollinger Bands: 20 / 2 (границы канала и «паровоз»)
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
• Ставка флэт 1%–3%, БЕЗ догона. 3 минуса подряд → пауза 30 минут.`;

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

renderApp();
