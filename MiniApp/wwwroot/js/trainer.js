import { SETUP_QUIZ, TRAINER_SCENARIOS } from './trainer-data.js?v=20261225_v3';

const STORAGE_KEY = 'vbot_trainer_progress_v2';

const state = {
    module: 'setup',
    sfxOn: true,
    progress: loadProgress(),
    view: 'lesson', // 'lesson' | 'practice' | 'summary'
    caseIdx: 0,
    cases: [],
    answered: false,
    // Quiz state
    quizIdx: 0,
    quizScore: 0,
    // Session stats
    correctCount: 0,
    totalCount: 0,
    balance: 100.0,
    stake: 2.0,
    savedBySkip: 0.0,
    mistakesByTag: {},
    timerId: null,
    timeLeft: 0,
    // Active chart engine & audio player
    chartEngine: null,
    lessonEngine: null,
    activeAudio: null,
};

function loadProgress() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
    catch (_) { return {}; }
}

function saveProgress() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.progress)); }
    catch (_) {}
    renderDoneBadges();
}

function renderDoneBadges() {
    ['setup', 'walls', 'train', 'timing', 'exam'].forEach(m => {
        const el = document.getElementById(`done-${m}`);
        if (el) el.textContent = state.progress[m] ? '✅' : '';
    });
}

// ==================== SUBTLE TERMINAL SOUND FX ====================
let audioCtx = null;
function playTone(freqs, duration = 0.12, type = 'sine', vol = 0.06) {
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
const sfxClick = () => playTone([540], 0.045, 'triangle', 0.05);
const sfxOrder = () => playTone([440, 660], 0.07, 'sine', 0.06);
const sfxWin = () => playTone([523.25, 659.25, 783.99, 1046.5], 0.14, 'sine', 0.07);
const sfxSkipOk = () => playTone([440, 587.33], 0.12, 'triangle', 0.06);
const sfxLoss = () => playTone([240, 185], 0.16, 'triangle', 0.06);

// ==================== STUDIO VOICE PLAYER (DmitryNeural MP3) ====================
function stopActiveAudio() {
    if (state.audioRafId) {
        cancelAnimationFrame(state.audioRafId);
        state.audioRafId = null;
    }
    if (state.activeAudio) {
        try {
            state.activeAudio.pause();
            state.activeAudio.currentTime = 0;
        } catch (_) {}
        state.activeAudio = null;
    }
}

function fmtSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

const VOICEOVER_ENABLED = false; // Enable once studio/ElevenLabs or real voice MP3s are placed in /audio/trainer/

function voicePlayerMarkup(id, label) {
    if (!VOICEOVER_ENABLED) return '';
    return `
        <div class="voice-player" id="${id}">
            <button type="button" class="vp-play" data-role="play" aria-label="Воспроизвести озвучку">▶</button>
            <div class="vp-body">
                <div class="vp-meta">
                    <span class="vp-title">
                        🎙️ ${label}
                        <span class="vp-bars"><span></span><span></span><span></span></span>
                    </span>
                    <span class="vp-time" data-role="time">0:00 / --:--</span>
                </div>
                <div class="vp-track" data-role="track">
                    <div class="vp-fill" data-role="fill"></div>
                </div>
            </div>
        </div>
    `;
}

function bindVoicePlayer(id, audioUrl) {
    const wrap = document.getElementById(id);
    if (!wrap) return;
    const btn = wrap.querySelector('[data-role="play"]');
    const timeEl = wrap.querySelector('[data-role="time"]');
    const track = wrap.querySelector('[data-role="track"]');
    const fill = wrap.querySelector('[data-role="fill"]');

    const audio = new Audio(`${audioUrl}?v=20261225_v3`);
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
            if (!wrap.isConnected || audio.paused || audio.ended) {
                syncUI();
                rafId = null;
                return;
            }
            syncUI();
            rafId = requestAnimationFrame(step);
            state.audioRafId = rafId;
        };
        rafId = requestAnimationFrame(step);
        state.audioRafId = rafId;
    };

    audio.addEventListener('loadedmetadata', syncUI);
    audio.addEventListener('ended', () => {
        stopLoop();
        wrap.classList.remove('playing');
        btn.textContent = '▶';
        fill.style.transform = 'scaleX(1)';
    });
    audio.addEventListener('pause', () => {
        stopLoop();
        wrap.classList.remove('playing');
        btn.textContent = '▶';
        syncUI();
    });
    audio.addEventListener('play', () => {
        wrap.classList.add('playing');
        btn.textContent = '⏸';
        startSmoothLoop();
    });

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

// ==================== INDICATORS MATH (FULL WARMUP BB 14/2 & EMA 9) ====================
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
    // RSI 14 (Wilder smoothing)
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

// ==================== 60 FPS POCKET OPTION TERMINAL ENGINE ====================
// Synthesizes realistic intra-candle tick path (O -> first extreme -> second extreme -> C)
function sampleTickCandle(ohlc, t, seed) {
    const [o, h, l, c] = ohlc;
    const clamped = Math.max(0, Math.min(1, t));
    const isBull = c >= o;
    // Order of extremes: bullish bars typically dip slightly first, then rally to high, then settle at close
    const p1 = isBull ? l : h;
    const p2 = isBull ? h : l;

    let price;
    if (clamped < 0.25) {
        const u = clamped / 0.25;
        price = o + (p1 - o) * smoothstep(u);
    } else if (clamped < 0.78) {
        const u = (clamped - 0.25) / 0.53;
        price = p1 + (p2 - p1) * smoothstep(u);
    } else {
        const u = (clamped - 0.78) / 0.22;
        price = p2 + (c - p2) * smoothstep(u);
    }

    // Subtle organic tick jitter (dies down at t=0 and t=1 so open/close are exact)
    const range = Math.max(h - l, Math.abs(c - o), 1e-6);
    const env = Math.sin(clamped * Math.PI);
    const jitter = Math.sin(clamped * 31.4 + seed * 7.1) * 0.055 * range * env;
    price = Math.max(l, Math.min(h, price + jitter));

    // Running high/low as candle forms
    let curH = Math.max(o, price);
    let curL = Math.min(o, price);
    if (clamped >= 0.25) {
        curH = Math.max(curH, p1);
        curL = Math.min(curL, p1);
    }
    if (clamped >= 0.78) {
        curH = Math.max(curH, p2);
        curL = Math.min(curL, p2);
    }
    return [o, curH, curL, price];
}

