import { isNum, norm, num, sb, state } from './core.js';

import { usExposureUsd, usLeverage, usOptExpUsd } from './instruments.js';

const ANN = Math.sqrt(252);

export async function loadSeries(symbols) {
  const isTw = s => /^[0-9]/.test(s) || s === 'TAIEX';
  const tw = [ ...new Set(symbols.filter(isTw)) ];
  const us = [ ...new Set(symbols.filter(s => !isTw(s))) ];
  const out = new Map;
  const take = rows => {
    for (const r of rows || []) {
      if (!r.rets || !r.ret_days || !r.rets.length) continue;
      out.set(String(r.symbol), {
        days: r.ret_days,
        rets: r.rets,
        vol: num(r.vol1y ?? r.vol),
        ratio: num(r.ratio),
        cagr: num(r.cagr)
      });
    }
  };
  const jobs = [];
  if (tw.length) {
    jobs.push(sb.from('risk_stats').select('symbol,vol,vol1y,ratio,cagr,ret_days,rets').in('symbol', [ ...new Set([ ...tw, 'TAIEX' ]) ]).then(({data: data}) => take(data)));
  }
  if (us.length) {
    jobs.push(sb.from('us_stats').select('symbol,vol,ratio,cagr,ret_days,rets').in('symbol', us).then(({data: data}) => take(data)));
  }
  await Promise.all(jobs);
  return out;
}

function align(series, keys) {
  if (!keys.length) return {
    days: [],
    cols: []
  };
  let common = null;
  for (const k of keys) {
    const s = series.get(k);
    if (!s) return {
      days: [],
      cols: []
    };
    const set = new Set(s.days);
    common = common === null ? set : new Set([ ...common ].filter(d => set.has(d)));
  }
  const days = [ ...common ].sort((a, b) => a - b);
  const cols = keys.map(k => {
    const s = series.get(k);
    const m = new Map(s.days.map((d, i) => [ d, s.rets[i] ]));
    return days.map(d => num(m.get(d)));
  });
  return {
    days: days,
    cols: cols
  };
}

const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);

function stdev(a) {
  const m = mean(a);
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length || 1));
}

export function usableKeys(series, keys, minDays = 120) {
  const ok = keys.filter(k => series.get(k)?.days?.length);
  ok.sort((a, b) => series.get(b).days.length - series.get(a).days.length);
  const kept = [];
  let common = null;
  const dropped = [];
  for (const k of ok) {
    const set = new Set(series.get(k).days);
    const next = common === null ? set : new Set([ ...common ].filter(d => set.has(d)));
    if (kept.length && next.size < minDays) {
      dropped.push(k);
      continue;
    }
    kept.push(k);
    common = next;
  }
  return {
    kept: kept,
    dropped: dropped,
    days: common ? common.size : 0
  };
}

export function statsOf(series, keys) {
  const {days: days, cols: cols} = align(series, keys);
  if (days.length < 60) return null;
  const vol = cols.map(c => stdev(c) * ANN);
  const corr = keys.map((_, i) => keys.map((__, j) => {
    const a = cols[i], b = cols[j];
    const ma = mean(a), mb = mean(b);
    const sa = stdev(a), sb2 = stdev(b);
    if (!sa || !sb2) return i === j ? 1 : 0;
    let cov = 0;
    for (let k = 0; k < a.length; k += 1) cov += (a[k] - ma) * (b[k] - mb);
    return cov / a.length / (sa * sb2);
  }));
  return {
    keys: keys,
    vol: vol,
    corr: corr,
    days: days.length
  };
}

export function betaVs(series, keys, ref = 'TAIEX') {
  const r = series?.get?.(ref);
  const out = new Map;
  if (!r?.days?.length) return out;
  const rm = new Map(r.days.map((d, i) => [ d, r.rets[i] ]));
  for (const k of keys) {
    if (k === ref) {
      out.set(k, 1);
      continue;
    }
    const s = series.get(k);
    if (!s?.days?.length) continue;
    const xs = [], ys = [];
    for (let i = 0; i < s.days.length; i += 1) {
      const y = rm.get(s.days[i]);
      if (y === undefined) continue;
      xs.push(num(s.rets[i]));
      ys.push(num(y));
    }
    if (xs.length < 60) continue;
    const mx = mean(xs), my = mean(ys);
    let cov = 0, vy = 0;
    for (let i = 0; i < xs.length; i += 1) {
      cov += (xs[i] - mx) * (ys[i] - my);
      vy += (ys[i] - my) ** 2;
    }
    if (!(vy > 0)) continue;
    out.set(k, cov / vy);
  }
  return out;
}

