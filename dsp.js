// Audio analysis for comparing a student's chanting to the teacher's recording.
// Works in the browser and in Node (pure JS, no dependencies).

export const SR = 16000;
export const HOP = 320;          // 20 ms
const WIN = 400;                 // 25 ms
const NFFT = 512;
const NMEL = 26;
const NCEP = 12;

// ---------- FFT (radix-2, in place) ----------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

const hamming = Float32Array.from({ length: WIN }, (_, i) => 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (WIN - 1)));
const mel = f => 2595 * Math.log10(1 + f / 700);
const imel = m => 700 * (10 ** (m / 2595) - 1);
const banks = new Map();
// warp > 1 stretches the filterbank to higher frequencies (for shorter vocal tracts: children)
const getBank = (warp = 1) => {
  const key = warp.toFixed(3);
  if (!banks.has(key)) banks.set(key, makeBank(warp));
  return banks.get(key);
};
const makeBank = warp => {
  const lo = mel(80), hi = mel(6500), pts = [];
  for (let i = 0; i < NMEL + 2; i++) pts.push(Math.min(NFFT / 2 - 1, Math.floor((NFFT + 1) * warp * imel(lo + (hi - lo) * i / (NMEL + 1)) / SR)));
  const bank = [];
  for (let m = 1; m <= NMEL; m++) {
    const w = new Float32Array(NFFT / 2 + 1);
    for (let k = pts[m - 1]; k < pts[m]; k++) w[k] = (k - pts[m - 1]) / Math.max(1, pts[m] - pts[m - 1]);
    for (let k = pts[m]; k < pts[m + 1]; k++) w[k] = (pts[m + 1] - k) / Math.max(1, pts[m + 1] - pts[m]);
    bank.push(w);
  }
  return bank;
};
const dct = Array.from({ length: NCEP }, (_, c) =>
  Float32Array.from({ length: NMEL }, (_, m) => Math.cos(Math.PI * (c + 1) * (m + 0.5) / NMEL)));

// ---------- pitch (YIN on 8 kHz) ----------
function pitchTrack(x, nFrames) {
  const y = new Float32Array(Math.floor(x.length / 2));
  for (let i = 0; i < y.length; i++) y[i] = 0.5 * (x[2 * i] + x[2 * i + 1]);
  const W = 320, tMin = 12, tMax = 115;      // 8000/600 .. 8000/70
  const f0 = new Float32Array(nFrames), conf = new Float32Array(nFrames);
  const d = new Float32Array(tMax + 1);
  for (let f = 0; f < nFrames; f++) {
    const s = f * (HOP / 2) - W / 2;
    if (s < 0 || s + W + tMax >= y.length) continue;
    d[0] = 0;
    for (let t = 1; t <= tMax; t++) {
      let acc = 0;
      for (let i = 0; i < W; i += 2) { const v = y[s + i] - y[s + i + t]; acc += v * v; }
      d[t] = acc;
    }
    let run = 0, best = -1;
    d[0] = 1;
    for (let t = 1; t <= tMax; t++) {
      run += d[t];
      d[t] = run > 0 ? d[t] * t / run : 1;   // cumulative-mean-normalised difference (raw d[t] no longer needed)
      if (t >= tMin && best < 0 && d[t] < 0.2) best = t;
    }
    if (best < 0) {
      let m = 1e9; for (let t = tMin; t <= tMax; t++) if (d[t] < m) { m = d[t]; best = t; }
    }
    while (best + 1 <= tMax && d[best + 1] < d[best]) best++;
    const c = d[best];
    if (c < 0.35) {
      let tt = best;
      if (best > tMin && best < tMax) {
        const a = d[best - 1], b = d[best], cc = d[best + 1], den = a - 2 * b + cc;
        if (den > 0) tt = best + 0.5 * (a - cc) / den;
      }
      f0[f] = 8000 / tt; conf[f] = 1 - c;
    }
  }
  return { f0, conf };
}