function smoothstep(x) {
    return x * x * (3 - 2 * x);
}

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

class PoChartEngine {
    constructor(canvas, scenario, options = {}) {
        this.canvas = canvas;
        this.scenario = scenario;
        this.options = options; // { loopDemo, demoChoice, demoLabel, onExpiryDone, onComplete }
        this.startIdx = 5; // 19 pre-candles + 5 post-candles = 24 bars -> rich wave & channel contour!
        this.preCount = scenario.preCount; // 24 -> 11 dense pre-candles + 5 post-candles = 16 total slots
        this.allCandles = scenario.candles;
        this.digits = scenario.pair.includes('JPY') ? 3 : 5;

        this.mode = 'idle'; // 'idle' | 'playing' | 'done'
        this.choice = null; // 'BUY' | 'PUT' | 'SKIP'
        this.stake = options.stake || 2.0;
        this.playStartTs = 0;
        this.expiryFired = false;
        this.completeFired = false;
        this.rafId = null;
        this.destroyed = false;

        // Smooth animated Y-axis bounds
        this.curMinP = null;
        this.curMaxP = null;

        this.start();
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

    // Build currently visible candle array (with live breathing or 60 FPS tick growth)
    buildLiveSeries(ts) {
        const pre = this.allCandles.slice(0, this.preCount).map(c => [...c]);

        if (this.mode === 'idle') {
            // Subtle alive breathing on the latest pre-candle so terminal feels live at 60 FPS
            const last = pre[pre.length - 1];
            const range = Math.max(last[1] - last[2], 1e-5);
            const micro = Math.sin(ts * 0.0045) * 0.035 * range + Math.sin(ts * 0.011) * 0.018 * range;
            const liveC = Math.max(last[2], Math.min(last[1], last[3] + micro));
            pre[pre.length - 1] = [last[0], Math.max(last[1], liveC), Math.min(last[2], liveC), liveC];
            return { candles: pre, activePostIdx: -1, expiryFrac: 0 };
        }

        const elapsed = (ts - this.playStartTs) / 1000;
        // Post bar 0 (the expiry candle) takes 1.65s for dramatic tension; bars 1..4 take 0.55s each
        const durations = [1.65, 0.55, 0.55, 0.55, 0.55];
        const postCount = this.allCandles.length - this.preCount;

        if (this.options.loopDemo) {
            const totalDur = durations.reduce((a, b) => a + b, 0) + 1.8;
            const cycle = elapsed % totalDur;
            return this.evalPostProgress(pre, cycle, durations, postCount, false);
        }

        const res = this.evalPostProgress(pre, elapsed, durations, postCount, true);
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

    evalPostProgress(pre, elapsed, durations, postCount, fireDone) {
        let acc = 0;
        const out = pre;
        let expiryFrac = Math.min(1, elapsed / durations[0]);
        let expiryDone = elapsed >= durations[0];
        let allDone = false;

        for (let k = 0; k < postCount; k++) {
            const d = durations[k] || 0.55;
            const target = this.allCandles[this.preCount + k];
            if (elapsed >= acc + d) {
                out.push([...target]);
                acc += d;
            } else {
                const frac = Math.max(0, (elapsed - acc) / d);
                out.push(sampleTickCandle(target, frac, k + 1));
                return { candles: out, activePostIdx: k, expiryFrac, expiryDone, allDone: false };
            }
        }
        allDone = fireDone;
        return { candles: out, activePostIdx: postCount - 1, expiryFrac: 1, expiryDone: true, allDone };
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

        const { candles, expiryFrac, expiryDone } = this.buildLiveSeries(ts);
        const inds = computeIndicators(candles);
        const startIdx = this.startIdx;
        const endIdx = candles.length;
        const totalSlots = this.allCandles.length - startIdx + 1.2; // breathing room on right

        // Compute target Y scale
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
            this.curMinP += (targetMin - this.curMinP) * 0.14;
            this.curMaxP += (targetMax - this.curMaxP) * 0.14;
        }
        const minP = this.curMinP;
        const maxP = this.curMaxP;

        const padL = 12, padR = 66, padT = 18, padB = 22;
        const rsiH = H >= 270 ? 64 : 50;
        const gapH = 12;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB - rsiH - gapH;
        const rsiTop = padT + plotH + gapH;
        const toY = p => padT + ((maxP - p) / (maxP - minP)) * plotH;
        const toRsiY = v => rsiTop + ((100 - Math.max(0, Math.min(100, v))) / 100) * rsiH;
        const stepX = plotW / totalSlots;
        const toX = idx => padL + (idx - startIdx + 0.5) * stepX;

        // 1. Stylish deep terminal background with subtle atmospheric radial glow
        const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
        bgGrad.addColorStop(0, '#0f172a');
        bgGrad.addColorStop(0.6, '#0a1020');
        bgGrad.addColorStop(1, '#070b15');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);

        const radGrad = ctx.createRadialGradient(W * 0.45, padT + plotH * 0.35, 10, W * 0.45, padT + plotH * 0.35, W * 0.55);
        radGrad.addColorStop(0, 'rgba(56, 189, 248, 0.055)');
        radGrad.addColorStop(1, 'rgba(15, 23, 42, 0)');
        ctx.fillStyle = radGrad;
        ctx.fillRect(0, 0, W, H);

        // Subtle watermark pair name
        ctx.fillStyle = 'rgba(148, 163, 184, 0.045)';
        ctx.font = '800 30px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(sc.pair, padL + plotW / 2, padT + plotH / 2 + 10);
        ctx.textAlign = 'left';

        // 2. Horizontal & vertical subtle grid + time axis
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.065)';
        ctx.lineWidth = 1;
        for (let g = 0; g <= 4; g++) {
            const y = Math.round(padT + (plotH * g) / 4) + 0.5;
            ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
            const pVal = maxP - ((maxP - minP) * g) / 4;
            ctx.fillStyle = '#64748b';
            ctx.font = '10.5px ui-monospace, Consolas, monospace';
            ctx.fillText(pVal.toFixed(this.digits), W - padR + 7, y + 3.5);
        }