export function indexLeverage(keys, weights, betas) {
  let lev = 0;
  const missing = [];
  keys.forEach((k, i) => {
    const b = betas.get(k);
    if (b === undefined) {
      if (Math.abs(num(weights[i])) > 1e-9) missing.push(k);
      return;
    }
    lev += num(weights[i]) * b;
  });
  return {
    lev: lev,
    missing: missing
  };
}

export function portVol(w, st) {
  let v = 0;
  for (let i = 0; i < w.length; i += 1) {
    for (let j = 0; j < w.length; j += 1) {
      v += w[i] * w[j] * st.vol[i] * st.vol[j] * st.corr[i][j];
    }
  }
  return Math.sqrt(Math.max(0, v));
}

export function riskContrib(w, st) {
  const pv = portVol(w, st);
  if (!pv) return w.map(() => 0);
  return w.map((wi, i) => {
    let m = 0;
    for (let j = 0; j < w.length; j += 1) m += w[j] * st.vol[i] * st.vol[j] * st.corr[i][j];
    return wi * m / pv;
  });
}

export function riskParity(st, iters = 600) {
  const n = st.keys.length;
  if (!n) return [];
  let w = st.vol.map(v => v > 0 ? 1 / v : 0);
  const norm = x => {
    const s = x.reduce((a, b) => a + b, 0) || 1;
    return x.map(v => v / s);
  };
  w = norm(w);
  for (let t = 0; t < iters; t += 1) {
    const rc = riskContrib(w, st);
    const pv = portVol(w, st);
    if (!pv) break;
    const target = pv / n;
    w = norm(w.map((wi, i) => Math.max(1e-9, wi * (1 + .08 * (target / (rc[i] || 1e-9) - 1)))));
  }
  return w;
}

function projSimplex(v) {
  const n = v.length;
  const u = [ ...v ].sort((a, b) => b - a);
  let css = 0, theta = 0;
  for (let i = 0; i < n; i += 1) {
    css += u[i];
    const t = (css - 1) / (i + 1);
    if (u[i] - t > 0) theta = t;
  }
  return v.map(x => Math.max(0, x - theta));
}

function projCapped(v, cap) {
  let w = projSimplex(v);
  const n = w.length;
  if (cap >= 1 || n * cap < 1) return w;
  for (let it = 0; it < 60; it += 1) {
    const over = w.map((x, i) => x > cap + 1e-12 ? i : -1).filter(i => i >= 0);
    if (!over.length) return w;
    const set = new Set(over);
    const rest = w.reduce((a, x, i) => a + (set.has(i) ? 0 : x), 0);
    const room = 1 - over.length * cap;
    const k = rest > 1e-12 ? room / rest : 0;
    w = w.map((x, i) => set.has(i) ? cap : x * k);
  }
  return w;
}

export function assumedMu(st, ratios, shrink = .5) {
  const avg = ratios.reduce((a, b) => a + b, 0) / (ratios.length || 1);
  return ratios.map((r, i) => (shrink * r + (1 - shrink) * avg) * st.vol[i]);
}

export function maxSharpe(st, mu, {cap: cap = .35, iters: iters = 900, step: step = .08} = {}) {
  const n = st.keys.length;
  if (!n) return [];
  if (n === 1) return [ 1 ];
  let w = new Array(n).fill(1 / n);
  for (let t = 0; t < iters; t += 1) {
    const sd = portVol(w, st);
    if (!sd) break;
    const mr = w.reduce((a, x, i) => a + x * mu[i], 0);
    const g = w.map((_, i) => {
      let sw = 0;
      for (let j = 0; j < n; j += 1) sw += w[j] * st.vol[i] * st.vol[j] * st.corr[i][j];
      return mu[i] / sd - mr * sw / sd ** 3;
    });
    const gn = Math.sqrt(g.reduce((a, x) => a + x * x, 0)) || 1;
    w = projCapped(w.map((x, i) => x + step / gn * g[i]), Math.min(1, Math.max(1 / n, cap)));
  }
  return w;
}