// ---------- main feature extraction ----------
export function features(x, warp = 1, withPitch = true) {
  const melBank = getBank(warp);
  const n = Math.max(0, Math.floor((x.length - WIN) / HOP) + 1);
  const mfcc = new Float32Array(n * NCEP), energy = new Float32Array(n);
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT), lm = new Float32Array(NMEL);
  for (let f = 0; f < n; f++) {
    re.fill(0); im.fill(0);
    let e = 0, prev = f * HOP > 0 ? x[f * HOP - 1] : 0;
    for (let i = 0; i < WIN; i++) {
      const s = x[f * HOP + i]; e += s * s;
      re[i] = (s - 0.97 * prev) * hamming[i]; prev = s;
    }
    energy[f] = 10 * Math.log10(e / WIN + 1e-10);
    fft(re, im);
    for (let m = 0; m < NMEL; m++) {
      const w = melBank[m]; let acc = 0;
      for (let k = 0; k <= NFFT / 2; k++) if (w[k]) acc += w[k] * (re[k] * re[k] + im[k] * im[k]);
      lm[m] = Math.log(acc + 1e-8);
    }
    for (let c = 0; c < NCEP; c++) {
      let acc = 0; const t = dct[c];
      for (let m = 0; m < NMEL; m++) acc += t[m] * lm[m];
      mfcc[f * NCEP + c] = acc;
    }
  }
  const { f0, conf } = withPitch ? pitchTrack(x, n) : { f0: new Float32Array(n), conf: new Float32Array(n) };
  return { n, mfcc, energy, f0, conf, warp };
}

// voice activity: frames above (noise floor + 12 dB)
export function activeRange(feat, padFrames = 5) {
  const e = Array.from(feat.energy).sort((a, b) => a - b);
  if (!e.length) return [0, 0];
  const floor = e[Math.floor(e.length * 0.1)], peak = e[Math.floor(e.length * 0.98)];
  const thr = Math.max(floor + 10, peak - 40);
  let a = 0, b = feat.n - 1;
  while (a < feat.n && feat.energy[a] < thr) a++;
  while (b > a && feat.energy[b] < thr) b--;
  return [Math.max(0, a - padFrames), Math.min(feat.n, b + padFrames + 1)];
}

function slice(feat, a, b) {
  return { n: b - a, mfcc: feat.mfcc.subarray(a * NCEP, b * NCEP), energy: feat.energy.subarray(a, b),
           f0: feat.f0.subarray(a, b), conf: feat.conf.subarray(a, b) };
}

// mean/variance normalisation (per utterance), with delta features appended
function normFeat(feat) {
  const n = feat.n, D = NCEP * 2, out = new Float32Array(n * D);
  const mu = new Float32Array(NCEP), sd = new Float32Array(NCEP);
  for (let f = 0; f < n; f++) for (let c = 0; c < NCEP; c++) mu[c] += feat.mfcc[f * NCEP + c] / n;
  for (let f = 0; f < n; f++) for (let c = 0; c < NCEP; c++) sd[c] += (feat.mfcc[f * NCEP + c] - mu[c]) ** 2 / n;
  for (let c = 0; c < NCEP; c++) sd[c] = Math.sqrt(sd[c]) + 1e-6;
  for (let f = 0; f < n; f++) for (let c = 0; c < NCEP; c++) out[f * D + c] = (feat.mfcc[f * NCEP + c] - mu[c]) / sd[c];
  for (let f = 0; f < n; f++) {
    const a = Math.max(0, f - 2), b = Math.min(n - 1, f + 2);
    for (let c = 0; c < NCEP; c++) out[f * D + NCEP + c] = (out[b * D + c] - out[a * D + c]) * 0.5;
  }
  return { n, D, v: out };
}