        // Right price axis divider
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.beginPath(); ctx.moveTo(W - padR + 0.5, 0); ctx.lineTo(W - padR + 0.5, H - padB); ctx.stroke();

        // Bottom time labels
        ctx.fillStyle = '#64748b';
        ctx.font = '10px ui-monospace, Consolas, monospace';
        const timeMarks = [
            { idx: startIdx + 2, lbl: '-4:15' },
            { idx: startIdx + 8, lbl: '-2:45' },
            { idx: startIdx + 14, lbl: '-1:15' },
            { idx: this.preCount, lbl: '0:00' },
            { idx: this.preCount + 4, lbl: '+1:00' },
        ];
        for (const tm of timeMarks) {
            const x = toX(tm.idx);
            if (x > padL + 10 && x < W - padR - 18) {
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.04)';
                ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
                ctx.fillText(tm.lbl, x - 14, H - 6);
            }
        }

        // 3. Smooth Bollinger Bands fill & borders (NO left cut-off!)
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
            for (let i = dnPts.length - 1; i >= 0; i--) {
                ctx.lineTo(dnPts[i].x, dnPts[i].y);
            }
            ctx.closePath();
            const bbGrad = ctx.createLinearGradient(0, padT, 0, H - padB);
            bbGrad.addColorStop(0, 'rgba(132, 204, 22, 0.11)');
            bbGrad.addColorStop(0.5, 'rgba(34, 197, 94, 0.05)');
            bbGrad.addColorStop(1, 'rgba(234, 179, 8, 0.09)');
            ctx.fillStyle = bbGrad;
            ctx.fill();

            // Upper BB curve
            ctx.beginPath();
            drawSmoothCurve(ctx, upPts);
            ctx.strokeStyle = 'rgba(163, 230, 53, 0.55)';
            ctx.lineWidth = 1.25;
            ctx.stroke();

            // Lower BB curve
            ctx.beginPath();
            drawSmoothCurve(ctx, dnPts);
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.5)';
            ctx.lineWidth = 1.25;
            ctx.stroke();

            // EMA 9 smooth cyan glow
            ctx.save();
            ctx.beginPath();
            drawSmoothCurve(ctx, emaPts);
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 2;
            ctx.shadowColor = 'rgba(34, 211, 238, 0.45)';
            ctx.shadowBlur = 6;
            ctx.stroke();
            ctx.restore();
        }

        // 4. Wall (Ceiling / Floor) glowing zone if present
        if (sc.levelPrice && (this.mode !== 'idle' || sc.module === 'walls' || this.options.loopDemo)) {
            const ly = toY(sc.levelPrice);
            const isCeil = sc.levelType === 'ceiling';
            // Soft resistance/support band
            ctx.fillStyle = isCeil ? 'rgba(255, 75, 58, 0.12)' : 'rgba(34, 197, 94, 0.12)';
            ctx.fillRect(padL, ly - 5, plotW, 10);

            ctx.save();
            ctx.setLineDash([6, 4]);
            ctx.strokeStyle = isCeil ? 'rgba(255, 75, 58, 0.88)' : 'rgba(34, 197, 94, 0.88)';
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(padL, ly); ctx.lineTo(W - padR, ly); ctx.stroke();
            ctx.restore();

            // Clean pill label
            const txt = isCeil ? '⛔ ПОТОЛОК (СТЕНА)' : '🛡️ ПОЛ (СТЕНА)';
            ctx.font = '700 10.5px -apple-system, sans-serif';
            const tw = ctx.measureText(txt).width + 14;
            drawRoundedRect(ctx, padL + 8, isCeil ? ly - 24 : ly + 8, tw, 18, 5);
            ctx.fillStyle = isCeil ? 'rgba(185, 28, 28, 0.85)' : 'rgba(21, 128, 61, 0.85)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(txt, padL + 15, (isCeil ? ly - 11.5 : ly + 20.5));
        }

        // 5. Expiry vertical line (at end of first post-candle)
        const expX = padL + (this.preCount - startIdx + 1) * stepX;
        if (expX < W - padR) {
            ctx.save();
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = this.mode === 'playing' && !expiryDone
                ? 'rgba(251, 191, 36, 0.72)'
                : 'rgba(148, 163, 184, 0.3)';
            ctx.lineWidth = 1.3;
            ctx.beginPath(); ctx.moveTo(expX, padT); ctx.lineTo(expX, padT + plotH); ctx.stroke();
            ctx.restore();

            const remSec = this.mode === 'idle' ? 15 : Math.max(0, Math.ceil((1 - expiryFrac) * 15));
            const flagTxt = `🏁 00:${remSec < 10 ? '0' : ''}${remSec}`;
            ctx.font = '700 10px ui-monospace, Consolas, monospace';
            const fw = ctx.measureText(flagTxt).width + 12;
            drawRoundedRect(ctx, expX - fw / 2, 2, fw, 16, 4);
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? 'rgba(245, 158, 11, 0.9)' : 'rgba(30, 41, 59, 0.9)';
            ctx.fill();
            ctx.fillStyle = this.mode === 'playing' && !expiryDone ? '#090d16' : '#cbd5e1';
            ctx.fillText(flagTxt, expX - fw / 2 + 6, 13.5);
        }

        // 6. Crisp, balanced candlesticks + local High/Low tags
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
            drawRoundedRect(ctx, x - candleW / 2, yTop, candleW, bodyH, 1.5);
            ctx.fillStyle = grad;
            ctx.fill();
        }

        // Local high/low price tags (like Pocket Option)
        ctx.font = '600 9.5px ui-monospace, Consolas, monospace';
        const hiVal = candles[hiIdx][1], loVal = candles[loIdx][2];
        const hiX = toX(hiIdx), hiY = toY(hiVal);
        const loX = toX(loIdx), loY = toY(loVal);
        ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
        ctx.fillText(hiVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 46, hiX - 18)), Math.max(padT + 10, hiY - 5));
        ctx.fillText(loVal.toFixed(this.digits), Math.max(padL + 2, Math.min(W - padR - 46, loX - 18)), Math.min(padT + plotH - 4, loY + 11));

        // 7. Signal / Entry lines & Live Pocket Option P&L Badge!
        const sigX = padL + (this.preCount - startIdx) * stepX;
        const lastBar = candles[endIdx - 1];
        const livePrice = lastBar[3];
        const liveX = toX(endIdx - 1);
        const liveY = toY(livePrice);

        // Bot entry dashed reference
        const botY = toY(sc.botEntryPrice);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(139, 92, 246, 0.7)';
        ctx.lineWidth = 1.3;
        ctx.beginPath(); ctx.moveTo(sigX - stepX * 0.5, botY); ctx.lineTo(W - padR, botY); ctx.stroke();
        ctx.restore();

        // User +2s entry price line if shifted (Chase / Micro-pullback)
        const hasShift = Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7;
        const entryPx = sc.userEntryPrice;
        const entryY = toY(entryPx);

        if (hasShift) {
            const isBetter = sc.botDir === 'BUY' ? entryPx < sc.botEntryPrice : entryPx > sc.botEntryPrice;
            ctx.strokeStyle = isBetter ? '#38bdf8' : '#fbbf24';
            ctx.lineWidth = 1.8;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            const lbl = isBetter ? '🎯 ВХОД +2с (МИКРО-ОТКАТ)' : '⚠️ ВХОД +2с (ПОЗДНО!)';
            ctx.font = '700 10px -apple-system, sans-serif';
            const lw = ctx.measureText(lbl).width + 12;
            const lx = Math.max(padL + 6, Math.min(W - padR - lw - 6, sigX - lw * 0.4));
            drawRoundedRect(ctx, lx, entryY - 22, lw, 17, 4);
            ctx.fillStyle = isBetter ? 'rgba(2, 132, 199, 0.92)' : 'rgba(217, 119, 6, 0.92)';
            ctx.fill();
            ctx.fillStyle = '#fff';
            ctx.fillText(lbl, lx + 6, entryY - 10);
        }

        // Active trade marker + live Pocket Option badge (+$3.70 ✓ or $0 ✕)
        const activeChoice = this.options.loopDemo ? this.options.demoChoice : this.choice;
        if (this.mode !== 'idle' && (activeChoice === 'BUY' || activeChoice === 'PUT')) {
            const evalPx = expiryDone ? this.allCandles[this.preCount][3] : livePrice;
            const winning = activeChoice === 'BUY' ? evalPx > entryPx : evalPx < entryPx;
            const badgeColor = winning ? '#16a34a' : '#dc2626';

            ctx.strokeStyle = winning ? 'rgba(34, 197, 94, 0.85)' : 'rgba(255, 75, 58, 0.85)';
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(sigX, entryY); ctx.lineTo(W - padR, entryY); ctx.stroke();

            // Glowing entry dot
            ctx.beginPath();
            ctx.arc(sigX, entryY, 4.5, 0, Math.PI * 2);
            ctx.fillStyle = activeChoice === 'BUY' ? '#22c55e' : '#ff4b3a';
            ctx.fill();
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            // PO-style floating pill badge above entry
            const payoutAmt = (this.stake * (1 + sc.payout / 100)).toFixed(2);
            const badgeTxt = winning ? `+$${payoutAmt} ✓` : `$0 ✕`;
            ctx.font = '800 11px -apple-system, sans-serif';
            const bw = ctx.measureText(badgeTxt).width + 16;
            const bx = Math.max(padL + 6, Math.min(W - padR - bw - 6, sigX - bw / 2));
            const by = Math.max(padT + 4, entryY - 28);
            drawRoundedRect(ctx, bx, by, bw, 20, 10);
            ctx.fillStyle = '#090d16';
            ctx.fill();
            ctx.strokeStyle = badgeColor;
            ctx.lineWidth = 1.8;
            ctx.stroke();
            ctx.fillStyle = winning ? '#4ade80' : '#ff6b5b';
            ctx.fillText(badgeTxt, bx + 8, by + 13.5);
        }

        // 8. Live current price horizontal line + pulsing orb + right-axis price pill
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = 'rgba(96, 165, 250, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, liveY); ctx.lineTo(W - padR, liveY); ctx.stroke();
        ctx.restore();

        // Pulsing live dot
        const pulse = 0.5 + 0.5 * Math.sin(ts * 0.008);
        ctx.beginPath();
        ctx.arc(liveX, liveY, 4 + pulse * 5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(96, 165, 250, ${0.32 - pulse * 0.22})`;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(liveX, liveY, 3, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();

        // Price pill on right axis
        drawRoundedRect(ctx, W - padR + 2, liveY - 9, padR - 4, 18, 4);
        ctx.fillStyle = lastBar[3] >= lastBar[0] ? '#16a34a' : '#dc2626';
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = '700 10px ui-monospace, Consolas, monospace';
        ctx.fillText(livePrice.toFixed(this.digits), W - padR + 6, liveY + 3.5);

        // 9. Stylish RSI 14 sub-panel at bottom
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, rsiTop - 4); ctx.lineTo(W - padR, rsiTop - 4); ctx.stroke();

        // RSI 70 / 30 shaded band
        const y70 = toRsiY(70), y30 = toRsiY(30);
        ctx.fillStyle = 'rgba(148, 163, 184, 0.04)';
        ctx.fillRect(padL, y70, plotW, y30 - y70);

        [70, 50, 30].forEach(lvl => {
            const ry = Math.round(toRsiY(lvl)) + 0.5;
            ctx.save();
            ctx.setLineDash(lvl === 50 ? [2, 3] : [4, 4]);
            ctx.strokeStyle = lvl === 70 ? 'rgba(255, 75, 58, 0.35)' : (lvl === 30 ? 'rgba(34, 197, 94, 0.35)' : 'rgba(148, 163, 184, 0.14)');
            ctx.beginPath(); ctx.moveTo(padL, ry); ctx.lineTo(W - padR, ry); ctx.stroke();
            ctx.restore();
            ctx.fillStyle = '#64748b';
            ctx.font = '9.5px ui-monospace, Consolas, monospace';
            ctx.fillText(String(lvl), W - padR + 7, ry + 3);
        });

        const rsiPts = [];
        for (let i = startIdx; i < endIdx; i++) {
            rsiPts.push({ x: toX(i), y: toRsiY(inds.rsi[i]) });
        }
        if (rsiPts.length >= 2) {
            ctx.save();
            ctx.beginPath();
            drawSmoothCurve(ctx, rsiPts);
            ctx.strokeStyle = '#a3e635';
            ctx.lineWidth = 1.6;
            ctx.shadowColor = 'rgba(163, 230, 53, 0.35)';
            ctx.shadowBlur = 4;
            ctx.stroke();
            ctx.restore();
        }
        const curRsi = inds.rsi[endIdx - 1];
        ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
        ctx.font = '700 9.5px -apple-system, sans-serif';
        ctx.fillText(`RSI 14`, padL + 4, rsiTop + 9);
        ctx.fillStyle = curRsi >= 70 ? '#ff6b5b' : (curRsi <= 30 ? '#4ade80' : '#a3e635');
        ctx.fillText(curRsi.toFixed(0), padL + 42, rsiTop + 9);

        ctx.restore();
    }
}

// ==================== MODULE VIEWS ====================
const LESSON_META = {
    walls: {
        title: 'Модуль 1: «Стена» (Потолок и Пол)',
        badge: '5 реальных графиков',
        audio: '/audio/trainer/walls.mp3',
        audioLabel: 'Дмитрий · Как видеть «стену» за 1 секунду',
        demoId: 'w1',
        demoChoice: 'BUY',
        bullets: [
            '<b>Потолок («стена сверху»)</b>: цена 2–3 раза доходила до одной высоты и откатывала вниз. Если бот говорит <b>ВВЕРХ</b> прямо под потолком — <b>ПРОПУСК</b>.',
            '<b>Пол («стена снизу»)</b>: цена 2–3 раза отпрыгивала от одного минимума. Если бот говорит <b>ВНИЗ</b> прямо на полу — <b>ПРОПУСК</b>.',
            '<b>Чистая дорога</b>: цена в середине канала, до границы Боллинджера есть запас — <b>ВХОД по сигналу бота</b>.',
        ],
        caption: 'Живой пример: вход ВВЕРХ прямо под потолком → цена бьётся в стену и откатывает в минус',
    },
    train: {
        title: 'Модуль 2: «Паровоз» и «Резинка EMA»',
        badge: '5 реальных графиков',
        audio: '/audio/trainer/train.mp3',
        audioLabel: 'Дмитрий · Почему нельзя вставать перед паровозом',
        demoId: 't1',
        demoChoice: 'PUT',
        bullets: [
            '<b>2–3-я свеча внутри Боллинджера</b> (рядом с бирюзовой EMA): импульс только начался — <b>можно брать по ходу</b>.',
            '<b>4–6-я свеча за Боллинджером БЕЗ теней</b> (огромная дыра до EMA): <b>зона ПРОПУСКА</b> — против поезда рано, вдогонку поздно.',
            '<b>Длинная тень (фитиль) у границы канала</b>: поезд реально затормозил — <b>разворот по сигналу бота надёжен</b>.',
        ],
        caption: 'Живой пример: серия свечей без теней у границы Боллинджера переезжает ранний вход против тренда',
    },
    timing: {
        title: 'Модуль 3: Микро-откат vs Поздний чейз (+2с)',
        badge: '5 реальных графиков',
        audio: '/audio/trainer/timing.mp3',
        audioLabel: 'Дмитрий · Почему задержка +2с решает исход сделки',
        demoId: 'm1',
        demoChoice: 'BUY',
        bullets: [
            '<b>Поздний чейз (жёлтая линия улетела в сторону сигнала)</b>: цена уже сделала рывок → после него идёт передышка назад. <b>ПРОПУСК!</b>',
            '<b>Микро-откат (синяя линия лучше цены бота)</b>: цена чуть дёрнулась против сигнала → ты получаешь <b>снайперский вход с запасом!</b>',
            '<b>Золотое правило</b>: на S5 при задержке >1–2с и улетевшей цене — всегда пропуск. На S10 / S15 времени заметно больше.',
        ],
        caption: 'Живой пример: вход бота (фиолетовая линия) в плюсе, а поздний клик +2с (жёлтая) закрывается в минус',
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
        if (state.view === 'lesson') renderExamIntro();
        else if (state.view === 'practice') renderPracticeView();
        else renderSummaryView();
    } else {
        if (state.view === 'lesson') renderLessonView(state.module);
        else if (state.view === 'practice') renderPracticeView();
        else renderSummaryView();
    }
}

// ==================== MODULE 0: SETUP GUIDE + WARMUP QUIZ ====================
function renderSetupModule() {
    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>🚀 Настройка Pocket Option и работа с ValutaBot</h2>
                <span class="badge badge-purple">База за 1 минуту</span>
            </div>

            ${voicePlayerMarkup('vpSetup', 'Дмитрий · Инструкция по настройке Pocket Option')}

            <div class="setup-grid">
                <div class="info-box">
                    <h3>📊 1. Индикаторы в Pocket Option</h3>
                    <p style="font-size:12.5px;color:var(--sub);margin-bottom:6px">Открой в PO меню <b>Индикаторы</b> и включи ровно это — без лишней каши на экране:</p>
                    <table class="param-table">
                        <thead><tr><th>Индикатор</th><th>Параметры</th><th>Зачем нужен</th></tr></thead>
                        <tbody>
                            <tr><td><b>Bollinger Bands</b></td><td><span class="code-chip">20 / 2</span></td><td>Видно «стены» и «паровоз»</td></tr>
                            <tr><td><b>Moving Average (EMA)</b></td><td><span class="code-chip">EMA 9</span></td><td>«Резинка» средней цены</td></tr>
                            <tr><td><b>RSI</b> <i>(опц.)</i></td><td><span class="code-chip">14</span></td><td>Перегрев &gt;70 / &lt;30</td></tr>
                            <tr><td><b>ADX</b> <i>(опц.)</i></td><td><span class="code-chip">14</span></td><td>Сила тренда (&lt;25 спокойный)</td></tr>
                        </tbody>
                    </table>
                </div>

                <div class="info-box">
                    <h3>⚡ 2. Весь функционал ValutaBot</h3>
                    <ul>
                        <li><b>Две колонки активов</b>: <span class="code-chip">FX LIVE</span> (живой валютный рынок в будни) и <span class="code-chip">OTC 24/7</span> (круглосуточно, включая выходные).</li>
                        <li><b>Линейка таймфреймов</b>: выбирай любой темп от <span class="code-chip">S5 / S10 / S15 / S30</span> до <span class="code-chip">M1 / M3 / M5</span> — ставь такой же таймфрейм в Pocket Option.</li>
                        <li><b>Живой светофор (<span class="code-chip">0:00</span>)</b>: зелёный индикатор показывает лучший момент нажать «Получить анализ» прямо на открытии свечи.</li>
                        <li><b>Погода рынка и шкала %</b>: смотри сессию, фазу рынка, шум и фактический винрейт пары прямо в карточке сигнала.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <h3>🛡️ 3. Золотой риск-менеджмент</h3>
                    <ul>
                        <li><b>Ставка всегда флэт</b>: <span class="code-chip">1% – 3%</span> от депозита.</li>
                        <li><b>Никакого догона (мартингейла)</b>: удвоение после минуса рано или поздно сжигает счёт.</li>
                        <li><b>Правило 3 минусов</b>: поймал 3 минуса подряд → перерыв минимум на 30 минут.</li>
                        <li><b>Новости</b>: ±5 минут вокруг важных новостей по USD/EUR не торгуем.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <h3>🧠 4. Чеклист перед кликом (2 секунды)</h3>
                    <ul>
                        <li>Светофор зелёный (<span class="code-chip">0:00</span>) и таймфрейм в PO совпадает с ботом?</li>
                        <li>Впереди <b>нет потолка/пола</b> («входа в стену»)?</li>
                        <li>Не встаёшь против <b>«паровоза» без теней</b> и не покупаешь далеко от EMA?</li>
                        <li>За 2 секунды свайпа цена <b>не улетела далеко</b> в сторону сигнала?</li>
                    </ul>
                </div>
            </div>
        </section>

        <section class="card" id="quizCard"></section>
    `;

    bindVoicePlayer('vpSetup', '/audio/trainer/setup.mp3');
    renderSetupQuiz();
}

