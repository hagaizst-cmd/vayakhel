// Bar mitzvah self-study: listen, repeat, get word-by-word feedback.
const $ = id => document.getElementById(id);
const SR = 16000, HOP = 320;
const LEVELS = [
  { name: 'פסוק אחד', verses: 1 },
  { name: '2 פסוקים', verses: 2 },
  { name: '3 פסוקים', verses: 3 },
  { name: '4 פסוקים', verses: 4 },
  { name: 'כל העלייה', verses: 999, full: true },
];
const AUTO_MAX = 3;   // automatic growth stops at 4 verses; the whole aliya is chosen by hand
const isFull = () => !!LEVELS[cur.level].full;
const MAX_CHUNK_SEC = 55;
const ORDER_HINT = { revii: 'במוקד עכשיו' };

let DATA, settings, progress = {}, days = {}, calib = {};
let db = null;
let view = 'home', cur = null;          // cur = practice state
let actx = null;
const buffers = new Map();               // section id -> AudioBuffer (44.1k)
const refReady = new Map();              // section id -> Promise

// ---------- storage: localStorage now, shared db when available ----------
const LS = 'vayakhel.v1';
function loadLocal() {
  try { return JSON.parse(localStorage.getItem(LS) || '{}'); } catch { return {}; }
}
function saveLocal() {
  try { localStorage.setItem(LS, JSON.stringify({ settings, progress, days, calib })); } catch {}
}
const pending = new Map(); let flushing = false;
function persist(path, value) {
  saveLocal();
  if (!db) return;
  pending.set(path, value);
  if (!flushing) setTimeout(flush, 800);
}
async function flush() {
  flushing = true;
  while (pending.size) {
    const [path, value] = pending.entries().next().value;
    pending.delete(path);
    try { await db.doc(path).set(JSON.parse(JSON.stringify(value))); } catch (e) { console.warn('save', path, e); }
  }
  flushing = false;
}
async function connectDb() {
  try {
    const use = window.claude?.use;
    const local = () => { $('syncnote').textContent = 'ההתקדמות נשמרת בטלפון הזה.'; };
    if (!use) return local();
    db = await use('db');
    if (!db) return local();
    const t = setTimeout(() => { $('syncnote').textContent = 'ההתקדמות נשמרת בטלפון הזה.'; }, 10000);
    const [s, p, d, c] = await Promise.all(['state/settings', 'state/progress', 'state/days', 'state/calib']
      .map(x => db.doc(x).get().catch(() => null)));
    clearTimeout(t);
    if (s?.exists) settings = { ...settings, ...s.data() };
    if (p?.exists) progress = mergeProgress(progress, structuredClone(p.data()));
    if (d?.exists) days = { ...structuredClone(d.data()), ...days, ...mergeDays(d.data()) };
    if (c?.exists) calib = structuredClone(c.data());
    saveLocal();
    $('syncnote').textContent = 'ההתקדמות נשמרת ומסונכרנת: אפשר לראות אותה גם ממכשיר אחר.';
    render();
  } catch (e) { console.warn('db', e); }
}
function mergeProgress(local, remote) {
  const out = { ...remote };
  for (const [k, v] of Object.entries(local)) {
    if (!out[k] || (v.updated || 0) > (out[k].updated || 0)) out[k] = v;
  }
  return out;
}
function mergeDays(remote) {
  const out = {};
  for (const [k, v] of Object.entries(days)) {
    const r = remote[k];
    out[k] = !r || (v.sec || 0) >= (r.sec || 0) ? v : r;
  }
  return out;
}

// ---------- helpers ----------
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => t.hidden = true, ms);
}
const sec = id => DATA.sections.find(s => s.id === id);
function secProg(id) {
  if (!progress[id]) progress[id] = { level: 0, v2: 1, word: 0, streak: 0, fails: 0, verses: {}, updated: 0 };
  return progress[id];
}
function mastery(id) {
  const s = sec(id), p = progress[id];
  if (!p) return 0;
  const m = s.verses.map(v => p.verses[v.ref]?.m || 0);
  return m.reduce((a, b) => a + b, 0) / m.length;
}
function heb(n) {
  n = +n; if (!n) return '';
  const ones = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'], tens = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
  let r = (n >= 100 ? 'ק'.repeat(0) : '') + tens[Math.floor((n % 100) / 10)] + ones[n % 10];
  r = r.replace('יה', 'טו').replace('יו', 'טז');
  return r.length > 1 ? r.slice(0, -1) + '״' + r.slice(-1) : r + '׳';
}
const hebRef = ref => String(ref).includes(':') ? String(ref).split(':').map(heb).join(' ') : heb(ref);
const flatWords = s => s._flat || (s._flat = s.verses.flatMap((v, vi) => v.w.map((w, wi) => ({ ...w, vi, wi }))));