// DTW with Sakoe-Chiba band (relative to diagonal); returns path as ref->user frame mapping and local costs
function dtw(A, B) {
  const n = A.n, m = B.n, D = A.D;
  const band = Math.max(60, Math.floor(0.35 * Math.max(n, m)) + Math.abs(n - m));
  const INF = 1e30;
  const W = 2 * band + 1;
  const cost = new Float32Array(n * W).fill(INF);
  const dir = new Uint8Array(n * W);
  const lc = new Float32Array(n * W);
  const center = i => Math.round(i * (m - 1) / Math.max(1, n - 1));
  const idx = (i, j) => { const k = j - center(i) + band; return k >= 0 && k < W ? i * W + k : -1; };
  const local = (i, j) => {
    let s = 0;
    for (let d = 0; d < D; d++) { const t = A.v[i * D + d] - B.v[j * D + d]; s += t * t; }
    return Math.sqrt(s / D);
  };
  for (let i = 0; i < n; i++) {
    const c = center(i);
    for (let j = Math.max(0, c - band); j <= Math.min(m - 1, c + band); j++) {
      const k = i * W + (j - c + band), l = local(i, j);
      lc[k] = l;
      if (i === 0 && j === 0) { cost[k] = l; continue; }
      let best = INF, bd = 0, q;
      if (i > 0 && j > 0 && (q = idx(i - 1, j - 1)) >= 0 && cost[q] < best) { best = cost[q]; bd = 0; }
      if (i > 0 && (q = idx(i - 1, j)) >= 0 && cost[q] + 0.3 * l < best) { best = cost[q] + 0.3 * l; bd = 1; }
      if (j > 0 && (q = idx(i, j - 1)) >= 0 && cost[q] + 0.3 * l < best) { best = cost[q] + 0.3 * l; bd = 2; }
      cost[k] = best + l; dir[k] = bd;
    }
  }
  // backtrack
  let i = n - 1, j = m - 1;
  const path = [];
  if (idx(i, j) < 0) return null;
  while (i >= 0 && j >= 0) {
    const k = idx(i, j);
    path.push([i, j, lc[k]]);
    if (i === 0 && j === 0) break;
    const d = dir[k];
    if (d === 0) { i--; j--; } else if (d === 1) i--; else j--;
  }
  path.reverse();
  return path;
}

const semis = f => 12 * Math.log2(f / 110);

function median(a) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)];
}

// fold a pitch difference into [-6, 6] semitones (octave errors are not melody errors)
const fold = d => { d = ((d % 12) + 12) % 12; return d > 6 ? d - 12 : d; };


function sliceNorm(N, a, b) { return { n: b - a, D: N.D, v: N.v.subarray(a * N.D, b * N.D) }; }
function pathMean(p) { return p ? p.reduce((s, x) => s + x[2], 0) / p.length : 9; }

/**
 * Full analysis of a student recording x (Float32Array @16k) against teacher features.
 * Searches a frequency warp so a child's voice is compared fairly to an adult's.
 */
export function analyze(x, refFeat, words, opts = {}) {
  const base = features(x, 1, true);
  const [ua, ub] = activeRange(base);
  if (ub - ua < 10) return { error: "silence" };
  const ra = Math.max(0, words[0].a - 5), rb = Math.min(refFeat.n, words[words.length - 1].b + 5);
  const A = normFeat(slice(refFeat, ra, rb));
  let best = null;
  for (const w of opts.warps ?? [0.94, 1.0, 1.06, 1.12, 1.18, 1.24, 1.3]) {
    const f = w === 1 ? base : features(x, w, false);
    const B = normFeat(slice(f, ua, ub));
    if (B.n / A.n < 0.3 || B.n / A.n > 3.5) break;
    const c = pathMean(dtw(A, B));
    if (!best || c < best.c) best = { c, w, f };
  }
  if (!best) return compare(refFeat, words, base, opts);
  const feat = { ...best.f, f0: base.f0, conf: base.conf };
  const r = compare(refFeat, words, feat, opts);
  r.warp = best.w;
  return r;
}

/**
 * Compare student features to teacher segment.
 * refFeat: features of teacher audio; words: [{a,b,t}] frame ranges inside refFeat (t = word text).
 * Returns per-word {sound, melody, ok, okSound, okMelody, missing, ua, ub}
 */