function renderSetupQuiz() {
    const card = document.getElementById('quizCard');
    if (!card) return;
    if (state.quizIdx >= SETUP_QUIZ.length) {
        state.progress.setup = true;
        saveProgress();
        card.innerHTML = `
            <div class="card-head">
                <h2>✅ Разминка пройдена: ${state.quizScore} / ${SETUP_QUIZ.length}</h2>
                <span class="badge badge-green">База усвоена</span>
            </div>
            <p style="font-size:13.5px;color:#dbe4ff;margin-bottom:12px">Отлично! Переходим к живому терминалу — начни с Модуля 1 («Стена: Потолок и Пол»).</p>
            <button type="button" class="act-btn btn-primary" id="btnGoMod1">Перейти к Модулю 1: Стена →</button>
        `;
        document.getElementById('btnGoMod1').onclick = () => switchModule('walls');
        return;
    }

    const q = SETUP_QUIZ[state.quizIdx];
    card.innerHTML = `
        <div class="card-head">
            <h2>📝 Быстрая проверка (${state.quizIdx + 1} / ${SETUP_QUIZ.length})</h2>
            <span class="badge badge-purple">Закрепляем базу</span>
        </div>
        <div class="quiz-q">${q.q}</div>
        <div class="quiz-opts" id="quizOpts">
            ${q.options.map((opt, idx) => `<button type="button" class="quiz-opt" data-idx="${idx}">${opt}</button>`).join('')}
        </div>
        <div class="feedback-box" id="quizFeedback">
            <div class="feedback-title" id="qfTitle"></div>
            <div class="feedback-text" id="qfText"></div>
            <button type="button" class="act-btn btn-primary" id="btnNextQuiz">Дальше →</button>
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
            document.getElementById('qfTitle').textContent = ok ? '✅ Верно!' : '❌ Не совсем';
            document.getElementById('qfText').textContent = q.explain;
        };
    });

    document.getElementById('btnNextQuiz').onclick = () => {
        sfxClick();
        state.quizIdx++;
        renderSetupQuiz();
    };
}

// ==================== LESSON INTRO (LIVE ANIMATED TERMINAL PREVIEW!) ====================
function renderLessonView(mod) {
    const meta = LESSON_META[mod];
    const demoSc = TRAINER_SCENARIOS.find(s => s.id === meta.demoId) || TRAINER_SCENARIOS[0];
    const root = document.getElementById('appRoot');

    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>${meta.title}</h2>
                <span class="badge badge-purple">${meta.badge}</span>
            </div>

            ${voicePlayerMarkup('vpLesson', meta.audioLabel)}

            <div class="lesson-split">
                <div class="info-box">
                    <h3>📌 Простое правило</h3>
                    <ul>${meta.bullets.map(b => `<li>${b}</li>`).join('')}</ul>
                </div>
                <div class="chart-frame">
                    <div class="chart-legend">
                        <div class="legend-items">
                            <span><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2</span>
                            <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        </div>
                        <span style="color:#4ade80;font-weight:700">● LIVE ПРИМЕР</span>
                    </div>
                    <canvas id="lessonCanvas"></canvas>
                    <div class="live-caption">${meta.caption}</div>
                </div>
            </div>

            <button type="button" class="act-btn btn-primary" id="btnStartPractice">
                🎯 Начать практику на реальных графиках →
            </button>
        </section>
    `;

    bindVoicePlayer('vpLesson', meta.audio);

    const canvas = document.getElementById('lessonCanvas');
    state.lessonEngine = new PoChartEngine(canvas, demoSc, {
        loopDemo: true,
        demoChoice: meta.demoChoice,
        stake: 2.0,
    });
    state.lessonEngine.triggerPlay(meta.demoChoice);

    document.getElementById('btnStartPractice').onclick = () => {
        sfxClick();
        startPractice(mod);
    };
}

