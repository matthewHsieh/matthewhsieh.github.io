import { isNum, norm, num, state } from './core.js';

import { usExposureUsd, usOptExpCounted, usOptLabel, warExposure, warValue } from './instruments.js';

import { futPx, pxOf } from './live.js';

import { compute } from './portfolio.js';

import { indexSignal, loadSeries } from './risk.js';

import { resolveTwSymbol } from './symbols.js';

export const BETA_WIN = 250;

export const BETA_FALLBACK = 1.5;

export const LEV_BAND = .3;

export const LEV_CAP = 1.3;

const cache = () => state.retSeries ||= new Map;

function heldSymbols() {
  const s = new Set;
  for (const f of state.futures || []) if (f.kind === 'stock' && f.symbol) s.add(resolveTwSymbol(f.symbol));
  for (const x of state.stocks || []) if (x.symbol) s.add(resolveTwSymbol(x.symbol));
  for (const w of state.warrants || []) if (w.underlying) s.add(resolveTwSymbol(w.underlying));
  return [ ...s ];
}

export async function ensureLevSeries(extra = []) {
  try {
    const want = [ ...new Set([ ...heldSymbols(), ...extra.map(resolveTwSymbol), 'TAIEX' ]) ].filter(k => !cache().has(k));
    if (want.length) {
      const got = await loadSeries(want);
      for (const k of want) cache().set(k, got.get(k) || null);
    }
  } catch (e) {
    console.warn('leverage series', e);
  }
}

const betaMemo = new Map;

export function betaOf(sym) {
  const k = resolveTwSymbol(sym);
  const s = cache().get(k), ix = cache().get('TAIEX');
  if (!s?.days?.length || !ix?.days?.length) return null;
  const memoKey = `${k}|${s.days.length}|${ix.days.length}`;
  if (betaMemo.has(memoKey)) return betaMemo.get(memoKey);
  const im = new Map(ix.days.map((d, i) => [ d, ix.rets[i] ]));
  const xs = [], ys = [];
  for (let i = s.days.length - 1; i >= 0 && xs.length < BETA_WIN; i -= 1) {
    const m = im.get(s.days[i]);
    if (m === undefined || m === null) continue;
    xs.push(num(m));
    ys.push(num(s.rets[i]));
  }
  let out = null;
  if (xs.length >= 120) {
    const fit = idx => {
      const mx = idx.reduce((a, i) => a + xs[i], 0) / idx.length, my = idx.reduce((a, i) => a + ys[i], 0) / idx.length;
      let cv = 0, vx = 0;
      for (const i of idx) {
        cv += (xs[i] - mx) * (ys[i] - my);
        vx += (xs[i] - mx) ** 2;
      }
      return vx > 0 ? cv / vx : null;
    };
    const all = xs.map((_, i) => i), dn = all.filter(i => xs[i] < 0);
    const beta = fit(all);
    if (beta !== null) out = {
      beta: beta,
      down: dn.length >= 40 ? fit(dn) ?? beta : beta
    };
  }
  betaMemo.set(memoKey, out);
  return out;
}

function stockBeta(sym) {
  const b = betaOf(sym);
  return b ? {
    ...b,
    est: false
  } : {
    beta: BETA_FALLBACK,
    down: BETA_FALLBACK,
    est: true
  };
}

export function idxLevNow(extra = null) {
  const c = compute();
  const rows = [];
  const add = (label, v, b, kind) => rows.push({
    label: label,
    v: v,
    exp: v * b.beta,
    down: v * b.down,
    est: !!b.est,
    kind: kind
  });
  const one = {
    beta: 1,
    down: 1,
    est: false
  };
  for (const f of state.futures || []) {
    const v = num(f.lots) * futPx(f) * num(f.size) * (f.side === 'short' ? -1 : 1);
    if (!v) continue;
    if (f.kind === 'stock') add(f.contract || f.symbol, v, stockBeta(f.symbol), 'fut'); else add(f.contract || f.symbol, v, one, 'idx');
  }
  let sleeve = 0;
  for (const s of state.stocks || []) {
    const v = num(s.shares) * pxOf(s, s.symbol);
    if (!(v > 0)) continue;
    if (s.sleeve) {
      sleeve += v;
      continue;
    }
    add(`${s.symbol} ${s.name || ''}`.trim(), v, stockBeta(s.symbol), 'tw');
  }
  const rate = num(state.settings?.usd_twd) || 32;
  for (const u of state.us || []) {
    const v = usExposureUsd(u) * rate;
    if (v > 0) add(norm(u.symbol), v, one, 'us');
  }
  for (const o of state.usOpts || []) {
    const v = usOptExpCounted(o) * rate;
    if (v) add(usOptLabel(o), v, one, 'us');
  }
  for (const w of state.warrants || []) {
    const e = warExposure(w);
    const v = e !== null ? Math.abs(e) : warValue(w) * (isNum(w.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1);
    if (!(v > 0)) continue;
    const b = w.underlying ? stockBeta(w.underlying) : {
      beta: BETA_FALLBACK,
      down: BETA_FALLBACK,
      est: true
    };
    add(`${w.code} 權證`, v, {
      ...b,
      est: b.est || e === null
    }, 'war');
  }
  if (num(c.optExposure)) add('選擇權 delta', num(c.optExposure), one, 'opt');
  if (extra && extra.exposure) add('這一筆', extra.exposure, extra.sym ? stockBeta(extra.sym) : one, 'new');
  const equity = num(c.totalAssets) - sleeve;
  const exp = rows.reduce((a, r) => a + r.exp, 0);
  const down = rows.reduce((a, r) => a + r.down, 0);
  const riskRow = (state.riskStats || []).find(x => String(x.symbol) === 'TAIEX');
  const sig = indexSignal(cache(), riskRow);
  const target = sig ? Math.min(LEV_CAP, sig.lev) : null;
  return {
    equity: equity,
    sleeve: sleeve,
    exp: exp,
    down: down,
    rows: rows,
    lev: equity > 0 ? exp / equity : NaN,
    levDown: equity > 0 ? down / equity : NaN,
    est: rows.some(r => r.est),
    sig: sig,
    target: target
  };
}