// chunks for a level: arrays of [fromWord, toWord) in flat indices
function chunks(s, level) {
  if (s._chunks?.[level]) return s._chunks[level];
  const L = LEVELS[level].verses, out = [];
  let idx = 0;
  const vr = s.verses.map(v => { const a = idx; idx += v.w.length; return [a, idx]; });
  const dur = (a, b) => s._flat[b - 1].t[1] - s._flat[a].t[0];
  flatWords(s);
  if (LEVELS[level].full) { out.push([0, idx]); (s._chunks ||= {})[level] = out; return out; }
  // whole verses only: the smallest chunk is one full verse
  for (let i = 0; i < vr.length;) {
    let j = i + 1;
    while (j < vr.length && j - i < L && dur(vr[i][0], vr[j][1]) <= MAX_CHUNK_SEC) j++;
    out.push([vr[i][0], vr[j - 1][1]]);
    i = j;
  }
  (s._chunks ||= {})[level] = out;
  return out;
}
const chunkIndexFor = (s, level, word) => Math.max(0, chunks(s, level).findIndex(([a, b]) => word >= a && word < b));

// scoring units inside a chunk
function units(s, a, b) {
  const f = flatWords(s), out = [];
  for (let i = a; i < b; i++) {
    const w = f[i];
    const last = out[out.length - 1];
    if (last && last.u === w.u) { last.b = i + 1; last.t1 = w.t[1]; last.txt += ' ' + w.d; }
    else out.push({ u: w.u, a: i, b: i + 1, t0: w.t[0], t1: w.t[1], txt: w.d });
  }
  return out;
}

// ---------- audio ----------
function ctx() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') actx.resume();
  return actx;
}
async function loadSection(s, onProgress) {
  if (buffers.has(s.id)) return buffers.get(s.id);
  const res = await fetch(s.audio);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader(); const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress?.(got, total);
  }
  const buf = new Uint8Array(got); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  const ab = await ctx().decodeAudioData(buf.buffer);
  buffers.set(s.id, ab);
  return ab;
}
async function to16k(ab) {
  const len = Math.ceil(ab.duration * SR);
  const off = new OfflineAudioContext(1, len, SR);
  const src = off.createBufferSource(); src.buffer = ab; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return out.getChannelData(0).slice();
}

// worker
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let rid = 0; const waits = new Map();
worker.onmessage = e => { const w = waits.get(e.data.rid); if (w) { waits.delete(e.data.rid); e.data.type === 'error' ? w.rej(new Error(e.data.msg)) : w.res(e.data); } };
const ask = (msg, transfer) => new Promise((res, rej) => { const id = ++rid; waits.set(id, { res, rej }); worker.postMessage({ ...msg, rid: id }, transfer); });

function prepRef(s) {
  if (!refReady.has(s.id)) {
    refReady.set(s.id, (async () => {
      const ab = buffers.get(s.id);
      const pcm = await to16k(ab);
      await ask({ type: 'ref', id: s.id, pcm }, [pcm.buffer]);
    })());
  }
  return refReady.get(s.id);
}