function renderExamIntro() {
    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>🏆 Модуль 4: Экзамен — живая сессия ($100)</h2>
                <span class="badge badge-amber">12 реальных сделок</span>
            </div>

            ${voicePlayerMarkup('vpExam', 'Дмитрий · Правила финального экзамена')}

            <div class="setup-grid">
                <div class="info-box">
                    <h3>💼 Условия сессии</h3>
                    <ul>
                        <li>Виртуальный банк: <b>$100.00</b>, фиксированная ставка <b>$2.00</b> (2%).</li>
                        <li><b>12 реальных FX-ситуаций</b> вперемешку (хорошие сигналы + все виды ловушек).</li>
                        <li>На решение даётся <b>12 секунд</b> — как в реальной торговле, не залипай.</li>
                    </ul>
                </div>
                <div class="info-box">
                    <h3>🎯 Что оцениваем</h3>
                    <ul>
                        <li>Итоговый <b>PnL</b> и <b>точность решений</b> (правильные входы + правильные пропуски).</li>
                        <li>Сколько долларов ты <b>спас за счёт пропусков</b>.</li>
                        <li>Твоя <b>главная слабая зона</b> (стена, паровоз, чейз или фильтр пар).</li>
                    </ul>
                </div>
            </div>
            <button type="button" class="act-btn btn-primary" id="btnStartExam">
                🚀 Начать экзамен ($100 банк) →
            </button>
        </section>
    `;
    bindVoicePlayer('vpExam', '/audio/trainer/exam.mp3');
    document.getElementById('btnStartExam').onclick = () => {
        sfxClick();
        startPractice('exam');
    };
}

// ==================== INTERACTIVE 60 FPS PRACTICE ARENA ====================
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

function renderPracticeView() {
    cleanupEngines();
    const sc = state.cases[state.caseIdx];
    if (!sc) {
        state.view = 'summary';
        renderSummaryView();
        return;
    }

    state.answered = false;
    const isExam = state.module === 'exam';
    const isWarnPair = false;
    const isWarnProb = false;

    const root = document.getElementById('appRoot');
    root.innerHTML = `
        ${isExam ? `
        <div class="exam-hud">
            <div class="hud-box"><div class="lbl">Банк</div><div class="val" id="hudBal">$${state.balance.toFixed(2)}</div></div>
            <div class="hud-box"><div class="lbl">Сделка</div><div class="val">${state.caseIdx + 1} / ${state.cases.length}</div></div>
            <div class="hud-box"><div class="lbl">Спас пропусками</div><div class="val" id="hudSaved" style="color:var(--green)">+$${state.savedBySkip.toFixed(2)}</div></div>
            <div class="hud-box"><div class="lbl">Таймер</div><div class="val" id="hudTimer" style="color:var(--amber)">12с</div></div>
        </div>` : ''}

        <section class="card">
            <div class="arena-header">
                <span class="badge badge-purple">${sc.title} · ${state.caseIdx + 1}/${state.cases.length}</span>
                <button type="button" class="pill-btn" id="btnBackLesson">📖 Правило</button>
            </div>

            <div class="signal-strip">
                <div class="sig-cell ${isWarnPair ? 'warn' : ''}">
                    <div class="lbl">Пара</div>
                    <div class="val">${sc.pair}</div>
                </div>
                <div class="sig-cell">
                    <div class="lbl">Таймфрейм</div>
                    <div class="val">${sc.tf.toUpperCase()}</div>
                </div>
                <div class="sig-cell ${sc.botDir === 'BUY' ? 'buy' : 'put'} ${isWarnProb ? 'warn' : ''}">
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
                <div class="chart-legend">
                    <div class="legend-items">
                        <span><i class="lg-dot" style="background:#a3e635"></i>Bollinger 20/2</span>
                        <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        <span><i class="lg-dot" style="background:#8b5cf6"></i>Вход бота</span>
                        ${Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7 ? '<span><i class="lg-dot" style="background:#fbbf24"></i>Цена +2с</span>' : ''}
                    </div>
                    <span id="chartStatus" style="color:#a78bfa;font-weight:700">● Жду твоего решения</span>
                </div>
                <canvas id="trainerCanvas"></canvas>
            </div>

            <div class="prompt-banner">${sc.prompt}</div>

            <div class="action-row">
                <button type="button" class="act-btn btn-buy" id="btnBuy">▲ КУПИТЬ</button>
                <button type="button" class="act-btn btn-put" id="btnPut">▼ ПРОДАТЬ</button>
                <button type="button" class="act-btn btn-skip" id="btnSkip">⏭ ПРОПУСТИТЬ</button>
            </div>

            <div class="feedback-box" id="caseFeedback">
                <div class="feedback-title" id="fbTitle"></div>
                <div class="feedback-text" id="fbText"></div>
                <button type="button" class="act-btn btn-primary" id="btnNextCase">
                    ${state.caseIdx + 1 < state.cases.length ? 'Следующий график →' : 'Посмотреть итог →'}
                </button>
            </div>
        </section>
    `;

    const canvas = document.getElementById('trainerCanvas');
    state.chartEngine = new PoChartEngine(canvas, sc, { stake: state.stake });

    document.getElementById('btnBackLesson').onclick = () => {
        sfxClick();
        state.view = 'lesson';
        renderApp();
    };
    document.getElementById('btnBuy').onclick = () => handleDecision('BUY');
    document.getElementById('btnPut').onclick = () => handleDecision('PUT');
    document.getElementById('btnSkip').onclick = () => handleDecision('SKIP');
    document.getElementById('btnNextCase').onclick = () => {
        sfxClick();
        state.caseIdx++;
        renderPracticeView();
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
        statusEl.textContent = choice === 'SKIP' ? '▶ Смотрим, куда пошла цена...' : '▶ Сделка открыта! Идёт экспирация...';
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
    const exitPx = sc.candles[sc.preCount][3];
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

    if (isDecisionRight) {
        state.correctCount++;
        if (choice === 'SKIP') sfxSkipOk(); else sfxWin();
    } else {
        sfxLoss();
        state.mistakesByTag[sc.tag] = (state.mistakesByTag[sc.tag] || 0) + 1;
    }

    const hudBal = document.getElementById('hudBal');
    if (hudBal) hudBal.textContent = `$${state.balance.toFixed(2)}`;
    const hudSaved = document.getElementById('hudSaved');
    if (hudSaved) hudSaved.textContent = `+$${state.savedBySkip.toFixed(2)}`;

    const statusEl = document.getElementById('chartStatus');
    if (statusEl) {
        if (choice === 'SKIP') {
            statusEl.textContent = isDecisionRight ? '🛡️ Пропуск спас ставку!' : 'ℹ️ График ушёл по сигналу';
            statusEl.style.color = isDecisionRight ? '#4ade80' : '#fcd34d';
        } else {
            statusEl.textContent = tradeWon ? `✅ ПЛЮС (+$${pnlDelta.toFixed(2)})` : `❌ МИНУС (-$${state.stake.toFixed(2)})`;
            statusEl.style.color = tradeWon ? '#4ade80' : '#ff6b5b';
        }
    }

    const fb = document.getElementById('caseFeedback');
    if (!fb) return;
    fb.className = `feedback-box show ${isDecisionRight ? 'ok' : 'bad'}`;
    const titleEl = document.getElementById('fbTitle');
    const textEl = document.getElementById('fbText');

    const prefix = timedOut ? '⏱ Время вышло (автопропуск). ' : '';
    if (isDecisionRight) {
        titleEl.textContent = choice === 'SKIP' ? '🛡️ Отличный пропуск!' : '✅ Точный вход!';
        textEl.textContent = prefix + sc.explainOk;
    } else {
        titleEl.textContent = `❌ Ошибка (правильно: ${sc.expected === 'SKIP' ? 'ПРОПУСТИТЬ' : (sc.expected === 'BUY' ? 'КУПИТЬ' : 'ПРОДАТЬ')})`;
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
        wall: 'Вход лбом в стену (потолок/пол)',
        train: 'Вход против паровоза без теней',
        chase: 'Поздний чейз после рывка +2с',
        filter: 'Фильтр пар (OTC / JPY-кроссы)',
        good: 'Пропуск хороших рабочих сигналов',
    };
    const topMistake = Object.entries(state.mistakesByTag).sort((a, b) => b[1] - a[1])[0];
    const nextModMap = { walls: 'train', train: 'timing', timing: 'exam', exam: 'exam' };
    const nextMod = nextModMap[state.module] || 'exam';

    const pnl = state.balance - 100.0;
    const rank = pct >= 90 ? '🏆 Снайпер ValutaBot' : (pct >= 75 ? '🔥 Уверенный трейдер' : '📚 Нужна ещё пара раундов');

    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>${rank}</h2>
                <span class="badge ${pct >= 75 ? 'badge-green' : 'badge-amber'}">${state.correctCount} / ${state.totalCount} (${pct}%)</span>
            </div>

            <div class="summary-grid">
                <div class="hud-box">
                    <div class="lbl">Точность решений</div>
                    <div class="val" style="color:${pct >= 75 ? 'var(--green)' : 'var(--amber)'}">${pct}%</div>
                </div>
                <div class="hud-box">
                    <div class="lbl">Спасено пропусками</div>
                    <div class="val" style="color:var(--green)">+$${state.savedBySkip.toFixed(2)}</div>
                </div>
                ${state.module === 'exam' ? `
                <div class="hud-box">
                    <div class="lbl">Итоговый банк</div>
                    <div class="val">$${state.balance.toFixed(2)}</div>
                </div>
                <div class="hud-box">
                    <div class="lbl">Чистый PnL</div>
                    <div class="val" style="color:${pnl >= 0 ? 'var(--green)' : 'var(--red)'}">${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}</div>
                </div>` : ''}
            </div>

            <div class="info-box" style="margin-bottom:12px">
                <h3>🔍 Диагностика</h3>
                <p style="font-size:13.5px;color:#dbe4ff">
                    ${topMistake
                        ? `Чаще всего ошибка была здесь: <b>${tagNames[topMistake[0]] || topMistake[0]}</b> (${topMistake[1]} раз). Пройди этот блок ещё раз — и рефлекс закрепится!`
                        : 'Ноль ошибок! Идеальная дисциплина: ты забрал все сильные входы и спокойно пропустил все ловушки.'}
                </p>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <button type="button" class="act-btn btn-skip" id="btnRetry">↻ Пройти ещё раз</button>
                <button type="button" class="act-btn btn-primary" style="margin-top:0" id="btnNextMod">
                    ${state.module === 'exam' ? '🚀 К началу' : 'Следующий модуль →'}
                </button>
            </div>
        </section>
    `;

    document.getElementById('btnRetry').onclick = () => { sfxClick(); startPractice(state.module); };
    document.getElementById('btnNextMod').onclick = () => {
        sfxClick();
        switchModule(state.module === 'exam' ? 'setup' : nextMod);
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
    btnSfx.textContent = state.sfxOn ? '🔔 Звук' : '🔕 Без звука';
};

renderApp();
