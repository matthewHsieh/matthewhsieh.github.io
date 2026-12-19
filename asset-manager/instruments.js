import { esc, fmt, fmtMax, isNum, norm, num, state, todayISO } from './core.js';

import { livePx } from './live.js';

import { TW_STOCKS, indexProduct } from './symbols.js';

export const OPT_SIZE = 50;

export const cpLabel = cp => cp === 'put' ? '賣權' : '買權';

export const strikeText = k => String(num(k));

export const optLabel = o => `TXO ${esc(o.expiry)} ${strikeText(o.strike)} ${cpLabel(o.cp)}`;

export const optValue = o => num(o.lots) * num(o.price) * num(o.size ?? OPT_SIZE) * (o.side === 'short' ? -1 : 1);

export const optDeltaExp = o => isNum(o.delta) && isNum(o.forward) ? num(o.lots) * num(o.delta) * num(o.forward) * num(o.size ?? OPT_SIZE) * (o.side === 'short' ? -1 : 1) : null;

export const optPl = o => isNum(o.cost) ? (num(o.price) - num(o.cost)) * num(o.lots) * num(o.size ?? OPT_SIZE) * (o.side === 'short' ? -1 : 1) : null;

const optSign = o => o.side === 'short' ? -1 : 1;

const optBasis = o => isNum(o.cost) ? num(o.cost) : num(o.price);

const optQty = o => optSign(o) * num(o.lots) * num(o.size ?? OPT_SIZE);

const legValue = (o, s) => Math.max(0, o.cp === 'put' ? num(o.strike) - s : s - num(o.strike));

export const optPnlAt = (legs, s) => legs.reduce((a, o) => a + optQty(o) * (legValue(o, s) - optBasis(o)), 0);

function breakEvens(legs, strikes, slopeUp) {
  const pts = [ 0, ...strikes ];
  if (Math.abs(slopeUp) > 1e-9) pts.push(strikes[strikes.length - 1] + 5e3);
  const out = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i], b = pts[i + 1];
    const fa = optPnlAt(legs, a), fb = optPnlAt(legs, b);
    if (Math.abs(fa) < 1e-6) out.push(a); else if (fa < 0 !== fb < 0) out.push(a + (b - a) * (-fa / (fb - fa)));
  }
  return [ ...new Set(out.map(x => Math.round(x))) ].sort((a, b) => a - b);
}

function strategyName(legs, strikes) {
  if (legs.length === 1) {
    const o = legs[0];
    return `${o.side === 'short' ? '賣出' : '買進'}${cpLabel(o.cp)}`;
  }
  if (legs.length !== 2) return `${legs.length} 腳組合`;
  const [a, b] = legs;
  if (num(a.lots) !== num(b.lots)) return '2 腳組合（口數不同）';
  if (a.side === b.side) {
    if (a.cp === b.cp) return '2 腳組合（同方向同類型）';
    const w = a.side === 'short' ? '賣出' : '買進';
    return strikes.length === 1 ? `${w}跨式` : `${w}勒式`;
  }
  if (a.cp !== b.cp) return '2 腳組合（一買權一賣權）';
  const long = a.side !== 'short' ? a : b;
  const short = a.side !== 'short' ? b : a;
  if (a.cp === 'call') return num(long.strike) < num(short.strike) ? '買權多頭價差' : '買權空頭價差';
  return num(long.strike) > num(short.strike) ? '賣權空頭價差' : '賣權多頭價差';
}