// ---------- views ----------
function show(v) {
  view = v;
  for (const id of ['home', 'practice', 'progress', 'settings']) $('v-' + id).hidden = id !== v;
  for (const b of $('tabs').children) b.setAttribute('aria-current', String(b.dataset.v === v || (v === 'practice' && b.dataset.v === 'home')));
  $('back').hidden = v !== 'practice';
  $('title').textContent = v === 'practice' && cur ? cur.s.title : 'לימוד פרשת ויקהל';
  if (v !== 'practice') stopAll();
  render();
  scrollTo(0, 0);
}
function render() {
  if (!DATA) return;
  if (view === 'home') renderHome();
  if (view === 'progress') renderProgress();
  if (view === 'settings') renderSettings();
}
function daysLeft() {
  const [y, m, d] = (settings.date || '2027-03-05').split('-').map(Number);
  const t = new Date(y, m - 1, d), n = new Date(); n.setHours(0, 0, 0, 0);
  return Math.round((t - n) / 864e5);
}
function renderHome() {
  const dl = daysLeft();
  $('count').innerHTML = dl > 0 ? `${dl}<small>ימים לבר מצווה</small>` : dl === 0 ? 'היום הבר מצווה!' : 'מזל טוב!';
  const f = sec(settings.focus) || sec('revii');
  const fm = Math.round(mastery(f.id) * 100);
  $('focus').innerHTML = `<div><div style="opacity:.8;font-size:14px">במוקד עכשיו</div><b>${esc(f.title)}</b> · ${fm}% שליטה</div><button class="go" data-go="${f.id}">להתאמן</button>`;
  $('list').innerHTML = DATA.sections.map(s => {
    const m = Math.round(mastery(s.id) * 100), p = progress[s.id];
    const sub = p ? (LEVELS[p.level].full ? 'כל העלייה ברצף' : `${LEVELS[p.level].name} בכל פעם`) : `${s.verses.length} ${s.id === 'brachot' ? 'קטעים' : 'פסוקים'} · עוד לא התחיל`;
    return `<button class="card" data-go="${s.id}"><div><div class="nm">${esc(s.title)}${s.id === settings.focus ? '<span class="tag">במוקד</span>' : ''}</div><div class="sub">${esc(sub)}</div></div>
      <div class="meter">${m}%<div class="bar"><i style="width:${m}%"></i></div></div></button>`;
  }).join('');
}
function renderProgress() {
  const all = Object.values(days);
  const totalMin = Math.round(all.reduce((a, d) => a + (d.sec || 0), 0) / 60);
  let streak = 0;
  for (let i = 0; ; i++) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (days[k]?.att) streak++; else if (i > 0) break;
  }
  const att = all.reduce((a, d) => a + (d.att || 0), 0);
  $('stats').innerHTML = [[totalMin, 'דקות תרגול'], [streak, 'ימים ברצף'], [att, 'ניסיונות']]
    .map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join('');
  const ds = [], labs = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    ds.push(Math.round((days[k]?.sec || 0) / 60)); labs.push('אבגדהוש'[d.getDay()]);
  }
  const mx = Math.max(10, ...ds);
  $('days').innerHTML = ds.map(v => `<div class="${v ? '' : 'zero'}" style="height:${Math.max(2, v / mx * 100)}%" title="${v} דקות"></div>`).join('');
  $('dlab').innerHTML = labs.map(l => `<span>${l}</span>`).join('');
  $('secprog').innerHTML = DATA.sections.map(s => {
    const p = progress[s.id];
    const cells = s.verses.map(v => {
      const st = p?.verses[v.ref];
      const c = !st ? 'var(--line)' : st.m >= .8 ? 'var(--ok)' : st.m >= .55 ? '#d49b12' : 'var(--bad)';
      return `<i style="background:${c}" title="${esc(hebRef(v.ref))}">${esc(heb(String(v.ref).split(':').pop()))}</i>`;
    }).join('');
    const last = p?.updated ? new Date(p.updated).toLocaleDateString('he-IL') : 'עוד לא';
    return `<div class="secprog"><div class="top"><b>${esc(s.title)}</b><span class="note">${Math.round(mastery(s.id) * 100)}% · תרגול אחרון: ${esc(last)}</span></div><div class="cells">${cells}</div></div>`;
  }).join('');
}
function renderSettings() {
  $('sDate').value = settings.date;
  $('sFocus').innerHTML = DATA.sections.map(s => `<option value="${s.id}" ${s.id === settings.focus ? 'selected' : ''}>${esc(s.title)}</option>`).join('');
  $('sSens').value = settings.sens;
  $('sSensV').textContent = settings.sens >= 1.1 ? '(מחמיר)' : settings.sens <= 0.9 ? '(סלחני)' : '(רגיל)';
  $('sAuto').checked = settings.auto;
  $('sAdapt').checked = settings.adapt;
  $('sPersonal').checked = settings.personal !== false;
  const pt = personal();
  $('sPersonalV').textContent = settings.personal === false ? 'כבוי.' : pt.on ? `פעיל: נלמד מ-${pt.n} ניסיונות בטלפון הזה.` : `ייכנס לפעולה אחרי ${Math.max(0, 6 - pt.n)} ניסיונות נוספים.`;
}

// ---------- personal calibration ----------
// Learned on this phone from the scores of earlier attempts (no audio is kept).
// A voice that is far from the teacher's (a child's timbre, a different key) raises every score a little;
// the thresholds follow this voice's typical level, within limits that still catch a wrong word or tune.
function personal() {
  const log = (calib.log || []).filter(e => e.so?.length);
  const so = [], me = [];
  for (const e of log) e.so.forEach((s, i) => { if (s < 5) { so.push(s); me.push(e.me[i]); } });
  if (settings.personal === false || log.length < 6 || so.length < 80) return { on: false, n: log.length };
  const q = (x, p) => { const y = [...x].sort((a, b) => a - b); return y[Math.floor(p * (y.length - 1))]; };
  const sT = Math.max(0.88, Math.min(1.0, 2.1 * q(so, 0.5)));
  const mT = Math.max(2.2, Math.min(2.6, 2.2 + 0.6 * Math.max(0, q(me, 0.7) - 0.6)));
  return { on: true, n: log.length, sT: +sT.toFixed(2), mT: +mT.toFixed(2) };
}