export function compare(refFeat, words, userFeat, opts = {}) {
  const sens = opts.sensitivity ?? 1.0;   // >1 stricter
  const [ua, ub] = activeRange(userFeat);
  const ra = Math.max(0, words[0].a - 5), rb = Math.min(refFeat.n, words[words.length - 1].b + 5);
  if (ub - ua < 10) return { error: "silence" };
  const R = slice(refFeat, ra, rb), U = slice(userFeat, ua, ub);
  const lenRatio = U.n / R.n;
  if (lenRatio < 0.3) return { error: "short", lenRatio };
  if (lenRatio > 3.5) return { error: "long", lenRatio };
  const A = normFeat(R), B = normFeat(U);
  const path = dtw(A, B);
  if (!path) return { error: "align" };
  const map = Array.from({ length: R.n }, () => []);
  for (const [i, j, c] of path) map[i].push([j, c]);
  const diffs = [];
  for (const [i, j] of path) if (R.f0[i] > 0 && U.f0[j] > 0) diffs.push(fold(semis(U.f0[j]) - semis(R.f0[i])));
  // key offset: circular median of folded differences
  let key = median(diffs);
  if (isNaN(key)) key = 0;
  const tempo = U.n / R.n;
  const local = words.map(w => ({ a: Math.max(0, w.a - ra), b: Math.min(R.n, w.b - ra), t: w.t }));
  // per-word pitch offsets relative to the global key, then a rolling median over +-2 words (capped)
  const wdev = local.map(({ a, b }) => {
    const d = [];
    for (let i = a; i < b; i++) if (R.f0[i] > 0) for (const [j] of map[i]) if (U.f0[j] > 0) d.push(fold(semis(U.f0[j]) - semis(R.f0[i]) - key));
    return d;
  });
  const KW = opts.keyWin ?? 2, KCAP = opts.keyCap ?? 2.5;
  const localKey = local.map((_, wi) => {
    const d = [];
    for (let k = Math.max(0, wi - KW); k <= Math.min(local.length - 1, wi + KW); k++) d.push(...wdev[k]);
    const m = d.length >= 10 ? median(d) : 0;
    return Math.max(-KCAP, Math.min(KCAP, m));
  });
  const res = local.map((w, wi) => {
    const { a, b } = w;
    const us = [], md = []; let nv = 0, nvU = 0;
    // local key: a child's pitch drifts over a passage; follow it using the neighbouring words
    const loc = localKey[wi];
    for (let i = a; i < b; i++) for (const [j] of map[i]) {
      us.push(j);
      if (R.f0[i] > 0) { nv++; if (U.f0[j] > 0) { nvU++; md.push(Math.abs(fold(semis(U.f0[j]) - semis(R.f0[i]) - key - loc))); } }
    }
    if (!us.length || b - a < 2) return { sound: 9, melody: 9, ok: false, missing: true };
    const ja = Math.min(...us), jb = Math.max(...us) + 1;
    const durRatio = (jb - ja) / Math.max(1, (b - a) * tempo);
    // pronunciation: aligned cost vs cost against other words of this passage (contrast)
    const Uw = sliceNorm(B, Math.max(0, ja - 2), Math.min(B.n, jb + 2));
    const dTrue = pathMean(dtw(sliceNorm(A, a, b), Uw));
    const others = [];
    for (let k = 0; k < local.length && others.length < 10; k++) {
      const o = local[(wi + 1 + k * 3) % local.length];
      if (o === w || o.t === w.t || o.b - o.a < 3) continue;
      others.push(pathMean(dtw(sliceNorm(A, o.a, o.b), Uw)));
    }
    const dOther = others.length ? median(others) : dTrue * 1.5;
    const sound = dTrue / dOther;
    const melody = md.length ? median(md) : (nv > 5 ? 6 : 0);
    const voicedRatio = nv ? nvU / nv : 1;
    return { sound, dTrue, melody, durRatio, voicedRatio, ua: ja + ua, ub: jb + ua };
  });
  const sT = (opts.soundThr ?? 0.88) / sens, mT = (opts.melThr ?? 2.2) / sens;
  for (const r of res) {
    if (r.missing) continue;
    r.missing = r.durRatio <= 0.25;
    r.okSound = r.sound <= sT && !r.missing;
    r.okMelody = r.melody <= mT && r.voicedRatio > 0.25;
    r.ok = r.okSound && r.okMelody;
  }
  return { words: res, key, tempo, userRange: [ua, ub] };
}

