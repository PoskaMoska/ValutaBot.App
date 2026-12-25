import { SETUP_QUIZ, TRAINER_SCENARIOS } from './trainer-data.js?v=20261225_v1';

const STORAGE_KEY = 'vbot_trainer_progress_v1';

const state = {
    module: 'setup',
    voiceOn: true,
    sfxOn: true,
    progress: loadProgress(),
    // Module practice state
    view: 'lesson', // 'lesson' | 'practice' | 'summary'
    caseIdx: 0,
    cases: [],
    answered: false,
    animating: false,
    animTimer: null,
    visibleCount: 24,
    // Quiz state (Module 0)
    quizIdx: 0,
    quizScore: 0,
    // Session stats
    correctCount: 0,
    totalCount: 0,
    balance: 100.0,
    stake: 2.0,
    savedBySkip: 0.0,
    mistakesByTag: {},
    streakLosses: 0,
    timerId: null,
    timeLeft: 0,
};

function loadProgress() {
    try {
        return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch (_) {
        return {};
    }
}

function saveProgress() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state.progress));
    } catch (_) {}
    renderDoneBadges();
}

function renderDoneBadges() {
    ['setup', 'walls', 'train', 'timing', 'exam'].forEach(m => {
        const el = document.getElementById(`done-${m}`);
        if (el) el.textContent = state.progress[m] ? '✅' : '';
    });
}

// ==================== VOICEOVER (Web Speech API ru-RU) & SOUND FX ====================
let audioCtx = null;

function playTone(freqs, duration = 0.14, type = 'sine', vol = 0.08) {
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
            osc.frequency.setValueAtTime(f, now + idx * 0.075);
            gain.gain.setValueAtTime(vol, now + idx * 0.075);
            gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.075 + duration);
            osc.connect(gain);
            gain.connect(audioCtx.destination);
            osc.start(now + idx * 0.075);
            osc.stop(now + idx * 0.075 + duration + 0.02);
        });
    } catch (_) {}
}

function sfxClick() { playTone([520], 0.06, 'triangle', 0.06); }
function sfxWin() { playTone([523.25, 659.25, 783.99], 0.16, 'sine', 0.09); }
function sfxSkipOk() { playTone([440, 587.33], 0.14, 'triangle', 0.08); }
function sfxLoss() { playTone([260, 196], 0.18, 'sawtooth', 0.06); }

function stopSpeech() {
    try {
        if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    } catch (_) {}
}

function speakText(text, force = false) {
    if (!force && !state.voiceOn) return;
    if (!('speechSynthesis' in window) || !text) return;
    try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'ru-RU';
        u.rate = 1.04;
        u.pitch = 1.0;
        const voices = window.speechSynthesis.getVoices() || [];
        const ru = voices.find(v => /ru/i.test(v.lang) && /Google|Microsoft|Yandex|Milena|Katya/i.test(v.name))
            || voices.find(v => /ru/i.test(v.lang));
        if (ru) u.voice = ru;
        window.speechSynthesis.speak(u);
    } catch (_) {}
}

// ==================== INDICATORS MATH (BB 14/2 & EMA 9) ====================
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
        if (i < win - 1) {
            bbMid.push(null); bbUp.push(null); bbDn.push(null);
            continue;
        }
        let sum = 0;
        for (let j = i - win + 1; j <= i; j++) sum += closes[j];
        const mean = sum / win;
        let sq = 0;
        for (let j = i - win + 1; j <= i; j++) sq += (closes[j] - mean) ** 2;
        const std = Math.sqrt(sq / win);
        bbMid.push(mean);
        bbUp.push(mean + 2 * std);
        bbDn.push(mean - 2 * std);
    }
    return { ema, bbMid, bbUp, bbDn };
}