// ---------- practice ----------
async function openSection(id) {
  const s = sec(id); flatWords(s);
  const p = secProg(id);
  cur = { s, p, level: p.level, ci: chunkIndexFor(s, p.level, p.word), result: null, mode: 'listen', busy: false, me: null };
  show('practice');
  drawText();
  setStatus('טוען את ההקלטה של המלמד…');
  setButtons(true);
  try {
    await loadSection(s, (g, t) => setStatus(`טוען את ההקלטה של המלמד… ${t ? Math.round(g / t * 100) + '%' : Math.round(g / 1024) + ' KB'}`));
    setStatus('לחץ „שמע” כדי לשמוע את המלמד, ואחר כך „עכשיו אני” וחזור אחריו.');
    setButtons(false);
    prepRef(s).catch(e => console.warn(e));
  } catch (e) {
    setStatus('לא הצלחתי לטעון את ההקלטה. בדוק את החיבור ונסה שוב.', 'badr');
  }
}
function curChunk() { return chunks(cur.s, cur.level)[cur.ci]; }
function drawText() {
  const s = cur.s, f = flatWords(s), [a, b] = curChunk();
  const res = cur.result;
  let html = '', i = 0, lastV = -1;
  s.verses.forEach((v, vi) => {
    v.w.forEach(w => {
      let cls = 'w ' + (i >= a && i < b ? 'in' : 'out');
      if (res && i >= a && i < b) { const r = res.byWord[i]; if (r) cls += r.ok ? ' ok' : ' bad'; }
      if (s.nikud && vi !== lastV && String(v.ref).includes(':')) { html += `<span class="vn">${esc(heb(String(v.ref).split(':').pop()))}</span>`; lastV = vi; }
      if (s.nikud && !w.n) cls += ' kt';   // ketiv that is not read
      const tx = s.nikud ? w.n : w.d;
      html += `<span class="${cls}" data-i="${i}">${esc(tx)}</span>` + (s.nikud && tx.endsWith('־') ? '' : ' ');
      i++;
    });
    if (v.brk === 'P' || s.nikud) html += '<span class="p"></span>';
    else if (v.brk === 'S') html += '<span class="gap"></span>';
  });
  const t = $('txt'); t.className = 'txt' + (s.nikud ? ' nik' : ''); t.innerHTML = html;
  const n = chunks(s, cur.level).length;
  const refs = [f[a].vi, f[b - 1].vi].map(x => s.verses[x].ref);
  $('cinfo').innerHTML = `קטע <b>${cur.ci + 1}</b> מתוך ${n} · ${s.id === 'brachot' ? 'קטע ' : 'פסוק '}${esc(refs[0] === refs[1] ? hebRef(refs[0]) : hebRef(refs[0]) + ' – ' + hebRef(refs[1]))}`;
  $('linfo').textContent = isFull() ? 'כל העלייה ברצף' : LEVELS[cur.level].name + ' בכל פעם';
  document.querySelectorAll('#modes [data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === cur.mode)));
  $('bListen').lastChild.textContent = cur.mode === 'together' ? 'קראו יחד' : 'שמע';
  $('bRec').hidden = cur.mode === 'together';
  $('bListen').classList.toggle('main', cur.mode === 'together');
  $('bPrev').disabled = cur.ci === 0; $('bNext').disabled = cur.ci >= n - 1;
  document.querySelectorAll('#lvls [data-lv]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.lv === cur.level)));
  requestAnimationFrame(() => {
    const el = t.querySelector(`[data-i="${a}"]`), box = $('scroll');
    if (el) box.scrollTop = el.offsetTop - box.offsetTop - 12;
  });
}
function setStatus(html, cls = '') { const s = $('status'); s.className = 'status ' + cls; s.innerHTML = html; }
function setButtons(dis) { for (const id of ['bListen', 'bRec']) $(id).disabled = dis; }

let playing = null;
function stopPlay() { if (playing) { try { playing.src.stop(); } catch {} cancelAnimationFrame(playing.raf); playing = null; } for (const el of document.querySelectorAll('.w.now')) el.classList.remove('now'); }
function play(t0, t1, highlight = true, keepRec = false) {
  stopPlay();
  return new Promise(res => {
    const ab = buffers.get(cur.s.id); if (!ab) return res();
    const c = ctx(); const src = c.createBufferSource(); src.buffer = ab; src.connect(c.destination);
    const start = c.currentTime + 0.05; src.start(start, t0, t1 - t0);
    const f = flatWords(cur.s), [a, b] = curChunk();
    let last = -1;
    const tick = () => {
      const t = t0 + (c.currentTime - start);
      if (highlight) {
        let k = -1; for (let i = a; i < b; i++) if (t >= f[i].t[0] && t < f[i].t[1]) { k = i; break; }
        if (k !== last) {
          document.querySelector('.w.now')?.classList.remove('now');
          const el = k >= 0 ? $('txt').querySelector(`[data-i="${k}"]`) : null;
          if (el) {
            el.classList.add('now');
            const box = $('scroll'), top = el.offsetTop - box.offsetTop;
            if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 70) box.scrollTop = top - 40;
          }
          last = k;
        }
      }
      playing && (playing.raf = requestAnimationFrame(tick));
    };
    playing = { src, raf: requestAnimationFrame(tick) };
    src.onended = () => { if (playing?.src === src) stopPlay(); res(); };
  });
}
async function listen() {
  if (cur.busy) return;
  if (rec) return stopRec();
  const [a, b] = curChunk(), f = flatWords(cur.s);
  cur.result = null; drawText();
  setStatus('🔊 המלמד קורא. עקוב אחרי המילים המודגשות.');
  $('bListen').disabled = true;
  await play(f[a].t[0], f[b - 1].t[1]);
  $('bListen').disabled = false;
  if (view !== 'practice') return;
  if (settings.auto && cur.mode === 'listen') startRec();
  else setStatus('עכשיו תורך: לחץ „עכשיו אני” וקרא את הקטע.');
}

// recording
let rec = null;
async function startRec(together = false) {
  if (rec || cur.busy) return;
  stopPlay();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: together, noiseSuppression: false, autoGainControl: true } });
  } catch (e) {
    setStatus(e.name === 'NotFoundError' ? 'לא נמצא מיקרופון בטלפון.' : 'אין גישה למיקרופון. צריך לאשר גישה למיקרופון (בדפדפן Chrome, לא באפליקציית Claude).', 'badr');
    return;
  }
  const c = ctx();
  const srcN = c.createMediaStreamSource(stream);
  const an = c.createAnalyser(); an.fftSize = 1024; srcN.connect(an);
  const mr = new MediaRecorder(stream); const parts = [];
  mr.ondataavailable = e => e.data.size && parts.push(e.data);
  const [a, b] = curChunk(), f = flatWords(cur.s);
  const refDur = f[b - 1].t[1] - f[a].t[0];
  const maxMs = (refDur * 2.2 + 6) * 1000;
  const t0 = performance.now();
  const quietMs = isFull() ? 6000 : 2600;
  rec = { stream, mr, an, parts, heard: false, lastLoud: t0, t0, together, playEnd: 0 };
  $('bRec').classList.add('rec'); $('bRec').lastChild.textContent = 'סיימתי';
  if (together) { $('bListen').classList.add('rec'); $('bListen').lastChild.textContent = 'סיימתי'; }
  const what = together ? 'קוראים יחד עם המלמד… (עם אוזניות הבדיקה מדויקת יותר)' : isFull() ? 'מקליט… קרא את כל העלייה, ובסוף לחץ „סיימתי”' : 'מקליט… קרא את הקטע';
  setStatus(`🎤 <span>${what}</span> <span class="level"><i id="lvl"></i></span>`);
  const buf = new Float32Array(an.fftSize);
  const loop = () => {
    if (!rec) return;
    an.getFloatTimeDomainData(buf);
    let e = 0; for (const v of buf) e += v * v; e = Math.sqrt(e / buf.length);
    const db = 20 * Math.log10(e + 1e-9);
    const now = performance.now();
    $('lvl') && ($('lvl').style.width = Math.max(0, Math.min(100, (db + 60) * 2)) + '%');
    if (db > -38) { rec.heard = true; rec.lastLoud = now; }
    if (rec.together) {
      // stop shortly after the teacher's audio ends (and the student has stopped too)
      if (rec.playEnd && ((now - rec.playEnd > 1200 && now - rec.lastLoud > 900) || now - rec.playEnd > 5000)) return stopRec();
    } else if ((rec.heard && now - rec.lastLoud > quietMs && now - t0 > 1500) || now - t0 > maxMs || (!rec.heard && now - t0 > 12000)) return stopRec();
    rec.raf = requestAnimationFrame(loop);
  };
  mr.onstop = () => finishRec(parts, mr.mimeType);
  mr.start();
  rec.raf = requestAnimationFrame(loop);
  if (together) {
    const me = rec;
    play(f[a].t[0], f[b - 1].t[1], true, true).then(() => { if (rec === me) me.playEnd = performance.now(); });
  }
}
function stopRec() {
  if (!rec) return;
  cancelAnimationFrame(rec.raf);
  const r = rec; rec = null;
  if (r.together) stopPlay();
  try { r.mr.stop(); } catch {}
  r.stream.getTracks().forEach(t => t.stop());
  $('bRec').classList.remove('rec'); $('bRec').lastChild.textContent = 'עכשיו אני';
  if (r.together) { $('bListen').classList.remove('rec'); $('bListen').lastChild.textContent = 'קראו יחד'; }
}
function stopAll() { stopPlay(); stopRec(); }
async function finishRec(parts, type) {
  if (view !== 'practice') return;
  cur.busy = true; setButtons(true);
  setStatus(isFull() ? '⏳ בודק את כל העלייה… זה לוקח כמה שניות.' : '⏳ בודק…');
  try {
    const blob = new Blob(parts, { type });
    const ab = await ctx().decodeAudioData(await blob.arrayBuffer());
    cur.me = ab; $('bMe').disabled = false;
    const pcm = await to16k(ab);
    await prepRef(cur.s);
    const [a, b] = curChunk();
    const fr = t => Math.round(t * SR / HOP), toMsg = u => ({ a: fr(u.t0), b: fr(u.t1), t: u.txt });
    let us, msg;
    if (isFull()) {
      // long recording: scored in groups of up to 2 verses after a coarse alignment of the whole thing
      const gs = chunks(cur.s, 1).filter(([ga, gb]) => ga >= a && gb <= b).map(([ga, gb]) => units(cur.s, ga, gb));
      us = gs.flat();
      msg = { type: 'analyzeLong', id: cur.s.id, pcm, sens: settings.sens, groups: gs.map(g => g.map(toMsg)) };
    } else {
      us = units(cur.s, a, b);
      msg = { type: 'analyze', id: cur.s.id, pcm, sens: settings.sens, units: us.map(toMsg) };
    }
    const pt = personal();
    if (pt.on) { msg.sT = pt.sT; msg.mT = pt.mT; }
    cur.pcm = pcm.slice(); cur.pt = pt;
    const { r } = await ask(msg, [pcm.buffer]);
    handleResult(r, us);
  } catch (e) {
    console.error(e);
    setStatus('משהו השתבש בבדיקה. נסה שוב.', 'badr');
  }
  cur.busy = false; setButtons(false);
}
function handleResult(r, us) {
  if (r.error) {
    const m = { silence: 'לא שמעתי כלום. דבר קרוב יותר לטלפון ונסה שוב.', short: 'ההקלטה קצרה מדי: נראה שלא קראת את כל הקטע.', long: 'ההקלטה ארוכה הרבה יותר מהקטע. נסה שוב, רק את הקטע המסומן.', align: 'לא הצלחתי להשוות. נסה שוב.' };
    setStatus(m[r.error] || m.align, 'badr');
    return;
  }
  const s = cur.s, p = cur.p, [a, b] = curChunk();
  const byWord = {}; let ok = 0;
  r.words.forEach((w, i) => {
    const u = us[i];
    for (let k = u.a; k < u.b; k++) byWord[k] = w;
    if (w.ok) ok++;
  });
  const acc = ok / r.words.length;
  cur.result = { byWord, acc, r, us };
  // verse mastery
  const f = flatWords(s), per = {};
  for (let k = a; k < b; k++) { const ref = s.verses[f[k].vi].ref; (per[ref] ||= [0, 0]); per[ref][1]++; if (byWord[k]?.ok) per[ref][0]++; }
  const wgt = cur.mode === 'test' ? 0.5 : cur.mode === 'together' ? 0.15 : 0.35;
  for (const [ref, [g, n]] of Object.entries(per)) {
    const v = p.verses[ref] || { m: 0, n: 0 };
    v.m = +(v.m * (1 - wgt) + (g / n) * wgt).toFixed(3); v.n++; v.last = Date.now();
    p.verses[ref] = v;
  }
  // adaptive chunk size
  let note = '';
  if (!settings.adapt || isFull() || cur.mode === 'together') { p.streak = p.fails = 0; }
  else if (acc >= 0.85) {
    p.streak = (p.streak || 0) + 1; p.fails = 0;
    if (p.streak >= 3 && cur.level < AUTO_MAX) { setLevel(cur.level + 1); note = ` הקטעים יהיו עכשיו ארוכים יותר: ${LEVELS[cur.level].name}.`; p.streak = 0; }
  } else if (acc < 0.6) {
    p.fails = (p.fails || 0) + 1; p.streak = 0;
    if (p.fails >= 2 && cur.level > 0) { setLevel(cur.level - 1, true); note = ` נתרגל קטע קצר יותר: ${LEVELS[cur.level].name}.`; p.fails = 0; }
  } else { p.streak = 0; }
  p.updated = Date.now();
  // daily log
  const d = days[today()] ||= { sec: 0, att: 0, ok: 0, all: 0 };
  const dur = cur.me?.duration || 0;
  d.att++; d.ok += ok; d.all += r.words.length; d.sec = Math.round(d.sec + dur * 2 + 4);
  // calibration log (scores only, no audio)
  (calib.log ||= []).push({ ts: Date.now(), s: s.id, a, b, w: r.warp, k: +r.key.toFixed(1), so: r.words.map(x => +x.sound.toFixed(2)), me: r.words.map(x => +x.melody.toFixed(1)), t: cur.pt?.on ? [cur.pt.sT, cur.pt.mT] : null });
  calib.log = calib.log.slice(-60);
  persist('state/progress', progress); persist('state/days', days); persist('state/calib', calib);
  drawText();
  const bad = r.words.filter(w => !w.ok).length;
  const pct = Math.round(acc * 100);
  if (acc >= 0.85) setStatus(`<span class="big">${pct}%</span><span>${bad ? `כמעט מושלם! ${bad === 1 ? 'מילה אחת' : bad + ' מילים'} לתיקון.` : 'מצוין! הכול נכון.'}${note}</span>`, 'good');
  else setStatus(`<span class="big">${pct}%</span><span>${bad} מילים באדום. לחץ על מילה אדומה כדי לשמוע איך המלמד קורא אותה.${note}</span>`, acc < 0.6 ? 'badr' : '');
  $('winfo').textContent = '';
  $('bSend').hidden = !cur.pcm;
}
function setLevel(l, keepPos) {
  const [a] = curChunk();
  cur.level = cur.p.level = l;
  cur.ci = chunkIndexFor(cur.s, l, a);
  cur.p.word = chunks(cur.s, l)[cur.ci][0];
}
function go(delta) {
  stopAll();
  const n = chunks(cur.s, cur.level).length;
  cur.ci = Math.max(0, Math.min(n - 1, cur.ci + delta));
  cur.p.word = curChunk()[0]; cur.result = null; cur.me = null; cur.pcm = null; $('bMe').disabled = true; $('bSend').hidden = true;
  persist('state/progress', progress);
  drawText();
  setStatus('לחץ „שמע” כדי לשמוע את הקטע.');
  $('winfo').textContent = '';
}