export const sharpeOf = (w, st, mu) => {
  const sd = portVol(w, st);
  return sd ? w.reduce((a, x, i) => a + x * mu[i], 0) / sd : 0;
};

export function dropZ(series, key, win = 63) {
  const s = series?.get?.(key);
  if (!s || !s.rets || s.rets.length < win + 5) return null;
  const r = s.rets.slice(-win).map(x => Math.log(1 + num(x)));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length);
  if (!(sd > 0)) return null;
  let cum = 0, worst = 0;
  for (let i = r.length - 1; i >= 0; i -= 1) {
    cum += r[i];
    if (cum < worst) worst = cum;
  }
  const dd = worst;
  return {
    dd: dd,
    sd: sd,
    z: dd / (sd * Math.sqrt(win))
  };
}

export function scaleTo(w, st, targetVol) {
  const pv = portVol(w, st);
  if (!pv) return w.map(() => 0);
  const k = targetVol / pv;
  return w.map(x => x * k);
}

export const sizeByBudget = (assets, budget, vol) => vol > 0 ? num(assets) * num(budget) / vol : 0;

export const futLotValue = (price, size) => num(price) * num(size || 2e3);

export const IM_RATE = .2025;

export const MM_RATE = .1553;

export function mmRateOf(symbol, kind = 'stock') {
  if (kind !== 'stock') return {
    rate: MM_RATE,
    known: false
  };
  const row = (state.futMargin || []).find(m => String(m.symbol) === String(symbol));
  if (row && num(row.mm_rate) > 0) return {
    rate: num(row.mm_rate),
    known: true,
    tier: row.tier
  };
  return {
    rate: MM_RATE,
    known: false
  };
}

export function imRateOf(symbol, kind = 'stock') {
  if (kind !== 'stock') return {
    rate: IM_RATE,
    known: false
  };
  const row = (state.futMargin || []).find(m => String(m.symbol) === String(symbol));
  if (row && num(row.im_rate) > 0) return {
    rate: num(row.im_rate),
    known: true,
    tier: row.tier
  };
  return {
    rate: IM_RATE,
    known: false
  };
}

export const IM_LADDER = [ .135, .162, .2025, .216, .2295, .3038, .459 ];

export const IM_TOP = IM_LADDER[IM_LADDER.length - 1];

export const DISP_MULT = 2;

export const DISP_MULT_MILD = 1.5;

export function imShockRate(rate, mult = DISP_MULT) {
  const r = num(rate);
  if (!(r > 0) || r >= IM_TOP - 1e-9) return null;
  return IM_LADDER.find(x => x >= r * mult - 1e-9) ?? IM_TOP;
}

export function marginState(equity) {
  const eq = isNum(equity) ? num(equity) : (state.balances || []).filter(b => b.kind === 'futures_equity').reduce((a, b) => a + num(b.amount) * (b.currency === 'USD' ? num(state.settings?.usd_twd) || 32 : 1), 0);
  const legs = [];
  let notional = 0, maint = 0, init = 0, unknown = 0;
  for (const f of state.futures || []) {
    const v = Math.abs(num(f.lots) * num(f.price) * num(f.size));
    if (!(v > 0)) continue;
    const {rate: rate, known: known, tier: tier} = mmRateOf(f.symbol, f.kind);
    const im = imRateOf(f.symbol, f.kind);
    if (!known) unknown += v;
    notional += v;
    maint += v * rate;
    init += v * im.rate;
    legs.push({
      symbol: f.symbol,
      label: f.contract || f.symbol,
      side: f.side === 'short' ? -1 : 1,
      notional: v,
      rate: rate,
      known: known,
      tier: tier,
      weight: 0,
      imRate: im.rate,
      imKnown: im.known,
      imAmt: v * im.rate,
      shockRate: imShockRate(im.rate),
      shockRateMild: imShockRate(im.rate, DISP_MULT_MILD)
    });
  }
  for (const l of legs) l.weight = notional > 0 ? l.notional / notional : 0;
  const m = notional > 0 ? maint / notional : 0;
  const pct = notional > 0 && m < 1 ? (eq / notional - m) / (1 - m) : null;
  return {
    equity: eq,
    notional: notional,
    maint: maint,
    mmBlended: m,
    pct: pct,
    amount: pct == null ? null : notional * pct,
    init: init,
    imBlended: notional > 0 ? init / notional : 0,
    riskPct: init > 0 ? eq / init : null,
    unknownShare: notional > 0 ? unknown / notional : 0,
    legs: legs
  };
}