// average k consecutive frames (coarse view for aligning long recordings)
function pool(N, k) {
  const n = Math.floor(N.n / k), D = N.D, v = new Float32Array(n * D);
  for (let i = 0; i < n; i++) for (let q = 0; q < k; q++) {
    const o = (i * k + q) * D;
    for (let d = 0; d < D; d++) v[i * D + d] += N.v[o + d] / k;
  }
  return { n, D, v };
}

/**
 * A whole aliya in one recording. groups: arrays of words [{a,b,t}] (consecutive verse groups).
 * 1) coarse alignment of the whole recording (80 ms frames) also picks the voice warp;
 * 2) each group is cut out of the recording by that alignment and scored with compare().
 */
export function analyzeLong(x, refFeat, groups, opts = {}) {
  const base = features(x, 1, true);
  const [ua, ub] = activeRange(base);
  if (ub - ua < 10) return { error: "silence" };
  const first = groups[0][0], lastG = groups[groups.length - 1], last = lastG[lastG.length - 1];
  const ra = Math.max(0, first.a - 5), rb = Math.min(refFeat.n, last.b + 5);
  const ratio = (ub - ua) / (rb - ra);
  if (ratio < 0.3) return { error: "short", lenRatio: ratio };
  if (ratio > 3.5) return { error: "long", lenRatio: ratio };
  const K = 4;
  const A = pool(normFeat(slice(refFeat, ra, rb)), K);
  let best = null;
  for (const w of opts.warps ?? [1.0, 1.12, 1.24, 1.3]) {
    const f = w === 1 ? base : features(x, w, false);
    const p = dtw(A, pool(normFeat(slice(f, ua, ub)), K));
    if (!p) continue;
    const c = pathMean(p);
    if (!best || c < best.c) best = { c, w, f, p };
  }
  if (!best) return { error: "align" };
  const feat = { ...best.f, f0: base.f0, conf: base.conf };
  const lo = new Int32Array(A.n).fill(1 << 30), hi = new Int32Array(A.n).fill(-1);
  for (const [i, j] of best.p) { if (j < lo[i]) lo[i] = j; if (j > hi[i]) hi[i] = j; }
  const PAD = 10, words = [];
  let key = null;
  for (const g of groups) {
    const ga = Math.max(0, Math.floor((g[0].a - ra) / K)), gb = Math.min(A.n, Math.ceil((g[g.length - 1].b - ra) / K));
    let jl = 1 << 30, jh = -1;
    for (let i = ga; i < gb; i++) if (hi[i] >= 0) { jl = Math.min(jl, lo[i]); jh = Math.max(jh, hi[i]); }
    const miss = () => g.map(() => ({ sound: 9, melody: 9, ok: false, missing: true }));
    if (jh < 0) { words.push(...miss()); continue; }
    const s = Math.max(ua, ua + jl * K - PAD), e = Math.min(ub, ua + (jh + 1) * K + PAD);
    const r = e - s >= 10 ? compare(refFeat, g, slice(feat, s, e), opts) : { error: "short" };
    if (r.error) { words.push(...miss()); continue; }
    if (key === null) key = r.key;
    for (const w of r.words) { if (w.ua != null) { w.ua += s; w.ub += s; } words.push(w); }
  }
  return { words, key: key ?? 0, tempo: ratio, warp: best.w, userRange: [ua, ub] };
}