// ---------- events ----------
document.addEventListener('click', e => {
  const g = e.target.closest('[data-go]'); if (g) return openSection(g.dataset.go);
  const t = e.target.closest('#tabs button'); if (t) return show(t.dataset.v);
  const w = e.target.closest('.w');
  if (w && cur && !rec && !cur.busy) {
    const i = +w.dataset.i, f = flatWords(cur.s);
    const [a, b] = curChunk();
    if (i < a || i >= b) {   // jump to the chunk with this word
      stopAll(); cur.ci = chunkIndexFor(cur.s, cur.level, i); cur.p.word = curChunk()[0]; cur.result = null; drawText();
      setStatus('לחץ „שמע” כדי לשמוע את הקטע.'); return;
    }
    const r = cur.result?.byWord[i];
    const u = cur.result?.us.find(x => i >= x.a && i < x.b);
    const t0 = u ? u.t0 : f[i].t[0], t1 = u ? u.t1 : f[i].t[1];
    play(Math.max(0, t0 - 0.05), t1 + 0.1, false);
    if (r && !r.ok) $('winfo').textContent = !r.okSound && !r.okMelody ? 'כדאי לתקן גם את המילה וגם את המנגינה.' : !r.okSound ? (r.missing ? 'נראה שהמילה הזו דולגה.' : 'כדאי לתקן את ההגייה של המילה.') : 'המילה נכונה, כדאי לתקן את המנגינה.';
    else $('winfo').textContent = '';
  }
});
$('back').onclick = () => show('home');
$('bListen').onclick = () => cur.mode === 'together' ? (rec ? stopRec() : startRec(true)) : listen();
$('bRec').onclick = () => rec ? stopRec() : startRec(cur.mode === 'together');
$('bPrev').onclick = () => go(-1);
$('bNext').onclick = () => go(1);
$('bMe').onclick = () => {
  if (!cur.me) return; stopPlay();
  const c = ctx(), src = c.createBufferSource(); src.buffer = cur.me; src.connect(c.destination); src.start();
  playing = { src, raf: 0 };
};
const MODE_MSG = {
  listen: 'שומעים וחוזרים: שומעים את המלמד, ואחר כך קוראים אחריו.',
  together: 'קוראים יחד: לחץ „קראו יחד” וקרא יחד עם המלמד, באותו זמן. עדיף עם אוזניות, כדי שהטלפון ישמע רק אותך.',
  test: 'מצב מבחן: קרא בלי לשמוע קודם. אחרי הבדיקה אפשר לשמוע את המלמד.',
};
$('modes').onclick = e => {
  const b = e.target.closest('[data-mode]'); if (!b || cur.busy) return;
  stopAll(); cur.mode = b.dataset.mode; cur.result = null; drawText(); setStatus(MODE_MSG[cur.mode]);
};
function wav16(x) {
  const b = new ArrayBuffer(44 + x.length * 2), v = new DataView(b), s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
  return b;
}
$('bSend').onclick = async () => {
  if (!cur?.pcm || !cur.result) return;
  const [a, b] = curChunk(), stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const base = `vayakhel-${cur.s.id}-${a}-${b}-${stamp}`;
  const info = { s: cur.s.id, a, b, mode: cur.mode, level: cur.level, sens: settings.sens, pt: cur.pt, ua: navigator.userAgent,
    words: cur.result.r.words.map((w, i) => ({ t: cur.result.us[i]?.txt, ok: w.ok, so: +w.sound.toFixed(3), me: +w.melody.toFixed(2), v: +(w.voicedRatio ?? 1).toFixed(2), miss: !!w.missing })),
    log: calib.log };
  const files = [new File([wav16(cur.pcm)], base + '.wav', { type: 'audio/wav' }), new File([JSON.stringify(info)], base + '.json', { type: 'application/json' })];
  try {
    if (navigator.canShare?.({ files })) { await navigator.share({ files, title: 'הקלטה לבדיקה', text: `ויקהל · ${cur.s.title} · ${Math.round(cur.result.acc * 100)}%` }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  for (const f of files) { const u = URL.createObjectURL(f), l = document.createElement('a'); l.href = u; l.download = f.name; l.click(); setTimeout(() => URL.revokeObjectURL(u), 5000); }
};
$('bWeak').onclick = () => {
  const s = cur.s, p = cur.p;
  let best = null;
  s.verses.forEach((v, vi) => { const m = p.verses[v.ref]?.m ?? -1; if (m >= 0 && (best === null || m < best.m)) best = { m, vi }; });
  if (!best) return toast('עוד אין מספיק נתונים. תרגל קצת ונדע איפה כדאי לחזור.');
  const first = s.verses.slice(0, best.vi).reduce((a, v) => a + v.w.length, 0);
  stopAll(); cur.ci = chunkIndexFor(s, cur.level, first); cur.p.word = curChunk()[0]; cur.result = null; drawText();
  setStatus(`עוברים לפסוק ${esc(hebRef(s.verses[best.vi].ref))}, שבו יש הכי הרבה טעויות.`);
};
$('lvls').onclick = e => {
  const b = e.target.closest('[data-lv]'); if (!b || +b.dataset.lv === cur.level) return;
  stopAll(); setLevel(+b.dataset.lv); cur.p.streak = cur.p.fails = 0; cur.result = null; drawText(); persist('state/progress', progress);
};
$('sPersonal').onchange = e => { settings.personal = e.target.checked; renderSettings(); persist('state/settings', settings); };
$('sAdapt').onchange = e => { settings.adapt = e.target.checked; persist('state/settings', settings); };
$('sDate').onchange = e => { settings.date = e.target.value; persist('state/settings', settings); };
$('sFocus').onchange = e => { settings.focus = e.target.value; persist('state/settings', settings); };
$('sSens').oninput = e => { settings.sens = +(+e.target.value).toFixed(2); renderSettings(); persist('state/settings', settings); };
$('sAuto').onchange = e => { settings.auto = e.target.checked; persist('state/settings', settings); };
$('sReset').onclick = e => {
  const b = e.target;
  if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'לחצו שוב לאישור האיפוס'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'איפוס ההתקדמות של העלייה שבמוקד'; }, 4000); return; }
  delete progress[settings.focus]; delete b.dataset.sure; b.textContent = 'איפוס ההתקדמות של העלייה שבמוקד';
  persist('state/progress', progress); toast('ההתקדמות של ' + sec(settings.focus).title + ' אופסה');
};
document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll(); });

// ---------- boot ----------
(async () => {
  const local = loadLocal();
  settings = { date: '2027-03-05', focus: 'revii', sens: 1.0, auto: true, adapt: true, ...(local.settings || {}) };
  progress = local.progress || {};
  // the half-verse level was removed: shift old saved levels down by one
  for (const p of Object.values(progress)) if (!p.v2) { p.level = Math.max(0, Math.min(LEVELS.length - 1, (p.level ?? 1) - 1)); p.v2 = 1; }
  days = local.days || {}; calib = local.calib || {};
  DATA = await (await fetch('data.json')).json();
  render();
  connectDb();
})();