export function optTradingDaysLeft(expiry, onISO) {
  const s = optSettleISO(expiry);
  if (!s) return null;
  const from = new Date((onISO || todayISO()) + 'T00:00:00Z');
  const to = new Date(s + 'T00:00:00Z');
  const gapDays = (from - to) / 864e5;
  if (gapDays > 0 && gapDays <= 5) {
    do {
      to.setUTCDate(to.getUTCDate() + 1);
    } while (to.getUTCDay() === 0 || to.getUTCDay() === 6);
  }
  if (to < from) return 0;
  let n = 0;
  for (const d = new Date(from); d <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  const fw = from.getUTCDay();
  const todayIsTrading = fw !== 0 && fw !== 6;
  return Math.max(n - (todayIsTrading ? 1 : 0), 0);
}

const LIMIT = .1;

export function optLimitBand(legs, onISO) {
  const list = (legs || []).filter(o => num(o.lots) > 0 && num(o.strike) > 0);
  if (!list.length) return null;
  const ref = num(list.map(o => num(o.forward)).find(v => v > 0));
  if (!(ref > 0)) return null;
  const n = optTradingDaysLeft(list[0].expiry, onISO);
  if (n === null) return null;
  return {
    ref: ref,
    days: n,
    floor: ref * (1 - LIMIT) ** n,
    ceiling: ref * (1 + LIMIT) ** n
  };
}

export function optStrategy(legs, onISO) {
  const list = (legs || []).filter(o => num(o.lots) > 0 && num(o.strike) > 0);
  if (!list.length) return null;
  const strikes = [ ...new Set(list.map(o => num(o.strike))) ].sort((a, b) => a - b);
  const slopeUp = list.reduce((a, o) => a + (o.cp === 'put' ? 0 : optQty(o)), 0);
  let best = -Infinity, worst = Infinity, bestAt = null, worstAt = null;
  for (const s of [ 0, ...strikes ]) {
    const v = optPnlAt(list, s);
    if (v > best) {
      best = v;
      bestAt = s;
    }
    if (v < worst) {
      worst = v;
      worstAt = s;
    }
  }
  const upUnlimited = slopeUp > 1e-9;
  const downUnlimited = slopeUp < -1e-9;
  const band = optLimitBand(list, onISO);
  let bandGain = null, bandLoss = null, bandGainAt = null, bandLossAt = null;
  if (band) {
    const pts = [ band.floor, ...strikes.filter(k => k > band.floor && k < band.ceiling), band.ceiling ];
    let bg = -Infinity, bl = Infinity;
    for (const s of pts) {
      const v = optPnlAt(list, s);
      if (v > bg) {
        bg = v;
        bandGainAt = s;
      }
      if (v < bl) {
        bl = v;
        bandLossAt = s;
      }
    }
    bandGain = bg;
    bandLoss = bl;
  }
  return {
    legs: list.length,
    strikes: strikes,
    band: band,
    bandGain: bandGain,
    bandLoss: bandLoss,
    bandGainAt: bandGainAt,
    bandLossAt: bandLossAt,
    maxGain: upUnlimited ? null : best,
    maxLoss: downUnlimited ? null : worst,
    gainAt: upUnlimited ? null : bestAt,
    lossAt: downUnlimited ? null : worstAt,
    debit: list.reduce((a, o) => a + optQty(o) * optBasis(o), 0),
    breakEvens: breakEvens(list, strikes, slopeUp),
    name: strategyName(list, strikes)
  };
}

export function optStrategies(legs, onISO) {
  const by = new Map;
  for (const o of legs || []) {
    const k = String(o.expiry || '');
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(o);
  }
  return [ ...by.entries() ].map(([expiry, list]) => ({
    expiry: expiry,
    ...optStrategy(list, onISO)
  })).filter(x => x.legs).sort((a, b) => a.expiry.localeCompare(b.expiry));
}

export const WAR_UNITS = 1e3;

export const ivSince = () => {
  const d = new Date(Date.now() - 60 * 864e5);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function ivChange(code) {
  const rows = state.ivHistory.filter(r => norm(r.code) === norm(code) && isNum(r.iv));
  if (rows.length < 2) return null;
  const first = num(rows[0].iv), last = num(rows[rows.length - 1].iv);
  return {
    first: first,
    last: last,
    diff: last - first,
    days: rows.length
  };
}

export const warLabel = w => `${esc(w.code)} ${esc(w.name || '')}`.trim();

export const warDelta = w => isNum(w.delta_override) ? num(w.delta_override) : isNum(w.delta) ? num(w.delta) : null;

export const warPx = w => livePx(w.code)?.price ?? num(w.price);

export const warValue = w => num(w.lots) * WAR_UNITS * warPx(w);

export const warExposure = w => {
  const d = warDelta(w);
  const ul = livePx(w.underlying)?.price ?? (isNum(w.underlying_price) ? num(w.underlying_price) : null);
  return d === null || !isNum(w.ratio) || ul === null ? null : num(w.lots) * WAR_UNITS * num(w.ratio) * d * ul;
};

export const warPl = w => isNum(w.cost) ? (warPx(w) - num(w.cost)) * num(w.lots) * WAR_UNITS : null;

export const warMaxRisk = w => {
  const basis = isNum(w.cost) ? num(w.cost) : num(w.price) > 0 ? num(w.price) : null;
  return basis === null ? null : basis * num(w.lots) * WAR_UNITS;
};

export const warDaysLeft = w => {
  if (!w.last_trade_date) return null;
  const d = Math.round((new Date(w.last_trade_date + 'T00:00:00') - new Date(todayISO() + 'T00:00:00')) / 864e5);
  return Number.isFinite(d) ? d : null;
};

export const warModelOk = w => !w.category || w.category.includes('一般型');

export const STOCK_FUT_SIZES = [ {
  size: 2e3,
  label: '大型（2 張 ＝ 2,000 股）'
}, {
  size: 100,
  label: '小型（100 股）'
} ];

export const stockFutLabel = size => num(size) === 100 ? '小' : '大';

export const ymOf = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;

export const ymAdd = (ym, n) => {
  const y = Number(String(ym).slice(0, 4)), m = Number(String(ym).slice(4, 6));
  const d = new Date(y, m - 1 + n, 1);
  return ymOf(d);
};

export function futSettleDate(ym) {
  const y = Number(String(ym).slice(0, 4)), m = Number(String(ym).slice(4, 6));
  if (!y || !m) return null;
  const first = new Date(y, m - 1, 1);
  const firstWed = 1 + (3 - first.getDay() + 7) % 7;
  return new Date(y, m - 1, firstWed + 14);
}

const dateISO = d => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : null;

export const futSettleISO = ym => dateISO(futSettleDate(ym));

export function futDaysLeft(ym) {
  const d = futSettleDate(ym);
  if (!d) return null;
  const t = new Date(todayISO() + 'T00:00:00');
  return Math.round((d - t) / 864e5);
}

export function futMonthLabel(ym) {
  const v = String(ym || '');
  if (!/^\d{6}$/.test(v)) return '';
  const y = Number(v.slice(0, 4)), m = Number(v.slice(4, 6));
  return y === (new Date).getFullYear() ? `${m}月倉` : `${y}/${m}月倉`;
}

export function frontMonth() {
  const now = new Date(todayISO() + 'T00:00:00');
  const cur = ymOf(now);
  const d = futSettleDate(cur);
  return d && now > d ? ymAdd(cur, 1) : cur;
}

export function futMonths() {
  const a = frontMonth();
  const out = [ a, ymAdd(a, 1) ];
  let probe = a;
  while (out.length < 5) {
    probe = ymAdd(probe, 1);
    const m = Number(probe.slice(4, 6));
    if (m % 3 === 0 && !out.includes(probe)) out.push(probe);
  }
  return out;
}

function nthDow(y, m, dow, n) {
  if (!y || !m || !n) return null;
  const first = new Date(y, m - 1, 1);
  const day1 = 1 + (dow - first.getDay() + 7) % 7;
  const d = new Date(y, m - 1, day1 + (n - 1) * 7);
  return d.getMonth() === m - 1 ? d : null;
}

export function optSettleISO(expiry) {
  const key = String(expiry || '').trim().toUpperCase();
  const row = (state.optSettle || []).find(x => String(x.expiry).toUpperCase() === key);
  if (row?.settle_date) return String(row.settle_date).slice(0, 10);
  const m = key.match(/^(\d{4})(\d{2})(?:([WF])(\d))?$/);
  if (!m) return null;
  if (!m[3]) return futSettleISO(m[1] + m[2]);
  return dateISO(nthDow(Number(m[1]), Number(m[2]), m[3] === 'F' ? 5 : 3, Number(m[4])));
}

export function optDaysLeft(expiry, onISO) {
  const s = optSettleISO(expiry);
  if (!s) return null;
  return Math.round((Date.parse(s + 'T00:00:00') - Date.parse((onISO || todayISO()) + 'T00:00:00')) / 864e5);
}

export const optExpired = (expiry, onISO) => {
  const d = optDaysLeft(expiry, onISO);
  return d === null ? false : d < 0;
};

export function optExpiryLabel(expiry, onISO) {
  const s = optSettleISO(expiry);
  if (!s) return '';
  const left = optDaysLeft(expiry, onISO);
  const md = `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}`;
  if (left < 0) return `${md} 已到期`;
  return left === 0 ? `${md} 今天結算` : `${md} 到期`;
}

export function optForwardInfo(expiry) {
  const list = (state.optExpiries || []).filter(e => isNum(e.forward) && num(e.forward) > 0);
  if (!list.length) return null;
  const newest = list.reduce((a, e) => String(e.as_of) > a ? String(e.as_of) : a, '');
  const fresh = list.filter(e => String(e.as_of) === newest);
  const mine = fresh.find(e => String(e.expiry) === String(expiry));
  if (mine) return {
    value: num(mine.forward),
    as_of: newest
  };
  const xs = fresh.map(e => num(e.forward)).sort((a, b) => a - b);
  return xs.length ? {
    value: xs[Math.floor(xs.length / 2)],
    as_of: newest
  } : null;
}

export const optForward = expiry => optForwardInfo(expiry)?.value ?? null;

export function futDisplayName(kind, symbol, size) {
  if (kind === 'stock') {
    const nm = TW_STOCKS[norm(symbol)] || '';
    return `${norm(symbol)}${nm ? ' ' + nm : ''} ${stockFutLabel(size)}型個股期`;
  }
  return indexProduct(symbol)?.name || norm(symbol);
}

export function fmtQty(market, q) {
  q = num(q);
  if (market === 'futures' || market === 'option' || market === 'usopt') return `${fmtMax(q, 2)} 口`;
  if (market === 'warrant') return `${fmtMax(q, 2)} 張`;
  if (market === 'tw') return q !== 0 && q % 1e3 === 0 ? `${fmt(q / 1e3)} 張` : `${fmt(q)} 股`;
  return `${fmtMax(q, 4)} 股`;
}

export const fmtNet = net => net === 0 ? '無部位' : `${net > 0 ? '多' : '空'} ${fmtMax(Math.abs(net), 2)} 口`;

export function usLeverage(u) {
  if (isNum(u?.leverage)) return num(u.leverage);
  const nm = String(u?.name || '');
  if (!nm) return 1;
  if (/ultra\s*pro\s*short/i.test(nm)) return -3;
  if (/ultra\s*short/i.test(nm)) return -2;
  if (/ultra\s*pro/i.test(nm)) return 3;
  const digit = nm.match(/(?:^|[\s(-])(\d(?:\.\d)?)\s*[xX]\b/);
  if (digit) {
    const x = Number(digit[1]);
    if (!Number.isFinite(x) || x <= 0) return 1;
    return /\b(bear|short|inverse)\b/i.test(nm) ? -x : x;
  }
  if (/\bultra\b/i.test(nm)) return 2;
  return 1;
}

export const usExposureUsd = u => num(u.shares) * num(u.price_usd) * Math.abs(usLeverage(u));

export const usLevLabel = u => {
  const x = usLeverage(u);
  return Math.abs(x) === 1 && x > 0 ? '' : `${x < 0 ? '-' : ''}${Math.abs(x)}X`;
};

export const USOPT_SIZE = 100;

const usOptSign = o => o.side === 'short' ? -1 : 1;

export const usOptExpiryText = d => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''));
  if (!m) return String(d || '');
  const thisYear = String(todayISO()).slice(0, 4);
  return `${m[1] !== thisYear ? m[1] + '/' : ''}${Number(m[2])}/${Number(m[3])}`;
};