// ==================== POCKET OPTION STYLE CANVAS RENDERER ====================
function drawPoChart(canvas, scenario, visibleCount, showOutcome = false) {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(300, Math.floor(rect.width));
    const H = Math.max(200, Math.floor(rect.height));
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    // Background grid
    ctx.fillStyle = '#080d1a';
    ctx.fillRect(0, 0, W, H);

    const allCandles = scenario.candles;
    const inds = computeIndicators(allCandles);
    // Display window starts at bar 8 (after warmup) so ~16 pre-candles + up to 5 post-candles fit cleanly
    const startIdx = 8;
    const endIdx = Math.min(allCandles.length, visibleCount);
    const totalSlots = allCandles.length - startIdx;
    const slice = allCandles.slice(startIdx, endIdx);

    // Price scale (include levelPrice & userEntryPrice so nothing clips)
    let minP = Infinity, maxP = -Infinity;
    for (let i = startIdx; i < endIdx; i++) {
        const c = allCandles[i];
        minP = Math.min(minP, c[2]);
        maxP = Math.max(maxP, c[1]);
        if (inds.bbDn[i] !== null) minP = Math.min(minP, inds.bbDn[i]);
        if (inds.bbUp[i] !== null) maxP = Math.max(maxP, inds.bbUp[i]);
    }
    if (scenario.levelPrice) {
        minP = Math.min(minP, scenario.levelPrice);
        maxP = Math.max(maxP, scenario.levelPrice);
    }
    if (scenario.userEntryPrice) {
        minP = Math.min(minP, scenario.userEntryPrice);
        maxP = Math.max(maxP, scenario.userEntryPrice);
    }
    const padP = Math.max((maxP - minP) * 0.12, 1e-5);
    minP -= padP;
    maxP += padP;

    const padL = 10, padR = 62, padT = 16, padB = 18;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const toY = p => padT + ((maxP - p) / (maxP - minP)) * plotH;
    const stepX = plotW / totalSlots;
    const toX = idx => padL + (idx - startIdx + 0.5) * stepX;

    // Subtle grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.045)';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
        const y = padT + (plotH * g) / 4;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
        const pVal = maxP - ((maxP - minP) * g) / 4;
        ctx.fillStyle = '#64748b';
        ctx.font = '10px ui-monospace, Consolas, monospace';
        ctx.fillText(pVal.toFixed(scenario.pair.includes('JPY') ? 3 : 5), W - padR + 5, y + 3);
    }

    // Bollinger Bands shaded area
    ctx.beginPath();
    let started = false;
    for (let i = startIdx; i < endIdx; i++) {
        if (inds.bbUp[i] === null) continue;
        const x = toX(i), y = toY(inds.bbUp[i]);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    for (let i = endIdx - 1; i >= startIdx; i--) {
        if (inds.bbDn[i] === null) continue;
        ctx.lineTo(toX(i), toY(inds.bbDn[i]));
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(34, 197, 94, 0.08)';
    ctx.fill();

    // BB upper & lower borders
    const drawLine = (arr, color, width = 1.2) => {
        ctx.beginPath();
        let st = false;
        for (let i = startIdx; i < endIdx; i++) {
            if (arr[i] === null) continue;
            const x = toX(i), y = toY(arr[i]);
            if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
    };
    drawLine(inds.bbUp, 'rgba(134, 239, 172, 0.45)', 1.1);
    drawLine(inds.bbDn, 'rgba(251, 191, 36, 0.45)', 1.1);
    // EMA 9 cyan line
    drawLine(inds.ema, '#22d3ee', 1.8);

    // Wall (Ceiling / Floor) dashed level if present
    if (scenario.levelPrice && (showOutcome || scenario.module === 'walls')) {
        const ly = toY(scenario.levelPrice);
        ctx.save();
        ctx.setLineDash([5, 4]);
        ctx.strokeStyle = scenario.levelType === 'ceiling' ? 'rgba(239, 68, 68, 0.78)' : 'rgba(34, 197, 94, 0.78)';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(padL, ly); ctx.lineTo(W - padR, ly); ctx.stroke();
        ctx.restore();
        ctx.fillStyle = scenario.levelType === 'ceiling' ? '#fca5a5' : '#86efac';
        ctx.font = 'bold 10px sans-serif';
        ctx.fillText(scenario.levelType === 'ceiling' ? 'ПОТОЛОК (СТЕНА)' : 'ПОЛ (СТЕНА)', padL + 6, ly - 5);
    }

    // Vertical signal line (between bar preCount-1 and preCount)
    const sigX = padL + (scenario.preCount - startIdx) * stepX;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(sigX, padT); ctx.lineTo(sigX, H - padB); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = '#c4b5fd';
    ctx.font = 'bold 9.5px sans-serif';
    ctx.fillText('СИГНАЛ', sigX - 18, padT - 4);

    // Draw candles
    const candleW = Math.max(5, Math.min(14, stepX * 0.64));
    for (let i = startIdx; i < endIdx; i++) {
        const [o, h, l, c] = allCandles[i];
        const x = toX(i);
        const isUp = c >= o;
        const color = isUp ? '#22c55e' : '#ef4444';
        const isPost = i >= scenario.preCount;

        // Wick
        ctx.strokeStyle = color;
        ctx.lineWidth = isPost ? 1.8 : 1.4;
        ctx.beginPath();
        ctx.moveTo(x, toY(h));
        ctx.lineTo(x, toY(l));
        ctx.stroke();

        // Body
        const yTop = toY(Math.max(o, c));
        const yBot = toY(Math.min(o, c));
        const bH = Math.max(2, yBot - yTop);
        ctx.fillStyle = color;
        ctx.fillRect(x - candleW / 2, yTop, candleW, bH);
    }

    // Bot entry price dashed line
    const botY = toY(scenario.botEntryPrice);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(139, 92, 246, 0.75)';
    ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(sigX - 24, botY); ctx.lineTo(W - padR, botY); ctx.stroke();
    ctx.restore();

    // If user entry differs (+2s chase or micro-pullback), draw bright yellow line!
    if (Math.abs(scenario.userEntryPrice - scenario.botEntryPrice) > 1e-7) {
        const uY = toY(scenario.userEntryPrice);
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.8;
        ctx.beginPath(); ctx.moveTo(sigX, uY); ctx.lineTo(W - padR, uY); ctx.stroke();
        ctx.fillStyle = '#fbbf24';
        ctx.font = 'bold 10px sans-serif';
        const isBetterPrice = scenario.botDir === 'BUY'
            ? scenario.userEntryPrice < scenario.botEntryPrice
            : scenario.userEntryPrice > scenario.botEntryPrice;
        const lbl = isBetterPrice ? 'ТВОЙ КЛИК (+2с, ОТКАТ!)' : 'ТВОЙ КЛИК (+2с, ПОЗДНО!)';
        ctx.fillText(lbl, Math.max(padL + 4, sigX - 75), uY - 5);
    }

    // Current price pill on right axis
    const lastC = allCandles[endIdx - 1][3];
    const lastY = toY(lastC);
    ctx.fillStyle = '#3b82f6';
    ctx.fillRect(W - padR + 2, lastY - 8, padR - 4, 16);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 9.5px ui-monospace, Consolas, monospace';
    ctx.fillText(lastC.toFixed(scenario.pair.includes('JPY') ? 3 : 5), W - padR + 5, lastY + 3);
}

// ==================== MINI LESSON DIAGRAMS ====================
function drawMiniDiagram(canvas, kind) {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const W = Math.max(260, Math.floor(rect.width));
    const H = 175;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#080d1a';
    ctx.fillRect(0, 0, W, H);

    const drawC = (x, o, h, l, c) => {
        const col = c <= o ? '#22c55e' : '#ef4444'; // canvas y inverted (smaller y = higher price)
        ctx.strokeStyle = col; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(x, h); ctx.lineTo(x, l); ctx.stroke();
        ctx.fillStyle = col;
        ctx.fillRect(x - 6, Math.min(o, c), 12, Math.max(3, Math.abs(c - o)));
    };

    if (kind === 'walls') {
        // Dashed ceiling
        ctx.save(); ctx.setLineDash([5, 4]); ctx.strokeStyle = '#ef4444'; ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.moveTo(16, 42); ctx.lineTo(W - 16, 42); ctx.stroke(); ctx.restore();
        ctx.fillStyle = '#fca5a5'; ctx.font = 'bold 11px sans-serif';
        ctx.fillText('ПОТОЛОК (2–3 отбоя вниз)', 20, 32);

        const bars = [
            [40, 120, 80, 125, 85], [64, 85, 42, 90, 48], [88, 48, 45, 95, 90],
            [112, 90, 62, 98, 66], [136, 66, 43, 72, 46], [160, 46, 44, 102, 96],
            [184, 96, 65, 100, 70], [208, 70, 44, 74, 46],
        ];
        bars.forEach(b => drawC(...b));
        ctx.fillStyle = '#ef4444'; ctx.font = 'bold 11px sans-serif';
        ctx.fillText('❌ ВВЕРХ сюда — ПРОПУСК!', 130, 148);
    } else if (kind === 'train') {
        // EMA curve + BB upper
        ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 1.8;
        ctx.beginPath(); ctx.moveTo(16, 138); ctx.quadraticCurveTo(W * 0.5, 132, W - 20, 105); ctx.stroke();
        ctx.fillStyle = '#67e8f9'; ctx.font = 'bold 10px sans-serif';
        ctx.fillText('EMA (резинка)', 20, 154);

        const bars = [
            [40, 135, 122, 138, 125], [64, 125, 106, 128, 108], [88, 108, 86, 110, 88],
            [112, 88, 62, 90, 64], [136, 64, 34, 65, 36], [160, 36, 20, 40, 22],
        ];
        bars.forEach(b => drawC(...b));
        // Wick brake bar
        drawC(196, 28, 14, 52, 46);
        ctx.fillStyle = '#86efac'; ctx.font = 'bold 10px sans-serif';
        ctx.fillText('2–3 свеча: ВВЕРХ ок', 24, 92);
        ctx.fillStyle = '#fcd34d';
        ctx.fillText('5–6 без тени: ПРОПУСК', 100, 15);
        ctx.fillStyle = '#fca5a5';
        ctx.fillText('Тень → тормоз!', 172, 74);
    } else if (kind === 'timing') {
        // Bot entry vs Chased entry vs Close
        ctx.save(); ctx.setLineDash([4, 4]); ctx.strokeStyle = '#8b5cf6'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(20, 115); ctx.lineTo(W - 20, 115); ctx.stroke(); ctx.restore();
        ctx.fillStyle = '#c4b5fd'; ctx.font = 'bold 10.5px sans-serif';
        ctx.fillText('Цена бота: 1.0800 (ПЛЮС ✅)', 22, 132);

        ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 1.8;
        ctx.beginPath(); ctx.moveTo(110, 46); ctx.lineTo(W - 20, 46); ctx.stroke();
        ctx.fillStyle = '#fcd34d';
        ctx.fillText('Твой поздний клик: 1.0808 (МИНУС ❌)', 95, 36);

        drawC(60, 128, 110, 132, 115);
        drawC(145, 115, 42, 118, 78);
        ctx.fillStyle = '#86efac'; ctx.font = 'bold 10.5px sans-serif';
        ctx.fillText('Закрытие: 1.0805', 165, 84);
    }
}

// ==================== MODULE VIEWS ====================
const LESSON_META = {
    walls: {
        title: 'Модуль 1: «Стена» (Потолок и Пол)',
        badge: '5 реальных графиков',
        voice: 'Правило первое — не входи лбом в стену. Перед нажатием посмотри левее на последние десять-пятнадцать свечей. Если цена уже два-три раза билась в один потолок и отскакивала вниз, а бот говорит вверх — лучше пропусти. То же самое с полом: если цена упёрлась в поддержку, а бот говорит вниз — пропускай. Бери сигналы, когда впереди свободная дорога.',
        bullets: [
            '<b>Потолок («стена сверху»)</b>: цена 2–3 раза доходила до одной высоты и откатывала вниз. Если бот говорит <b>ВВЕРХ</b> прямо под потолком — <b>ПРОПУСК</b>.',
            '<b>Пол («стена снизу»)</b>: цена 2–3 раза отпрыгивала от одного минимума. Если бот говорит <b>ВНИЗ</b> прямо на полу — <b>ПРОПУСК</b>.',
            '<b>Чистая дорога</b>: цена в середине канала, до границы Боллинджера есть запас — <b>ВХОД по сигналу бота</b>.',
        ],
        caption: 'Пунктирная линия — потолок: после 2–3 отбоев входить ВВЕРХ вплотную опасно',
    },
    train: {
        title: 'Модуль 2: «Паровоз» и «Резинка EMA»',
        badge: '5 реальных графиков',
        voice: 'Правило второе — не вставай перед паровозом. Когда три-пять длинных свечей подряд без теней летят по границе Боллинджера, поезд ещё не тормозит. Вставать против него рано, а догонять на пятой свече уже поздно, потому что резинка от линии ЕМА натянута до предела. Входить по ходу хорошо на второй-третьей свече внутри канала, а на разворот — только когда появится длинная тень торможения.',
        bullets: [
            '<b>2–3-я свеча внутри Боллинджера</b> (рядом с бирюзовой EMA): импульс только начался — <b>можно брать по ходу</b>.',
            '<b>4–6-я свеча за Боллинджером БЕЗ теней</b> (огромная дыра до EMA): <b>зона ПРОПУСКА</b> — против поезда рано, вдогонку поздно.',
            '<b>Длинная тень (фитиль) у границы канала</b>: поезд реально затормозил — <b>разворот по сигналу бота надёжен</b>.',
        ],
        caption: 'Отличай начало импульса (внутри канала) от перегретого паровоза и тени торможения',
    },
    timing: {
        title: 'Модуль 3: Микро-откат vs Поздний чейз (+2с)',
        badge: '5 реальных графиков',
        voice: 'Правило третье — не покупай на самой макушке. Свайп с телефона в Покет Опшен занимает около двух секунд. Если за эти две секунды цена уже резко выстрелила в сторону сигнала — пропускай, иначе бот выиграет, а ты проиграешь на откате. А вот если цена чуть дёрнулась против сигнала — это микро-откат, ты входишь даже по лучшей цене, чем бот!',
        bullets: [
            '<b>Поздний чейз (жёлтая линия улетела в сторону сигнала)</b>: цена уже сделала рывок → после него часто идёт передышка назад. <b>ПРОПУСК!</b>',
            '<b>Микро-откат (жёлтая линия лучше цены бота)</b>: цена чуть дёрнулась против сигнала → ты получаешь <b>снайперский вход с запасом прочности!</b>',
            '<b>Золотое правило</b>: на S5 при задержке >1–2с и улетевшей цене — всегда пропуск. На s10 / s15 времени заметно больше.',
        ],
        caption: 'На одном и том же движении вход на открытии (бот) даёт ПЛЮС, а поздний клик на макушке — МИНУС',
    },
};

function renderApp() {
    clearTimers();
    stopSpeech();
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

function clearTimers() {
    if (state.animTimer) { clearInterval(state.animTimer); state.animTimer = null; }
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }
}

// ==================== MODULE 0: SETUP GUIDE + WARMUP QUIZ ====================
function renderSetupModule() {
    const root = document.getElementById('appRoot');
    const setupVoice = 'Добро пожаловать в тренажёр ВалютаБот. Сначала за одну минуту настроим Покет Опшен. Выбери японские свечи и включи два главных индикатора: Боллинджер Бэндс с параметрами двадцать и два, и линию ЕМА с периодом девять. Опционально добавь Эр Эс Ай четырнадцать и Эй Ди Экс четырнадцать. В самом боте торгуем только левую колонку живого форекса — шесть рабочих мажоров, от шестидесяти пяти процентов уверенности и выплаты от восьмидесяти процентов. Нажимай получить анализ, когда светофор становится зелёным на нулях. Ставка всегда фиксированная — один-три процента, без догона.';

    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>🚀 Как настроить Pocket Option и работать с ботом</h2>
                <button type="button" class="pill-btn" id="btnSpeakLesson">🔊 Озвучить инструкцию</button>
            </div>

            <div class="setup-grid">
                <div class="info-box">
                    <h3>📊 1. Какие индикаторы включить в Pocket Option</h3>
                    <p style="font-size:12.5px;color:var(--sub);margin-bottom:6px">Открой в PO меню <b>Индикаторы</b> (иконка линейки/графика) и включи ровно это — без лишней каши на экране:</p>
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
                    <h3>⚡ 2. Как нажимать в ValutaBot (алгоритм на 5 секунд)</h3>
                    <ul>
                        <li><b>Тип графика в PO</b>: Японские свечи, ТФ в PO = ТФ в боте (лучше всего держат ручной клик <span class="code-chip">S15</span> и <span class="code-chip">S10</span>).</li>
                        <li><b>Колонка активов</b>: выбирай левую колонку <b>FX LIVE</b> (6 мажоров: <span class="code-chip">EUR/USD</span>, <span class="code-chip">GBP/USD</span>, <span class="code-chip">USD/CAD</span>, <span class="code-chip">AUD/USD</span>, <span class="code-chip">USD/JPY</span>, <span class="code-chip">USD/CHF</span>).</li>
                        <li><b>Светофор</b>: нажимай «Получить анализ», когда индикатор становится <b>ЗЕЛЁНЫМ (<span class="code-chip">0:00</span>)</b> — особенно важно на S5.</li>
                        <li><b>Что пропускаем</b>: <span class="code-chip">OTC (51–52%)</span>, JPY-кроссы (<span class="code-chip">EUR/JPY, GBP/JPY, AUD/JPY</span>), уверенность <span class="code-chip">&lt;65%</span> и выплату <span class="code-chip">&lt;80%</span>.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <h3>🛡️ 3. Золотой риск-менеджмент</h3>
                    <ul>
                        <li><b>Ставка всегда флэт</b>: <span class="code-chip">1% – 3%</span> от депозита на одну сделку.</li>
                        <li><b>Никакого догона (мартингейла)</b>: удвоение ставки после минуса рано или поздно сжигает весь счёт.</li>
                        <li><b>Правило 3 минусов</b>: поймал 3 минуса подряд → закрыл PO минимум на 30 минут.</li>
                        <li><b>Новости</b>: ±5 минут вокруг важных новостей по доллару/евро не торгуем.</li>
                    </ul>
                </div>

                <div class="info-box">
                    <h3>🧠 4. Чеклист перед кликом (2 секунды)</h3>
                    <ul>
                        <li>Живой FX-мажор, уверенность <b>&ge; 65%</b>, выплата <b>&ge; 80%</b>?</li>
                        <li>Впереди <b>нет потолка/пола</b> («входа в стену»)?</li>
                        <li>Не встаёшь против <b>«паровоза» без теней</b> и не покупаешь на 5-й свече далеко от EMA?</li>
                        <li>За 2 секунды свайпа цена <b>не улетела далеко</b> в сторону сигнала?</li>
                    </ul>
                </div>
            </div>
        </section>

        <section class="card" id="quizCard"></section>
    `;

    document.getElementById('btnSpeakLesson').onclick = () => speakText(setupVoice, true);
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
            <p style="font-size:13.5px;color:#dbe4ff;margin-bottom:12px">Отлично! Теперь переходим к практике на <b>реальных графиках Pocket Option</b> — начни с Модуля 1 («Стена: Потолок и Пол»).</p>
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
            speakText(q.explain);
        };
    });

    document.getElementById('btnNextQuiz').onclick = () => {
        sfxClick();
        state.quizIdx++;
        renderSetupQuiz();
    };
}

// ==================== LESSON INTRO FOR MODULES 1, 2, 3 ====================
function renderLessonView(mod) {
    const meta = LESSON_META[mod];
    const root = document.getElementById('appRoot');
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>${meta.title}</h2>
                <div style="display:flex;gap:7px;align-items:center">
                    <span class="badge badge-purple">${meta.badge}</span>
                    <button type="button" class="pill-btn" id="btnSpeakRule">🔊 Озвучить правило</button>
                </div>
            </div>
            <div class="lesson-split">
                <div class="info-box">
                    <h3>📌 Простое правило</h3>
                    <ul>${meta.bullets.map(b => `<li>${b}</li>`).join('')}</ul>
                </div>
                <div class="mini-canvas-wrap">
                    <canvas id="miniDiagram"></canvas>
                    <div class="mini-caption">${meta.caption}</div>
                </div>
            </div>
            <button type="button" class="act-btn btn-primary" id="btnStartPractice">
                🎯 Начать практику на реальных графиках →
            </button>
        </section>
    `;
    drawMiniDiagram(document.getElementById('miniDiagram'), mod);
    document.getElementById('btnSpeakRule').onclick = () => speakText(meta.voice, true);
    document.getElementById('btnStartPractice').onclick = () => {
        sfxClick();
        startPractice(mod);
    };
}

function renderExamIntro() {
    const root = document.getElementById('appRoot');
    const examVoice = 'Финальный экзамен. У тебя виртуальный банк сто долларов и фиксированная ставка два доллара. Впереди двенадцать реальных ситуаций подряд: будут и сильные сигналы, и стены, и паровозы, и поздние рывки, и ловушки с ОТС или кроссами. На каждую сделку даётся десять секунд. После твоего выбора график поедет дальше. Погнали!';
    root.innerHTML = `
        <section class="card">
            <div class="card-head">
                <h2>🏆 Модуль 4: Экзамен — живая сессия ($100)</h2>
                <button type="button" class="pill-btn" id="btnSpeakExam">🔊 Озвучить условия</button>
            </div>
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
    document.getElementById('btnSpeakExam').onclick = () => speakText(examVoice, true);
    document.getElementById('btnStartExam').onclick = () => {
        sfxClick();
        startPractice('exam');
    };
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
    state.streakLosses = 0;
    state.view = 'practice';
    renderPracticeView();
}

function renderPracticeView() {
    clearTimers();
    const sc = state.cases[state.caseIdx];
    if (!sc) {
        state.view = 'summary';
        renderSummaryView();
        return;
    }

    state.answered = false;
    state.animating = false;
    state.visibleCount = sc.preCount;

    const isExam = state.module === 'exam';
    const isWarnPair = /OTC|JPY/i.test(sc.pair) && !/USD\/JPY/i.test(sc.pair);
    const isWarnProb = sc.botProb < 65;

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
                <div>
                    <span class="badge badge-purple">${sc.title} · ${state.caseIdx + 1}/${state.cases.length}</span>
                </div>
                <div style="display:flex;gap:6px">
                    <button type="button" class="pill-btn" id="btnBackLesson">📖 Правило</button>
                </div>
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
                        <span><i class="lg-dot" style="background:#86efac"></i>Bollinger 20/2</span>
                        <span><i class="lg-dot" style="background:#22d3ee"></i>EMA 9</span>
                        <span><i class="lg-dot" style="background:#8b5cf6"></i>Вход бота</span>
                        ${Math.abs(sc.userEntryPrice - sc.botEntryPrice) > 1e-7 ? '<span><i class="lg-dot" style="background:#fbbf24"></i>Цена через +2с</span>' : ''}
                    </div>
                    <span id="chartStatus" style="color:#a78bfa;font-weight:700">Жду твоего решения...</span>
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
    drawPoChart(canvas, sc, state.visibleCount, false);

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
    if (state.answered || state.animating) return;
    state.answered = true;
    state.animating = true;
    if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }

    ['btnBuy', 'btnPut', 'btnSkip'].forEach(id => {
        const b = document.getElementById(id);
        if (b) b.disabled = true;
    });
    sfxClick();

    const sc = state.cases[state.caseIdx];
    const canvas = document.getElementById('trainerCanvas');
    const statusEl = document.getElementById('chartStatus');
    if (statusEl) statusEl.textContent = '▶ График идёт... смотрим исход!';

    // Animate remaining candles smoothly one by one!
    state.animTimer = setInterval(() => {
        state.visibleCount++;
        drawPoChart(canvas, sc, state.visibleCount, true);
        if (state.visibleCount >= sc.candles.length) {
            clearInterval(state.animTimer);
            state.animTimer = null;
            state.animating = false;
            finalizeCase(sc, choice, timedOut);
        }
    }, 380);
}

function finalizeCase(sc, choice, timedOut) {
    const exitPx = sc.candles[sc.preCount][3]; // expiry after 1 bar (15s)
    const userEntry = sc.userEntryPrice;
    const isDecisionRight = choice === sc.expected;

    // Trade PnL if entered
    let tradeWon = null;
    let pnlDelta = 0;
    if (choice === 'BUY' || choice === 'PUT') {
        tradeWon = choice === 'BUY' ? exitPx > userEntry : exitPx < userEntry;
        pnlDelta = tradeWon ? state.stake * (sc.payout / 100) : -state.stake;
        state.balance = Math.max(0, state.balance + pnlDelta);
        if (!tradeWon) state.streakLosses++;
        else state.streakLosses = 0;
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
            statusEl.style.color = isDecisionRight ? '#86efac' : '#fcd34d';
        } else {
            statusEl.textContent = tradeWon ? `✅ ПЛЮС (+$${pnlDelta.toFixed(2)})` : `❌ МИНУС (-$${state.stake.toFixed(2)})`;
            statusEl.style.color = tradeWon ? '#86efac' : '#fca5a5';
        }
    }

    const fb = document.getElementById('caseFeedback');
    fb.className = `feedback-box show ${isDecisionRight ? 'ok' : 'bad'}`;
    const titleEl = document.getElementById('fbTitle');
    const textEl = document.getElementById('fbText');

    let prefix = '';
    if (timedOut) prefix = '⏱ Время вышло (автопропуск). ';
    if (isDecisionRight) {
        titleEl.textContent = choice === 'SKIP' ? '🛡️ Отличный пропуск!' : '✅ Точный вход!';
        textEl.textContent = prefix + sc.explainOk;
        speakText(sc.explainOk);
    } else {
        titleEl.textContent = `❌ Ошибка (правильно: ${sc.expected === 'SKIP' ? 'ПРОПУСТИТЬ' : (sc.expected === 'BUY' ? 'КУПИТЬ' : 'ПРОДАТЬ')})`;
        textEl.textContent = prefix + sc.explainBad;
        speakText(sc.explainBad);
    }
}

// ==================== SUMMARY VIEW ====================
function renderSummaryView() {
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

    speakText(`Модуль завершён. Точность ${pct} процентов. ${topMistake ? 'Обрати внимание на: ' + (tagNames[topMistake[0]] || '') : 'Идеальный результат без ошибок!'}`);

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

const btnVoice = document.getElementById('btnVoiceToggle');
btnVoice.onclick = () => {
    state.voiceOn = !state.voiceOn;
    btnVoice.classList.toggle('active', state.voiceOn);
    btnVoice.textContent = state.voiceOn ? '🔊 Озвучка: ВКЛ' : '🔇 Озвучка: ВЫКЛ';
    if (!state.voiceOn) stopSpeech();
    sfxClick();
};

const btnSfx = document.getElementById('btnSfxToggle');
btnSfx.onclick = () => {
    state.sfxOn = !state.sfxOn;
    btnSfx.classList.toggle('active', state.sfxOn);
    btnSfx.textContent = state.sfxOn ? '🔔 Звук' : '🔕 Без звука';
};

window.addEventListener('resize', () => {
    if (state.view === 'practice' && state.cases[state.caseIdx]) {
        drawPoChart(document.getElementById('trainerCanvas'), state.cases[state.caseIdx], state.visibleCount, state.answered);
    } else if (state.view === 'lesson' && LESSON_META[state.module]) {
        drawMiniDiagram(document.getElementById('miniDiagram'), state.module);
    }
});

renderApp();