export function marginShocks(st = marginState(), mult = DISP_MULT) {
  const by = new Map;
  for (const l of st.legs) {
    const k = String(l.symbol);
    const p = by.get(k) || {
      symbol: k,
      label: l.label,
      notional: 0,
      imAmt: 0,
      imRate: l.imRate
    };
    p.notional += l.notional;
    p.imAmt += l.imAmt;
    by.set(k, p);
  }
  const out = [];
  for (const p of by.values()) {
    const to = imShockRate(p.imRate, mult);
    const delta = to == null ? 0 : p.notional * (to - p.imRate);
    const toMild = imShockRate(p.imRate, DISP_MULT_MILD);
    const deltaMild = toMild == null ? 0 : p.notional * (toMild - p.imRate);
    const init2 = st.init + delta;
    out.push({
      ...p,
      share: st.init > 0 ? p.imAmt / st.init : 0,
      toRate: to,
      capped: to == null,
      delta: delta,
      toRateMild: toMild,
      riskPctMild: st.init + deltaMild > 0 ? st.equity / (st.init + deltaMild) : null,
      riskPct: init2 > 0 ? st.equity / init2 : null,
      equivDrop: (() => {
        const den = st.notional * (st.init + delta) - st.equity * st.init;
        return delta > 0 && den > 0 ? st.equity * delta / den : null;
      })()
    });
  }
  return out.sort((a, b) => (a.riskPct ?? 9) - (b.riskPct ?? 9));
}

export function requiredRiskPct(st = marginState(), shocks = null) {
  const sh = shocks || marginShocks(st);
  const live = sh.filter(x => !x.capped);
  if (!live.length || !(st.init > 0)) return {
    pct: 1,
    worst: null
  };
  const worst = live.reduce((a, b) => b.delta > a.delta ? b : a);
  return {
    pct: 1 + worst.delta / st.init,
    worst: worst
  };
}

export function marginRoom(notional, equity, mm = MM_RATE) {
  const im = num(notional) * IM_RATE;
  const mmAmt = num(notional) * mm;
  const room = num(equity) - mmAmt;
  return {
    im: im,
    mm: mmAmt,
    room: room,
    pct: num(notional) > 0 && mm < 1 ? (num(equity) / num(notional) - mm) / (1 - mm) : null
  };
}

export async function callOdds({horizons: horizons = [ 3, 20, 60 ], sims: sims = 2e4, drift: drift = 'none', window: window = 250} = {}) {
  const st = marginState();
  if (!(st.notional > 0) || st.pct == null) return null;
  const legs = st.legs;
  const symbols = legs.map(l => String(l.symbol));
  const uniq = [ ...new Set(symbols) ];
  const series = await loadSeries(uniq);
  const missing = uniq.filter(s => !series.has(s));
  if (missing.length) {
    return {
      ...st,
      odds: null,
      missing: legs.filter(l => missing.includes(String(l.symbol))).map(l => l.label)
    };
  }
  const aligned = align(series, uniq);
  if (!aligned || aligned.days.length < 60) return {
    ...st,
    odds: null,
    missing: []
  };
  const colOf = new Map(uniq.map((s, i) => [ s, aligned.cols[i] ]));
  const legCols = legs.map(l => colOf.get(String(l.symbol)));
  const n = aligned.days.length;
  const from = Math.max(0, n - window);
  const w = legs.map(l => l.side * l.weight);
  const port = [];
  for (let t = from; t < n; t++) {
    let r = 0;
    for (let i = 0; i < legs.length; i++) r += w[i] * num(legCols[i][t]);
    port.push(r);
  }
  const mu = port.reduce((a, b) => a + b, 0) / port.length;
  const draw = drift === 'sample' ? port : port.map(v => v - mu);
  const x = st.pct;
  const odds = {};
  for (const T of horizons) {
    let hit = 0;
    for (let s = 0; s < sims; s++) {
      let lvl = 1;
      for (let t = 0; t < T; t++) {
        lvl *= 1 + draw[Math.random() * draw.length | 0];
        if (1 - lvl >= x) {
          hit++;
          break;
        }
      }
    }
    odds[T] = hit / sims;
  }
  return {
    ...st,
    odds: odds,
    sampleMu: mu,
    sampleDays: draw.length,
    drift: drift,
    missing: []
  };
}