export const usOptLabel = o => `${esc(norm(o.symbol))} ${esc(usOptExpiryText(o.expiry))} ${strikeText(o.strike)} ${o.cp === 'put' ? 'Put' : 'Call'}`;

export const usOptValueUsd = o => usOptSign(o) * num(o.lots) * num(o.price_usd) * num(o.size ?? USOPT_SIZE);

export const usOptPlUsd = o => isNum(o.cost_usd) ? usOptSign(o) * (num(o.price_usd) - num(o.cost_usd)) * num(o.lots) * num(o.size ?? USOPT_SIZE) : null;

export const usOptExpUsd = o => isNum(o.delta) && isNum(o.underlying_px) && num(o.underlying_px) > 0 ? usOptSign(o) * num(o.lots) * num(o.delta) * num(o.underlying_px) * num(o.size ?? USOPT_SIZE) : null;

export const usOptExpCounted = o => {
  const d = usOptExpUsd(o) ?? 0;
  return o.side === 'short' ? Math.abs(d) : d;
};

export const usOptDaysLeft = o => {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(o.expiry || ''));
  if (!m) return null;
  return Math.round((new Date(m[1] + 'T00:00:00Z') - new Date(todayISO() + 'T00:00:00Z')) / 864e5);
};

export const usOptMaxLossUsd = o => {
  const q = num(o.lots) * num(o.size ?? USOPT_SIZE);
  const basis = isNum(o.cost_usd) ? num(o.cost_usd) : num(o.price_usd);
  if (o.side !== 'short') return q * basis;
  if (o.cp === 'call') return null;
  return q * Math.max(0, num(o.strike) - basis);
};