export function moveOdds(pct, vol, days = 21) {
  if (!(pct > 0) || !(vol > 0)) return null;
  const sd = vol * Math.sqrt(days / 252);
  const zScore = pct / sd;
  const p = .5 * erfc(zScore / Math.SQRT2);
  return {
    sd: sd,
    z: zScore,
    p: p
  };
}

function erfc(x) {
  const zz = Math.abs(x);
  const t = 1 / (1 + zz / 2);
  const r = t * Math.exp(-zz * zz - 1.26551223 + t * (1.00002368 + t * (.37409196 + t * (.09678418 + t * (-.18628806 + t * (.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-.82215223 + t * .17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

const toPrices = rets => {
  const out = [ 1 ];
  for (const r of rets) out.push(out[out.length - 1] * Math.exp(num(r)));
  return out;
};

export const TREND_ON = 1.3;

export const TREND_OFF = .5;

export function indexSignal(series, riskRow, win = 200) {
  const s = series?.get?.('TAIEX');
  if (!s || !s.rets || s.rets.length < win) return null;
  const p = toPrices(s.rets);
  const last = p[p.length - 1];
  const seg = p.slice(-win);
  const ma = seg.reduce((a, b) => a + b, 0) / seg.length;
  const above = last >= ma;
  const hi = num(riskRow?.hi52);
  const px = num(riskRow?.last);
  const dd = hi > 0 && px > 0 ? Math.max(0, (hi - px) / hi) : 0;
  const seg20 = p.slice(-20);
  const ma20 = seg20.reduce((a, b) => a + b, 0) / seg20.length;
  const base = above ? TREND_ON : TREND_OFF;
  return {
    above: above,
    maRatio: last / ma,
    dd: dd,
    hi: hi,
    px: px,
    above20: last >= ma20,
    ma20Ratio: last / ma20,
    base: base,
    add: 0,
    lev: base,
    levFilter: base
  };
}

export function exposureRows() {
  const rows = [];
  const px = v => num(v);
  for (const f of state.futures || []) {
    const notional = num(f.lots) * px(f.price) * num(f.size);
    if (notional > 0) {
      rows.push({
        key: f.kind === 'stock' ? String(f.symbol) : `IDX:${f.symbol}`,
        label: f.contract || f.symbol,
        exposure: notional,
        kind: 'futures',
        side: f.side === 'short' ? -1 : 1
      });
    }
  }
  for (const s of state.stocks || []) {
    const v = num(s.shares) * px(s.price);
    if (v > 0) rows.push({
      key: String(s.symbol),
      label: `${s.symbol} ${s.name || ''}`.trim(),
      exposure: v,
      kind: 'tw',
      side: 1
    });
  }
  const rate = num(state.settings?.usd_twd) || 32;
  for (const u of state.us || []) {
    const v = usExposureUsd(u) * rate;
    if (v > 0) rows.push({
      key: String(u.symbol),
      label: `${u.symbol}`,
      exposure: v,
      kind: 'us',
      side: usLeverage(u) < 0 ? -1 : 1
    });
  }
  for (const o of state.usOpts || []) {
    const d = usOptExpUsd(o);
    if (d) rows.push({
      key: norm(o.symbol),
      label: `${norm(o.symbol)} 選擇權`,
      exposure: Math.abs(d) * rate,
      kind: 'usopt',
      side: d < 0 ? -1 : 1
    });
  }
  return rows;
}