export const usOptBreakEven = o => {
  const basis = isNum(o.cost_usd) ? num(o.cost_usd) : num(o.price_usd);
  return o.cp === 'put' ? num(o.strike) - basis : num(o.strike) + basis;
};

const ncdf = x => {
  const t = 1 / (1 + .2316419 * Math.abs(x));
  const d = .3989423 * Math.exp(-x * x / 2);
  const p = d * t * (.3193815 + t * (-.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};

const bs76 = (f, k, x, call) => {
  if (!(x > 0)) return Math.max(0, call ? f - k : k - f);
  const d1 = (Math.log(f / k) + x * x / 2) / x, d2 = d1 - x;
  return call ? f * ncdf(d1) - k * ncdf(d2) : k * ncdf(-d2) - f * ncdf(-d1);
};

export function usOptDeltaFrom(s, k, premium, cp) {
  s = num(s);
  k = num(k);
  premium = num(premium);
  if (!(s > 0) || !(k > 0) || !(premium > 0)) return null;
  const call = cp !== 'put';
  const intrinsic = Math.max(0, call ? s - k : k - s);
  let x;
  if (premium <= intrinsic + 1e-9) x = 0; else {
    let lo = 1e-6, hi = 5;
    if (bs76(s, k, hi, call) < premium) x = hi; else {
      for (let i = 0; i < 80; i += 1) {
        const mid = (lo + hi) / 2;
        if (bs76(s, k, mid, call) < premium) lo = mid; else hi = mid;
      }
      x = (lo + hi) / 2;
    }
  }
  if (!(x > 0)) return call ? s > k ? 1 : 0 : s < k ? -1 : 0;
  const d1 = (Math.log(s / k) + x * x / 2) / x;
  return call ? ncdf(d1) : ncdf(d1) - 1;
}
