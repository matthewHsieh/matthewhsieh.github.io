import { btrimEq, fmt, fmtMax, isNum, norm, num, state, todayISO } from './core.js';

import { OPT_SIZE, USOPT_SIZE, cpLabel, optForwardInfo, optSettleISO, usExposureUsd, usLeverage, usOptDeltaFrom, warExposure, warValue } from './instruments.js';

import { LEV_CAP, idxLevNow } from './leverage.js';

import { futPx, pxOf } from './live.js';

import { compute } from './portfolio.js';

import { exposureRows, marginState } from './risk.js';

import { TW_STOCKS, indexProduct, resolveTwSymbol, tradeKey } from './symbols.js';

export const activeRule = kind => state.rules.find(r => r.kind === kind && r.active) || null;

export function dayNet(dateISO, market, extra) {
  const net = new Map;
  const feed = extra ? [ ...state.trades, extra ] : state.trades;
  for (const t of feed) {
    if (!t.is_day_trade || t.trade_date !== dateISO || t.market !== market) continue;
    const k = market === 'tw' ? resolveTwSymbol(t.symbol) : tradeKey(t);
    net.set(k, num(net.get(k)) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
  }
  for (const [k, v] of [ ...net ]) if (Math.abs(v) < 1e-9) net.delete(k);
  return net;
}

export const OPT_ITM_DEEP = .01;

export const OPT_CALL_BUDGET = 4e4;

const optPremium = (t, q) => num(q === undefined ? t.quantity : q) * num(t.price) * OPT_SIZE;

function closingLots(t) {
  const dir = t.side === 'buy' ? 1 : -1;
  let prev = null;
  if (isNum(t.prev_shares)) prev = num(t.prev_shares); else {
    const pos = (state.options || []).find(o => String(o.expiry) === String(t.opt_expiry) && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp);
    if (pos) prev = pos.side === 'short' ? -num(pos.lots) : num(pos.lots);
  }
  if (prev === null || Math.sign(prev) !== -dir) return 0;
  return Math.min(num(t.quantity), Math.abs(prev));
}

const openingLots = t => Math.max(0, num(t.quantity) - closingLots(t));

const isBuyCall = t => t.market === 'option' && t.side === 'buy' && t.opt_cp === 'call';

const isSellPut = t => t.market === 'option' && t.side === 'sell' && t.opt_cp === 'put';

const earlier = (t, before) => !before || String(t.created_at) < String(before);

const isRoll = t => String(t.note || '').startsWith('轉倉');

function tradeLabel(t) {
  if (t.market === 'option') return `${t.opt_expiry ?? ''} ${fmt(t.opt_strike)} ${cpLabel(t.opt_cp)}`.trim();
  if (t.market === 'usopt') return `${norm(t.symbol)} ${t.opt_expiry ?? ''} ${fmt(t.opt_strike)} ${t.opt_cp === 'put' ? 'Put' : 'Call'}`;
  if (t.market === 'tw' || t.fut_kind === 'stock') {
    const k = resolveTwSymbol(t.symbol);
    return `${k} ${TW_STOCKS[k] || ''}${t.market === 'futures' ? ' 個股期' : ''}`.trim();
  }
  return String(t.symbol || '').trim();
}

function sameDayReverse(t, before) {
  if (isRoll(t)) return [];
  const key = tradeKey(t);
  return state.trades.filter(x => x !== t && x.trade_date === t.trade_date && x.side !== t.side && !isRoll(x) && earlier(x, before) && tradeKey(x) === key);
}

const optOwnRule = t => t.market === 'option' && !!(activeRule('opt_crash_call') || activeRule('opt_budget') || activeRule('opt_reversal'));

const dayExempt = t => optOwnRule(t) || t.market === 'futures' && t.fut_kind !== 'stock';

function dayTradeBreak(t, before) {
  if (dayExempt(t)) return null;
  if (t.is_day_trade) {
    return {
      kind: 'no_day_trade',
      text: `${tradeLabel(t)} 勾了當沖`,
      why: '2026-09-23 發過誓：再也不當沖。短線能力在心態恢復之前沒有資格用，會死，有多少錢都沒用。'
    };
  }
  const rev = sameDayReverse(t, before);
  if (!rev.length) return null;
  const qty = rev.reduce((a, x) => a + num(x.quantity), 0);
  const first = t.side === 'sell' ? '買進' : '賣出';
  const now = t.side === 'sell' ? '賣出' : '回補';
  return {
    kind: 'no_day_trade',
    text: `${tradeLabel(t)} 今天才${first} ${fmtMax(qty, 2)}，當天就${now}`,
    why: '買進的至少要隔天才能賣。沒勾當沖也一樣：同一天同一檔一買一賣就是當沖，只是記成兩筆波段。'
  };
}

function realizedBefore(dateISO, before) {
  let s = 0;
  for (const t of state.trades) {
    if (t.trade_date !== dateISO || !isNum(t.realized_pl) || !earlier(t, before)) continue;
    s += num(t.realized_pl) * (t.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1);
  }
  return s;
}

function callSpentBefore(dateISO, before) {
  let s = 0;
  for (const t of state.trades) {
    if (t.trade_date !== dateISO || !isBuyCall(t) || !earlier(t, before)) continue;
    s += optPremium(t, openingLots(t));
  }
  return s;
}

function fwdFor(t) {
  if (isNum(t.opt_fwd) && num(t.opt_fwd) > 0) return {
    value: num(t.opt_fwd),
    as_of: null
  };
  return optForwardInfo(t.opt_expiry);
}

const autoNote = f => f && f.as_of ? `${f.as_of} 日盤結算的` : '';

function callExempt(t) {
  const f = fwdFor(t);
  const fwd = f ? f.value : null;
  const k = num(t.opt_strike);
  const settle = optSettleISO(t.opt_expiry);
  if (isNum(fwd) && k > 0 && k <= num(fwd) * (1 - OPT_ITM_DEEP)) {
    return {
      how: 'deep',
      note: `深度價內（履約 ${fmt(k)}、指數 ${fmt(fwd)}，價內 ${fmt(num(fwd) - k)} 點）`
    };
  }
  if (settle && settle === t.trade_date) return {
    how: 'settle',
    note: `${settle} 今天結算`
  };
  return {
    how: null,
    fwd: fwd,
    auto: autoNote(f),
    strike: k,
    settle: settle
  };
}

function buyCallBreak(t, rule, before, open) {
  const ex = callExempt(t);
  if (!ex.how) {
    const into = num(ex.fwd) - ex.strike;
    const gap = isNum(ex.fwd) && ex.strike > 0 ? `履約 ${fmt(ex.strike)}、${ex.auto}指數 ${fmt(ex.fwd)}，${into >= 0 ? `只價內 ${fmt(into)} 點` : `還價外 ${fmt(-into)} 點`}` : '抓不到指數，一律當成不符合';
    return {
      kind: 'opt_only_hedge',
      text: '買進買權違反「只做 buy put 與 sell call」',
      reason: '既不是深度價內，也不是今天結算',
      why: `只有兩種買 call 解 ban：深度價內（比指數低 ${fmt(OPT_ITM_DEEP * 100)}% 以上）` + `，或今天就結算的合約。這口 ${gap}${ex.settle ? `、最後交易日 ${ex.settle}` : ''}。` + `${ex.auto ? '　期交所的結算價只有日盤，夜盤的行情它看不到；夜盤下的單請在表單上把「當時的指數」填進去。' : ''}`
    };
  }
  const base = isNum(rule?.amount) ? num(rule.amount) : OPT_CALL_BUDGET;
  const earned = Math.max(0, realizedBefore(t.trade_date, before));
  const budget = base + earned;
  const spent = callSpentBefore(t.trade_date, before) + optPremium(t, open);
  if (spent > budget + 1e-6) {
    return {
      kind: 'opt_only_hedge',
      text: `今天買 call 的權利金 ${fmt(spent)} 元，超過額度 ${fmt(budget)} 元`,
      reason: `${ex.note}，但超出額度 ${fmt(spent - budget)} 元`,
      why: `額度是 ${fmt(base)} 元${earned > 0 ? `，加上今天已經實現的 ${fmt(earned)} 元` : '；今天還沒有已實現獲利，額度就不會變大'}。賺到的才能打進去，賠錢的日子不行。`
    };
  }
  return null;
}

export function optCallNote(t) {
  const rule = activeRule('opt_only_hedge');
  if (!rule || !isBuyCall(t) || !(num(t.quantity) > 0) || !(num(t.price) > 0)) return null;
  const open = openingLots(t);
  if (open <= 1e-9) return `買回自己賣出的買權＝平倉，不算新的買 call，也不吃額度`;
  const ex = callExempt(t);
  if (!ex.how) return null;
  const base = isNum(rule.amount) ? num(rule.amount) : OPT_CALL_BUDGET;
  const earned = Math.max(0, realizedBefore(t.trade_date, null));
  const budget = base + earned;
  const spent = callSpentBefore(t.trade_date, null) + optPremium(t, open);
  if (spent > budget + 1e-6) return null;
  return `${ex.note}　權利金 ${fmt(spent)} ／ 額度 ${fmt(budget)} 元` + `${earned > 0 ? `（含今天已實現的 ${fmt(earned)}）` : ''}`;
}

const INDEX_ETFS = new Set([ '0050', '006208', '00631L', '00675L' ]);

const isIndexTrade = t => t.market === 'futures' && t.fut_kind !== 'stock' || t.market === 'tw' && INDEX_ETFS.has(norm(t.symbol));

function tradeNotional(t) {
  const q = num(t.quantity), p = num(t.price);
  if (t.market === 'futures') return q * p * num(t.fut_size || (t.fut_kind === 'stock' ? 2e3 : indexProduct(t.symbol)?.size || 0));
  if (t.market === 'us') {
    const held = (state.us || []).find(u => norm(u.symbol) === norm(t.symbol));
    const lev = Math.abs(usLeverage({
      leverage: isNum(t.leverage) ? t.leverage : held?.leverage,
      name: t.name || held?.name
    }));
    return q * p * (num(state.settings?.usd_twd) || 32) * (lev || 1);
  }
  if (t.market === 'option') return 0;
  if (t.market === 'usopt') return usOptTradeExposure(t);
  return q * p;
}

function usOptTradeExposure(t) {
  const rate = num(state.settings?.usd_twd) || 32;
  const q = num(t.quantity) * USOPT_SIZE;
  const pos = (state.usOpts || []).find(o => norm(o.symbol) === norm(t.symbol) && btrimEq(o.expiry, t.opt_expiry) && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp);
  const held = (state.us || []).find(u => norm(u.symbol) === norm(t.symbol));
  const s = isNum(t.opt_fwd) && num(t.opt_fwd) > 0 ? num(t.opt_fwd) : num(pos?.underlying_px) > 0 ? num(pos.underlying_px) : num(held?.price_usd) > 0 ? num(held.price_usd) : null;
  const d = s ? usOptDeltaFrom(s, t.opt_strike, t.price, t.opt_cp) : null;
  if (s && isNum(d)) return Math.abs(d) * s * q * rate;
  return num(t.price) * q * rate;
}

function symbolExposure(t) {
  const key = t.market === 'us' || t.market === 'usopt' ? norm(t.symbol) : resolveTwSymbol(t.symbol);
  return exposureRows().filter(r => r.key === key).reduce((a, r) => a + r.exposure, 0);
}

function heldDirection(t) {
  if (t.market === 'futures') {
    const key = t.fut_kind === 'stock' ? resolveTwSymbol(t.symbol) : norm(t.symbol);
    const f = (state.futures || []).find(x => (x.kind === 'stock' ? resolveTwSymbol(x.symbol) : norm(x.symbol)) === key);
    if (!f) return 0;
    return f.side === 'short' ? -1 : 1;
  }
  if (t.market === 'us') return (state.us || []).some(u => norm(u.symbol) === norm(t.symbol)) ? 1 : 0;
  if (t.market === 'warrant') return (state.warrants || []).some(w => norm(w.code) === norm(t.symbol)) ? 1 : 0;
  if (t.market === 'usopt') {
    const o = (state.usOpts || []).find(x => norm(x.symbol) === norm(t.symbol) && btrimEq(x.expiry, t.opt_expiry) && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return !o ? 0 : o.side === 'short' ? -1 : 1;
  }
  return (state.stocks || []).some(s => resolveTwSymbol(s.symbol) === resolveTwSymbol(t.symbol)) ? 1 : 0;
}

function isOpening(t) {
  if (t.market === 'option') return openingLots(t) > 1e-9;
  if (isRoll(t)) return false;
  const held = heldDirection(t);
  if (held > 0) return t.side === 'buy';
  if (held < 0) return t.side === 'sell';
  return true;
}

function lastRealizedAt(dateISO) {
  let at = null;
  for (const x of state.trades) {
    if (x.trade_date !== dateISO || !isNum(x.realized_pl) || !x.created_at) continue;
    if (!at || String(x.created_at) > String(at)) at = x.created_at;
  }
  return at;
}

function dayPain(dateISO) {
  const realized = realizedBefore(dateISO, null);
  let drop = null;
  const snap = (state.snapshots || [])[0];
  if (snap && isNum(snap.net_assets)) {
    const now = num(compute().netAssets);
    if (Number.isFinite(now)) drop = now - num(snap.net_assets);
  }
  return {
    realized: realized,
    drop: drop
  };
}

const TPE = 8 * 36e5;

function weekStartISO(dateISO) {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - dow * 864e5).toISOString().slice(0, 10);
}

function addWeekdayHours(ms, h) {
  let t = ms, left = h * 36e5;
  while (left > 0) {
    const local = new Date(t + TPE);
    const nextDay = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - TPE;
    const dow = local.getUTCDay();
    if (dow === 0 || dow === 6) {
      t = nextDay;
      continue;
    }
    const step = Math.min(left, nextDay - t);
    t += step;
    left -= step;
  }
  return t;
}

const fmtTpe = ms => {
  const d = new Date(ms + TPE);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

function weekPause(atMs) {
  const rule = activeRule('week_loss_pause');
  if (!rule || !(num(rule.amount) > 0)) return null;
  const floor = -Math.abs(num(rule.amount));
  const rate = num(state.settings.usd_twd);
  const byWeek = new Map;
  for (const x of state.trades) {
    if (!isNum(x.realized_pl) || !x.created_at) continue;
    if (rule.started_on && x.trade_date < rule.started_on) continue;
    const w = weekStartISO(x.trade_date);
    if (!byWeek.has(w)) byWeek.set(w, []);
    byWeek.get(w).push(x);
  }
  let hit = null;
  for (const [week, list] of byWeek) {
    list.sort((a, b) => String(a.created_at) < String(b.created_at) ? -1 : 1);
    let acc = 0;
    for (const x of list) {
      acc += num(x.realized_pl) * (x.realized_ccy === 'USD' ? rate : 1);
      if (acc > floor + 1e-6) continue;
      const from = Date.parse(x.created_at);
      const until = addWeekdayHours(from, 48);
      if (atMs >= from && atMs < until && (!hit || from > hit.from)) hit = {
        from: from,
        until: until,
        week: week,
        acc: acc
      };
      break;
    }
  }
  return hit;
}

function weekPauseBreak(t, atMs) {
  if (!isOpening(t)) return null;
  const p = weekPause(atMs);
  if (!p) return null;
  return {
    kind: 'week_loss_pause',
    text: `這週（${p.week} 起）已實現 ${fmt(p.acc)}，停止期到 ${fmtTpe(p.until)}，這筆是開新倉或加碼`,
    why: '一天的停損擋得住一天，擋不住隔天想贏回來。停止期只能減碼、平倉，週末不算進 48 小時。'
  };
}

const isBuyPut = t => t.market === 'option' && t.side === 'buy' && t.opt_cp === 'put';

const optAction = t => `${t.side === 'buy' ? '買進' : '賣出'}${cpLabel(t.opt_cp)}`;

function putOnlyBreak(t) {
  if (!activeRule('opt_put_only') || t.market !== 'option') return null;
  const opening = openingLots(t);
  if (opening <= 1e-9 || isBuyPut(t)) return null;
  const part = opening < num(t.quantity) ? `（${fmtMax(num(t.quantity) - opening, 2)} 口是平倉，不算）` : '';
  return {
    kind: 'opt_put_only',
    text: `${optAction(t)}違反「選擇權只能買 put 當保險」${part}`,
    reason: `${optAction(t)}沒有例外`,
    why: '買 put 是保險：保護手上的部位，最多就賠權利金。其他的選擇權都是賭注，一天的結算就能抵掉其他所有交易的獲利。'
  };
}

export const OPT_CRASH_PCT = .02;

export const OPT_CRASH_BUDGET = 2e4;

export const OPT_CRASH_MAX = 2;

const OPT_CRASH_EXIT_MIN = 13 * 60;

const OPT_CLUSTER_MS = 5 * 6e4;

const pct1 = x => `${(x * 100).toFixed(1)}%`;

const byCreated = (a, b) => String(a.created_at) < String(b.created_at) ? -1 : 1;

const tpeMinutes = iso => {
  const d = new Date(Date.parse(iso) + TPE);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

export function idxDay(dateISO) {
  const r = (state.marketLive || []).find(x => x.market === 'idx' && norm(x.symbol) === 'TAIEX');
  if (!r || !isNum(r.price) || !isNum(r.chg)) return null;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || new Date(at + TPE).toISOString().slice(0, 10) !== dateISO) return null;
  const prev = num(r.price) - num(r.chg);
  if (!(prev > 0)) return null;
  const low = isNum(r.low) && num(r.low) > 0 ? Math.min(num(r.low), num(r.price)) : num(r.price);
  return {
    low: low / prev - 1,
    now: num(r.price) / prev - 1
  };
}

function optReplay(list) {
  const net = new Map;
  return list.map(t => {
    const k = tradeKey(t);
    if (!net.has(k)) net.set(k, isNum(t.prev_shares) ? num(t.prev_shares) : 0);
    const before = net.get(k), q = num(t.quantity), dir = t.side === 'buy' ? 1 : -1;
    const close = Math.sign(before) === -dir ? Math.min(q, Math.abs(before)) : 0;
    net.set(k, before + dir * q);
    return {
      t: t,
      open: q - close,
      close: close
    };
  });
}

function callClusters(replayed, anyBuy = false) {
  const out = [];
  for (const r of replayed) {
    const ok = anyBuy ? r.t.market === 'option' && r.t.side === 'buy' : isBuyCall(r.t);
    if (!ok || r.open <= 1e-9 || !r.t.created_at) continue;
    const at = Date.parse(r.t.created_at);
    const last = out[out.length - 1];
    const prem = optPremium(r.t, r.open);
    if (last && at - last.end <= OPT_CLUSTER_MS) {
      last.rows.push(r.t);
      last.end = at;
      last.prem += prem;
    } else out.push({
      start: at,
      end: at,
      rows: [ r.t ],
      prem: prem
    });
  }
  return out;
}

function optRealizedBefore(dateISO, before) {
  return state.trades.filter(x => x.trade_date === dateISO && x.market === 'option' && isNum(x.realized_pl) && earlier(x, before)).reduce((a, x) => a + num(x.realized_pl), 0);
}

const crashCap = rule => isNum(rule?.amount) && num(rule.amount) > 0 ? num(rule.amount) : OPT_CRASH_BUDGET;

export const OPT_BUDGET_LOTS = 5;

const realizedUntil = (dateISO, ms) => state.trades.filter(x => x.trade_date === dateISO && isNum(x.realized_pl) && (ms == null || x.created_at && Date.parse(x.created_at) < ms)).reduce((a, x) => a + num(x.realized_pl) * (x.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1), 0);

const budgetCap = (rule, dateISO, ms) => Math.max(crashCap(rule), realizedUntil(dateISO, ms));

const buyLots = legs => legs.reduce((a, l) => a + (l.t.side === 'buy' ? l.open : 0), 0);

const legGroup = t => `${norm(t.symbol)}|${String(t.opt_expiry)}|${t.opt_cp}`;

const posGroup = o => `${norm(o.contract || 'TXO')}|${String(o.expiry)}|${o.cp}`;

function spreadLoss(legs) {
  const g = new Map;
  for (const {t: t, open: open} of legs) {
    if (!(open > 1e-9)) continue;
    const k = legGroup(t);
    if (!g.has(k)) g.set(k, {
      L: [],
      S: []
    });
    g.get(k)[t.side === 'buy' ? 'L' : 'S'].push({
      k: num(t.opt_strike),
      p: num(t.price),
      q: open,
      cp: t.opt_cp
    });
  }
  let loss = 0, pairs = 0;
  const naked = new Map;
  for (const [key, {L: L, S: S}] of g) {
    for (const s of S) {
      while (s.q > 1e-9) {
        const l = L.filter(x => x.q > 1e-9).sort((a, b) => Math.abs(a.k - s.k) - Math.abs(b.k - s.k))[0];
        if (!l) {
          naked.set(key, num(naked.get(key)) + s.q);
          s.q = 0;
          break;
        }
        const q = Math.min(s.q, l.q);
        const width = s.cp === 'call' ? l.k - s.k : s.k - l.k;
        loss += q * OPT_SIZE * Math.max(0, l.p - s.p + Math.max(0, width));
        s.q -= q;
        l.q -= q;
        pairs += q;
      }
    }
    for (const l of L) loss += l.q * l.p * OPT_SIZE;
  }
  return {
    loss: loss,
    naked: naked,
    pairs: pairs
  };
}

function posNetLong(key, exclude = []) {
  let n = 0;
  for (const o of state.options || []) if (posGroup(o) === key) n += (o.side === 'short' ? -1 : 1) * num(o.lots);
  for (const {t: t, open: open} of exclude) if (legGroup(t) === key) n -= (t.side === 'buy' ? 1 : -1) * open;
  return n;
}

function optClusters(replayed) {
  const out = [], keyNet = new Map;
  const groupNet = () => {
    const m = new Map;
    for (const [k, v] of keyNet) {
      const g = k.split('§')[1];
      m.set(g, num(m.get(g)) + v);
    }
    return m;
  };
  for (const r of replayed) {
    const t = r.t, kk = `${tradeKey(t)}§${legGroup(t)}`;
    if (!keyNet.has(kk)) keyNet.set(kk, isNum(t.prev_shares) ? num(t.prev_shares) : 0);
    if (r.open > 1e-9 && t.created_at) {
      const at = Date.parse(t.created_at);
      const last = out[out.length - 1];
      if (last && at - last.end <= OPT_CLUSTER_MS) {
        last.legs.push({
          t: t,
          open: r.open
        });
        last.end = at;
      } else out.push({
        start: at,
        end: at,
        legs: [ {
          t: t,
          open: r.open
        } ],
        before: groupNet()
      });
    }
    keyNet.set(kk, keyNet.get(kk) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
  }
  for (const c of out) {
    const s = spreadLoss(c.legs);
    c.loss = s.loss;
    c.pairs = s.pairs;
    c.uncovered = [ ...s.naked ].filter(([g, q]) => num(c.before.get(g)) + 1e-9 < q);
  }
  return out;
}

function spreadAtEntry(t, open) {
  const today = optReplay(state.trades.filter(x => x.trade_date === t.trade_date && x.market === 'option').sort(byCreated));
  const cl = optClusters(today);
  const last = cl[cl.length - 1];
  const joins = !!last && Date.now() - last.end <= OPT_CLUSTER_MS;
  const prior = joins ? last.legs : [];
  const s = spreadLoss([ ...prior, {
    t: t,
    open: open
  } ]);
  const uncovered = [ ...s.naked ].filter(([g, q]) => posNetLong(g, prior) + 1e-9 < q);
  return {
    cl: cl,
    joins: joins,
    last: last,
    loss: s.loss,
    pairs: s.pairs,
    uncovered: uncovered,
    priorLoss: joins ? spreadLoss(prior).loss : 0
  };
}

export function spreadClears(t) {
  const rule = activeRule('opt_budget');
  if (!rule || t.market !== 'option' || t.side !== 'sell') return null;
  const open = openingLots(t);
  if (open <= 1e-9) return null;
  const e = spreadAtEntry(t, open);
  if (!e.joins || e.uncovered.length || !(e.pairs > 0)) return null;
  const cap = budgetCap(rule, t.trade_date, e.last.start);
  if (e.priorLoss > cap + 1e-6 && e.loss <= cap + 1e-6) return new Date(e.last.start - 1e3).toISOString();
  return null;
}

function crashCallBreaks(t) {
  const rev = activeRule('opt_reversal');
  if (rev) return t.market === 'option' ? reversalBreaks(t, rev) : [];
  const rule = activeRule('opt_budget') || activeRule('opt_crash_call');
  if (!rule || t.market !== 'option') return [];
  const budget = rule.kind === 'opt_budget';
  const K = rule.kind;
  const open = openingLots(t);
  if (open <= 1e-9) return [];
  const cap = crashCap(rule);
  const why = budget ? `用賺來的錢做：一筆權利金不超過「${fmt(cap)} 元或今天已實現的獲利」取大的、一筆最多 ${OPT_BUDGET_LOTS} 口、虧滿 ${fmt(cap)} 就停、不做賣方、不准往下加碼。` : '判斷可以用，但要有上限：大跌日才買 call、一筆不超過額度、一天兩筆、虧滿額度就停。' + '做對的那幾次，問題也不在方向，而在權利金是額度的好幾倍；同樣的動作在失控的時候會把獲利吐回去。';
  if (budget) return budgetBreaks(t, open, cap, K, why, rule);
  if (t.side === 'sell') {
    return [ {
      kind: K,
      text: `賣出${cpLabel(t.opt_cp)}＝做賣方`,
      why: '賣方的虧損沒有上限，一天的結算就能抵掉其他所有交易的獲利。這條沒有例外。'
    } ];
  }
  if (!budget && !isBuyCall(t)) return [];
  const out = [];
  const d = idxDay(t.trade_date);
  if (!budget && d && d.low > -OPT_CRASH_PCT) {
    out.push({
      kind: K,
      why: why,
      text: `今天加權盤中最低只跌 ${pct1(-d.low)}，不是大跌日（要跌超過 ${pct1(OPT_CRASH_PCT)}）`
    });
  }
  const today = optReplay(state.trades.filter(x => x.trade_date === t.trade_date && x.market === 'option').sort(byCreated));
  const cl = callClusters(today, budget);
  const last = cl[cl.length - 1];
  const joins = !!last && Date.now() - last.end <= OPT_CLUSTER_MS;
  const prem = optPremium(t, open) + (joins ? last.prem : 0);
  const count = cl.length + (joins ? 0 : 1);
  if (prem > cap + 1e-6) {
    out.push({
      kind: K,
      why: why,
      text: `這一筆權利金 ${fmt(prem)} 元，超過一筆上限 ${fmt(cap)} 元（超出 ${fmt(prem - cap)} 元）`
    });
  }
  if (count > OPT_CRASH_MAX) {
    out.push({
      kind: K,
      why: why,
      text: `今天第 ${fmt(count)} 筆${budget ? '選擇權新倉' : '買 call'}，一天最多 ${fmt(OPT_CRASH_MAX)} 筆`
    });
  }
  const lost = optRealizedBefore(t.trade_date, null);
  if (lost <= -cap) {
    out.push({
      kind: K,
      why: why,
      text: `選擇權今天已實現 ${fmt(lost)}，虧滿 ${fmt(cap)} 就停`
    });
  }
  return out;
}

function budgetBreaks(t, open, cap, K, why, rule) {
  const e = spreadAtEntry(t, open);
  const out = [];
  if (t.side === 'sell' && e.uncovered.length) {
    out.push({
      kind: K,
      text: `賣出${cpLabel(t.opt_cp)}＝做賣方（同到期、同買賣權沒有足夠的買方保護）`,
      why: '賣方的虧損沒有上限，一天的結算就能抵掉其他所有交易的獲利。要做就做價差：先記買進那一腳（保護），再記賣出這一腳。'
    });
    return out;
  }
  if (t.side === 'sell' && !e.joins) return out;
  const isSpread = e.pairs > 0;
  const lim = budgetCap(rule, t.trade_date, e.joins ? e.last.start : null);
  if (e.loss > lim + 1e-6) {
    out.push({
      kind: K,
      why: isSpread ? why : why + '（如果這是價差的買進腳：5 分鐘內記上賣出腳，額度改看整組，這筆違規會自動撤銷）',
      text: isSpread ? `這一組價差最多虧 ${fmt(e.loss)} 元，超過一筆上限 ${fmt(lim)} 元（超出 ${fmt(e.loss - lim)} 元）` : `這一筆權利金 ${fmt(e.loss)} 元，超過一筆上限 ${fmt(lim)} 元（超出 ${fmt(e.loss - lim)} 元）`
    });
  }
  const lots = buyLots([ ...e.joins ? e.last.legs : [], {
    t: t,
    open: open
  } ]);
  if (lots > OPT_BUDGET_LOTS + 1e-9) out.push({
    kind: K,
    why: why,
    text: `這一筆買進 ${fmt(lots)} 口，一筆最多 ${fmt(OPT_BUDGET_LOTS)} 口`
  });
  const lost = optRealizedBefore(t.trade_date, null);
  if (lost <= -cap) out.push({
    kind: K,
    why: why,
    text: `選擇權今天已實現 ${fmt(lost)}，虧滿 ${fmt(cap)} 就停`
  });
  return out;
}

export const OPT_REV_RANGE = 3e3;

export const OPT_REV_DAY = 1e3;

export const OPT_REV_DAYS = 4;

export const OPT_REV_OTM_TODAY = 500;

export const OPT_REV_OTM = 1e3;

function revWindow(dateISO, useLive) {
  const rows = (state.idxDaily || []).filter(r => String(r.d).slice(0, 10) <= dateISO).sort((a, b) => String(a.d) < String(b.d) ? 1 : -1).slice(0, OPT_REV_DAYS);
  if (!rows.length) return null;
  const last = rows[0];
  const live = useLive ? (state.marketLive || []).find(x => x.market === 'idx' && norm(x.symbol) === 'TAIEX') : null;
  const now = live && isNum(live.price) ? num(live.price) : null;
  return {
    hi: Math.max(...rows.map(r => num(r.high))),
    lo: Math.min(...rows.map(r => num(r.low))),
    dayHi: num(last.high),
    dayLo: num(last.low),
    prev: isNum(last.prev_close) ? num(last.prev_close) : null,
    now: now
  };
}

function revAllowed(cp, w) {
  const call = cp === 'call';
  const ref = w.now;
  const range = call ? w.hi - (ref ?? w.dayLo) : (ref ?? w.dayHi) - w.lo;
  const day = w.prev == null ? 0 : call ? w.prev - w.dayLo : w.dayHi - w.prev;
  if (range >= OPT_REV_RANGE - 1e-9 || day >= OPT_REV_DAY - 1e-9) return null;
  return call ? `近 ${OPT_REV_DAYS} 天最高 ${fmt(w.hi)}，${ref == null ? '今天最低' : '現在'}只回落 ${fmt(range)} 點（要 ${fmt(OPT_REV_RANGE)}）；今天最多只跌 ${fmt(day)} 點（要 ${fmt(OPT_REV_DAY)}）` : `近 ${OPT_REV_DAYS} 天最低 ${fmt(w.lo)}，${ref == null ? '今天最高' : '現在'}只上漲 ${fmt(range)} 點（要 ${fmt(OPT_REV_RANGE)}）；今天最多只漲 ${fmt(day)} 點（要 ${fmt(OPT_REV_DAY)}）`;
}

function revOtm(t, w) {
  const k = num(t.opt_strike);
  if (!(k > 0)) return null;
  const need = optSettleISO(t.opt_expiry) <= t.trade_date ? OPT_REV_OTM_TODAY : OPT_REV_OTM;
  const call = t.opt_cp === 'call';
  const ref = w.now ?? (call ? w.dayLo : w.dayHi);
  const gap = call ? k - ref : ref - k;
  if (gap >= need - 1e-9) return null;
  return `履約價 ${fmt(k)} 離加權 ${fmt(ref)} 只有 ${fmt(gap)} 點價外，${need === OPT_REV_OTM_TODAY ? '當天到期' : '還有天數'}要至少 ${fmt(need)} 點`;
}

const REV_WHY = '期貨都還沒有穩定獲利，憑什麼打選擇權。日常選擇權全部 ban；只准短時間暴衝之後反向買超價外，' + '小金額、可以歸零。';

function reversalBreaks(t, rule) {
  const K = 'opt_reversal';
  const open = openingLots(t);
  if (open <= 1e-9) return [];
  if (t.side === 'sell') return [ {
    kind: K,
    why: REV_WHY,
    text: `賣出${cpLabel(t.opt_cp)}＝做賣方，這條不准`
  } ];
  const cap = crashCap(rule);
  const out = [];
  const w = revWindow(t.trade_date, true);
  if (!w) out.push({
    kind: K,
    why: REV_WHY,
    text: '抓不到加權指數最近幾天的高低點，無法判定是不是暴漲暴跌之後（這筆先記成違規，事後檢討會再看一次）'
  }); else {
    const dir = revAllowed(t.opt_cp, w);
    if (dir) out.push({
      kind: K,
      why: REV_WHY,
      text: `不是暴${t.opt_cp === 'call' ? '跌' : '漲'}之後：${dir}`
    });
    const otm = revOtm(t, w);
    if (otm) out.push({
      kind: K,
      why: REV_WHY,
      text: otm
    });
  }
  const today = optReplay(state.trades.filter(x => x.trade_date === t.trade_date && x.market === 'option').sort(byCreated));
  const cl = callClusters(today, true);
  const last = cl[cl.length - 1];
  const joins = !!last && Date.now() - last.end <= OPT_CLUSTER_MS;
  const prem = optPremium(t, open) + (joins ? last.prem : 0);
  if (prem > cap + 1e-6) out.push({
    kind: K,
    why: REV_WHY,
    text: `這一筆權利金 ${fmt(prem)} 元，超過上限 ${fmt(cap)} 元`
  });
  const lost = optRealizedBefore(t.trade_date, null);
  if (lost <= -cap) out.push({
    kind: K,
    why: REV_WHY,
    text: `選擇權今天已實現 ${fmt(lost)}，虧滿 ${fmt(cap)} 就停`
  });
  return out;
}

function reversalAudit(day, dateISO, rule) {
  const K = 'opt_reversal';
  const cap = crashCap(rule);
  const rep = optReplay(day.filter(t => t.market === 'option').sort(byCreated));
  if (!rep.length) return [];
  const out = [];
  const shorts = rep.filter(r => r.t.side === 'sell' && r.open > 1e-9);
  if (shorts.length) out.push({
    kind: K,
    text: `做了選擇權賣方 ${shorts.length} 筆`,
    detail: shorts.map(r => `${tradeLabel(r.t)} ${fmt(r.open)} 口`).join('、')
  });
  const w = revWindow(dateISO, false);
  const hm = ms => new Date(ms + TPE).toISOString().slice(11, 16);
  const bad = [];
  for (const c of callClusters(rep, true)) {
    const why = [];
    if (w) {
      for (const cp of new Set(c.rows.map(x => x.opt_cp))) {
        if (revAllowed(cp, w)) why.push(`${cp === 'call' ? '沒有暴跌就買 call' : '沒有暴漲就買 put'}`);
      }
      for (const x of c.rows) {
        const o = revOtm(x, w);
        if (o) why.push(o);
      }
    }
    if (c.prem > cap + 1e-6) why.push(`權利金 ${fmt(c.prem)}，上限 ${fmt(cap)}`);
    const lost = state.trades.filter(x => x.trade_date === dateISO && x.market === 'option' && isNum(x.realized_pl) && x.created_at && Date.parse(x.created_at) < c.start).reduce((a, x) => a + num(x.realized_pl), 0);
    if (lost <= -cap) why.push(`之前選擇權已實現 ${fmt(lost)}`);
    if (why.length) bad.push(`${hm(c.start)} ${[ ...new Set(c.rows.map(tradeLabel)) ].join('＋')}（${[ ...new Set(why) ].join('；')}）`);
  }
  if (bad.length) out.push({
    kind: K,
    text: `不合「逆勢買超價外」的選擇權 ${bad.length} 筆`,
    detail: bad.join('、')
  });
  return out;
}

function crashCallAudit(day, dateISO, rule) {
  const cap = crashCap(rule);
  const budget = rule.kind === 'opt_budget';
  const K = rule.kind;
  const rep = optReplay(day.filter(t => t.market === 'option').sort(byCreated));
  if (!rep.length) return [];
  const out = [];
  if (budget) {
    const hm = ms => new Date(ms + TPE).toISOString().slice(11, 16);
    const cls = optClusters(rep);
    const naked = cls.flatMap(c => c.uncovered.map(([g, q]) => `${hm(c.start)} ${g.split('|').slice(1).join(' ')} ${fmt(q)} 口`));
    if (naked.length) out.push({
      kind: K,
      text: `做了選擇權賣方（沒有買方保護）${naked.length} 筆`,
      detail: naked.join('、')
    });
    const bad = [];
    cls.forEach((c, i) => {
      if (c.uncovered.length) return;
      const why = [];
      const lim = Math.max(cap, realizedUntil(dateISO, c.start));
      if (c.loss > lim + 1e-6) why.push(`${c.pairs > 0 ? '價差最多虧' : '權利金'} ${fmt(c.loss)}，上限 ${fmt(lim)}`);
      const lots = buyLots(c.legs);
      if (lots > OPT_BUDGET_LOTS + 1e-9) why.push(`買進 ${fmt(lots)} 口，一筆最多 ${OPT_BUDGET_LOTS} 口`);
      const lost = state.trades.filter(x => x.trade_date === dateISO && x.market === 'option' && isNum(x.realized_pl) && x.created_at && Date.parse(x.created_at) < c.start).reduce((a, x) => a + num(x.realized_pl), 0);
      if (lost <= -cap) why.push(`之前選擇權已實現 ${fmt(lost)}`);
      if (why.length) bad.push(`${hm(c.start)} ${[ ...new Set(c.legs.map(l => tradeLabel(l.t))) ].join('＋')}（${why.join('；')}）`);
    });
    if (bad.length) out.push({
      kind: K,
      text: `選擇權超出額度或口數 ${bad.length} 筆`,
      detail: bad.join('、')
    });
  }
  const shorts = budget ? [] : rep.filter(r => r.t.side === 'sell' && r.open > 1e-9);
  if (shorts.length) {
    out.push({
      kind: K,
      text: `做了選擇權賣方 ${shorts.length} 筆`,
      detail: shorts.map(r => `${tradeLabel(r.t)} ${fmt(r.open)} 口`).join('、')
    });
  }
  const cl = budget ? [] : callClusters(rep, budget);
  if (cl.length) {
    const d = idxDay(dateISO);
    const bad = [];
    cl.forEach((c, i) => {
      const why = [];
      if (!budget && d && d.low > -OPT_CRASH_PCT) why.push(`加權最低只跌 ${pct1(-d.low)}`);
      if (c.prem > cap + 1e-6) why.push(`權利金 ${fmt(c.prem)}，上限 ${fmt(cap)}`);
      if (i >= OPT_CRASH_MAX) why.push(`第 ${i + 1} 筆，一天最多 ${OPT_CRASH_MAX} 筆`);
      const lost = state.trades.filter(x => x.trade_date === dateISO && x.market === 'option' && isNum(x.realized_pl) && x.created_at && Date.parse(x.created_at) < c.start).reduce((a, x) => a + num(x.realized_pl), 0);
      if (lost <= -cap) why.push(`之前選擇權已實現 ${fmt(lost)}`);
      if (why.length) bad.push(`${new Date(c.start + TPE).toISOString().slice(11, 16)} ${[ ...new Set(c.rows.map(tradeLabel)) ].join('＋')}（${why.join('；')}）`);
    });
    if (bad.length) out.push({
      kind: K,
      text: `${budget ? '選擇權' : '買 call '}超出額度或次數 ${bad.length} 筆`,
      detail: bad.join('、')
    });
  }
  const late = [], held = new Map, names = new Map;
  for (const r of rep) {
    if (optSettleISO(r.t.opt_expiry) !== dateISO) continue;
    const k = tradeKey(r.t);
    names.set(k, tradeLabel(r.t));
    held.set(k, num(held.get(k)) + (r.t.side === 'buy' ? 1 : -1) * num(r.t.quantity));
    if (r.close > 1e-9 && r.t.created_at && tpeMinutes(r.t.created_at) > OPT_CRASH_EXIT_MIN) {
      late.push(`${tradeLabel(r.t)} ${fmt(r.close)} 口`);
    }
  }
  const toSettle = [ ...held ].filter(([, v]) => v > 1e-9);
  if (late.length || toSettle.length) {
    out.push({
      kind: K,
      text: '當天到期的沒有在 13:00 前出場',
      detail: [ ...late, ...toSettle.map(([k, v]) => `${names.get(k)} 還有 ${fmt(v)} 口抱到結算`) ].join('、')
    });
  }
  const cost = new Map;
  const stop = [];
  for (const r of rep) {
    const k = tradeKey(r.t);
    if (r.t.side === 'buy' && r.open > 1e-9) {
      const c = cost.get(k) || {
        q: 0,
        amt: 0
      };
      c.q += r.open;
      c.amt += r.open * num(r.t.price);
      cost.set(k, c);
    } else if (r.t.side === 'sell' && r.close > 1e-9 && cost.get(k)?.q > 0) {
      const avg = cost.get(k).amt / cost.get(k).q;
      if (num(r.t.price) < avg * .5 - 1e-9) stop.push(`${tradeLabel(r.t)} 買 ${fmtMax(avg, 1)}、賣 ${fmtMax(r.t.price, 1)}`);
    }
  }
  if (stop.length) out.push({
    kind: K,
    text: `權利金跌超過一半才出場 ${stop.length} 筆`,
    detail: stop.join('、')
  });
  return out;
}

export function rotationNow(dateISO) {
  const rows = (state.rotationList || []).filter(r => !dateISO || String(r.period) <= dateISO);
  if (!rows.length) return null;
  const period = rows.reduce((a, r) => String(r.period) > a ? String(r.period) : a, '');
  return {
    period: period,
    set: new Set(rows.filter(r => String(r.period) === period).map(r => resolveTwSymbol(r.symbol)))
  };
}

function warExp(w) {
  const e = warExposure(w);
  if (e !== null) return {
    v: Math.abs(e),
    est: false
  };
  return {
    v: warValue(w) * (isNum(w.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1),
    est: true
  };
}

export function listExposure(dateISO = todayISO()) {
  const rot = rotationNow(dateISO);
  if (!rot) return null;
  const rows = [];
  const where = key => rot.set.has(key) ? 'in' : 'off';
  for (const f of state.futures || []) {
    const v = num(f.lots) * futPx(f) * num(f.size);
    if (!(v > 0)) continue;
    if (f.kind === 'stock') {
      const k = resolveTwSymbol(f.symbol);
      rows.push({
        key: k,
        label: `${k} ${TW_STOCKS[k] || ''}`.trim(),
        v: v,
        where: where(k)
      });
    } else rows.push({
      key: `IDX:${f.symbol}`,
      label: f.contract || f.symbol,
      v: v,
      where: 'fill'
    });
  }
  for (const s of state.stocks || []) {
    if (s.sleeve) continue;
    const k = resolveTwSymbol(s.symbol);
    const v = num(s.shares) * pxOf(s, s.symbol);
    if (v > 0) rows.push({
      key: k,
      label: `${k} ${s.name || TW_STOCKS[k] || ''}`.trim(),
      v: v,
      where: INDEX_ETFS.has(k) ? 'fill' : where(k)
    });
  }
  const rate = num(state.settings?.usd_twd) || 32;
  for (const u of state.us || []) {
    const v = usExposureUsd(u) * rate;
    if (v > 0) rows.push({
      key: norm(u.symbol),
      label: norm(u.symbol),
      v: v,
      where: 'off'
    });
  }
  for (const w of state.warrants || []) {
    const {v: v, est: est} = warExp(w);
    if (!(v > 0)) continue;
    const k = w.underlying ? resolveTwSymbol(w.underlying) : null;
    rows.push({
      key: `WAR:${norm(w.code)}`,
      label: `${w.code} ${w.name || '權證'}`,
      v: v,
      est: est,
      where: k ? where(k) : 'off'
    });
  }
  const total = rows.reduce((a, r) => a + r.v, 0);
  const off = rows.filter(r => r.where === 'off').reduce((a, r) => a + r.v, 0);
  return {
    rot: rot,
    rows: rows,
    total: total,
    off: off,
    share: total > 0 ? off / total : 0
  };
}

const offCap = rule => isNum(rule?.amount) && num(rule.amount) > 0 ? num(rule.amount) / 100 : .2;

export const offListCap = () => {
  const r = activeRule('off_list_cap');
  return r ? offCap(r) : null;
};

export function offListPicks() {
  const rule = activeRule('off_list_cap');
  if (!rule) return [];
  const since = String(rule.started_on || '');
  const sleeve = new Set((state.stocks || []).filter(s => s.sleeve).map(s => resolveTwSymbol(s.symbol)));
  const out = [];
  for (const t of state.trades) {
    if (t.trade_date < since || t.side !== 'buy' || isRoll(t) || t.is_day_trade) continue;
    if (![ 'tw', 'futures', 'warrant' ].includes(t.market) || isIndexTrade(t)) continue;
    if (t.market === 'futures' && t.fut_kind !== 'stock') continue;
    if (isNum(t.prev_shares) && num(t.prev_shares) < 0) continue;
    let key = resolveTwSymbol(t.symbol);
    if (t.market === 'warrant') {
      const w = (state.warrants || []).find(x => norm(x.code) === norm(t.symbol));
      if (!w?.underlying) continue;
      key = resolveTwSymbol(w.underlying);
    }
    if (t.market === 'tw' && sleeve.has(key)) continue;
    const rot = rotationNow(t.trade_date);
    if (!rot || rot.set.has(key)) continue;
    const tk = tradeKey(t);
    const outSameDay = state.trades.some(x => x.trade_date === t.trade_date && x.side === 'sell' && tradeKey(x) === tk && String(x.created_at) > String(t.created_at));
    if (outSameDay) continue;
    out.push({
      t: t,
      key: key,
      date: t.trade_date,
      label: tradeLabel(t)
    });
  }
  return out.sort((a, b) => a.date < b.date ? 1 : -1);
}

function offListBreak(t) {
  const rule = activeRule('off_list_cap');
  if (!rule || t.market === 'option' || isIndexTrade(t) || !isOpening(t)) return null;
  const le = listExposure(t.trade_date);
  if (!le) return null;
  let key = null, mult = 1;
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find(x => norm(x.code) === norm(t.symbol));
    key = w?.underlying ? resolveTwSymbol(w.underlying) : null;
    mult = isNum(w?.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1;
  } else if (t.market !== 'us' && t.market !== 'usopt') key = resolveTwSymbol(t.symbol);
  if (key && le.rot.set.has(key)) return null;
  const add = tradeNotional(t) * mult;
  if (!(add > 0)) return null;
  const share = (le.off + add) / (le.total + add);
  const cap = offCap(rule);
  if (share <= cap + 1e-9) return null;
  return {
    kind: 'off_list_cap',
    text: `${tradeLabel(t)} 不在 ${le.rot.period} 那一期的名單裡，這筆之後名單外佔總曝險 ${pct1(share)}（上限 ${pct1(cap)}）`,
    why: '換股法的回測講的是名單內的股票；名單外的是你的判斷。判斷可以用，但要有額度，' + '而且心得頁的記分板會算它 20 個交易日後有沒有贏大盤。'
  };
}

function idxLevBreak(t) {
  const rule = activeRule('idx_lev_cap');
  if (!rule || t.market === 'option' || t.side !== 'buy' || !isOpening(t)) return null;
  const ruleCap = isNum(rule.amount) && num(rule.amount) > 0 ? num(rule.amount) : LEV_CAP;
  let sym = null, mult = 1;
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find(x => norm(x.code) === norm(t.symbol));
    sym = w?.underlying || null;
    mult = isNum(w?.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1;
  } else if (!isIndexTrade(t) && t.market !== 'us' && t.market !== 'usopt') sym = t.symbol;
  const v = openingNotional(t) * mult;
  if (!(v > 0)) return null;
  const L = idxLevNow({
    exposure: v,
    sym: sym
  });
  const cap = L.target === null ? ruleCap : Math.min(ruleCap, L.target);
  if (!(L.equity > 0) || !(L.lev > cap + 1e-9)) return null;
  const trend = L.sig ? `（加權${L.sig.above ? '在 200 日線之上' : '跌破 200 日線'}）` : '';
  return {
    kind: 'idx_lev_cap',
    text: `這筆之後大盤等效槓桿 ${fmtMax(L.lev, 2)} 倍（大跌時 ${fmtMax(L.levDown, 2)} 倍），超過上限 ${fmtMax(cap, 2)} 倍${trend}`,
    why: '上限是公式的天花板，不是目標。名目 × beta 才是大盤跌 1% 你會跌幾 %；' + '這類股票大盤大跌的時候跌得比 beta 還多，所以另外列「大跌時」。減碼與平倉不受這條限制。'
  };
}

function gateBreaks(t) {
  const out = [];
  const lossDay = activeRule('no_open_after_loss');
  const cool = activeRule('cooldown_after_close');
  if (!lossDay && !cool || !isOpening(t)) return out;
  if (lossDay) {
    const {realized: realized, drop: drop} = dayPain(t.trade_date);
    const floor = isNum(lossDay.amount) && num(lossDay.amount) > 0 ? Math.abs(num(lossDay.amount)) : Math.abs(num(compute().totalAssets)) * .01;
    const byRealized = realized < -1e-6;
    const byDrop = drop !== null && drop < -floor;
    if (byRealized || byDrop) {
      const parts = [];
      if (byRealized) parts.push(`已實現 ${fmt(realized)}`);
      if (drop !== null) parts.push(`含未實現 ${fmt(drop)}`);
      out.push({
        kind: 'no_open_after_loss',
        text: `今天${parts.join('、')}，這筆是開新倉或加碼`,
        why: byRealized ? '虧損之後的下一筆，中位數在 0 分鐘內發生，而那些交易合計輸掉 120 萬。今天結束，明天再看。減碼不受這條限制。' : `今天的未實現跌幅超過門檻 ${fmt(floor)} 元。帳面在痛的時候開新倉，跟實現虧損之後開新倉是同一個狀態。減碼不受這條限制。`
      });
    }
  }
  if (cool) {
    const mins = isNum(cool.amount) && num(cool.amount) > 0 ? num(cool.amount) : 60;
    const at = lastRealizedAt(t.trade_date);
    if (at) {
      const gap = (Date.now() - Date.parse(at)) / 6e4;
      if (gap >= 0 && gap < mins) {
        out.push({
          kind: 'cooldown_after_close',
          text: `上一筆平倉是 ${fmt(gap)} 分鐘前，還沒滿 ${fmt(mins)} 分鐘`,
          why: `你 94% 的交易間隔在一小時以內，而那些正是虧損集中的地方。等滿 ${fmt(mins)} 分鐘再決定，通常就不會想做了。`
        });
      }
    }
  }
  return out;
}

function futNotionalBreaks(t) {
  const out = [];
  if (t.market !== 'futures') return out;
  const levRule = activeRule('fut_lev_cap');
  const absRule = activeRule('fut_notional_cap');
  if (!levRule && !absRule) return out;
  const add = tradeNotional(t) * (t.side === 'buy' ? 1 : -1);
  if (!(add > 0)) return out;
  const st = marginState();
  const after = num(st.notional) + add;
  const caps = [];
  if (levRule && isNum(levRule.amount) && num(st.equity) > 0) caps.push({
    v: num(st.equity) * num(levRule.amount),
    kind: 'fut_lev_cap',
    why: `期貨權益 ${fmt(st.equity)} × ${fmtMax(levRule.amount, 2)} 倍`
  });
  if (absRule && isNum(absRule.amount)) caps.push({
    v: num(absRule.amount),
    kind: 'fut_notional_cap',
    why: '絕對上限'
  });
  if (!caps.length) return out;
  const tight = caps.reduce((a, b) => b.v < a.v ? b : a);
  if (after > tight.v + 1e-9) {
    out.push({
      kind: tight.kind,
      text: `這筆之後期貨名目 ${fmt(after)} 元，超過上限 ${fmt(tight.v)} 元（${tight.why}），超出 ${fmt(after - tight.v)} 元`,
      why: '回測 36 個全市場恐慌日：名目/權益 3.0 倍時 36 次都沒被追繳，3.5 倍是 27.8%（三個月 75%），' + '4.0 倍是 36/36 全部被追繳。你 10/12 在 4.06 倍，恐慌日隔一個交易日就到——在那個位置沒有「剛好」這回事。' + '恐慌日平均每 2.9 週一次，所以這不是看得準不準的問題，是時間問題。'
    });
  }
  return out;
}

function openingNotional(t) {
  if (!isOpening(t)) return 0;
  const full = tradeNotional(t);
  if (t.market === 'tw' || t.market === 'warrant') {
    const key = tradeKey(t), dir = t.side === 'buy' ? 1 : -1, q = num(t.quantity);
    const net = state.trades.filter(x => x !== t && x.trade_date === t.trade_date && !isRoll(x) && earlier(x, t.created_at) && tradeKey(x) === key).reduce((a, x) => a + (x.side === 'buy' ? 1 : -1) * num(x.quantity), 0);
    if (net * dir < 0 && q > 0) return full * (q - Math.min(Math.abs(net), q)) / q;
  }
  return full;
}

function sizeBreaks(t) {
  const out = [];
  const cap = activeRule('max_position_pct');
  const tot = activeRule('max_exposure');
  if (!cap && !tot) return out;
  if (t.market === 'option' || t.market === 'warrant') return out;
  const c = compute();
  const assets = num(c.totalAssets);
  if (!(assets > 0)) return out;
  const add = openingNotional(t);
  if (cap && isNum(cap.amount) && !isIndexTrade(t) && add > 0) {
    const idxCap = activeRule('idx_lev_cap');
    const mult = idxCap && isNum(idxCap.amount) && num(idxCap.amount) > 0 ? num(idxCap.amount) : tot && isNum(tot.amount) && num(tot.amount) > 0 ? num(tot.amount) : 1;
    const base = assets * mult;
    const after = symbolExposure(t) + add;
    const pct = after / base;
    if (pct > num(cap.amount) / 100 + 1e-9) {
      const label = t.market === 'us' || t.market === 'usopt' ? norm(t.symbol) : `${resolveTwSymbol(t.symbol)} ${TW_STOCKS[resolveTwSymbol(t.symbol)] || ''}`.trim();
      out.push({
        kind: 'max_position_pct',
        text: `${label} 這筆之後曝險 ${fmt(after)} 元，佔總曝險上限的 ${fmt(pct * 100)}%，超過單檔上限 ${fmt(cap.amount)}%（上限約 ${fmt(base * num(cap.amount) / 100)} 元）`,
        why: `一檔一天動 3% 的金額要是你看了不會想動的數字。南亞 20 口那天是 −63.6 萬、總資產的 18%，在低點停損；照上限只會是 −3 萬。判斷對不對從來不是問題，大小才是。`
      });
    }
  }
  if (tot && isNum(tot.amount) && add > 0) {
    const after = num(c.exposure) + add;
    const lev = after / assets;
    if (lev > num(tot.amount) + 1e-9) {
      out.push({
        kind: 'max_exposure',
        text: `這筆之後總曝險 ${fmt(after)} 元，是總資產的 ${fmtMax(lev, 2)} 倍，超過上限 ${fmtMax(tot.amount, 2)} 倍`,
        why: '冷靜期總曝險不超過一倍：現貨買多少就是多少，沒有借來的部位。要開槓桿只能開在指數上，而且要等冷靜期結束。'
      });
    }
  }
  return out;
}

function posCostOf(t) {
  const of = (row, cost, dir) => {
    if (!row || !isNum(cost)) return null;
    return {
      cost: num(cost),
      dir: dir
    };
  };
  if (t.market === 'option') {
    const o = (state.options || []).find(x => btrimEq(x.expiry, t.opt_expiry) && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return of(o, o?.cost ?? o?.price, o?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'futures') {
    const key = t.fut_kind === 'stock' ? resolveTwSymbol(t.symbol) : norm(t.symbol);
    const f = (state.futures || []).find(x => (x.kind === 'stock' ? resolveTwSymbol(x.symbol) : norm(x.symbol)) === key);
    return of(f, f?.cost ?? f?.price, f?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'us') {
    const u = (state.us || []).find(x => norm(x.symbol) === norm(t.symbol));
    return of(u, u?.cost_usd ?? u?.price_usd, 1);
  }
  if (t.market === 'usopt') {
    const o = (state.usOpts || []).find(x => norm(x.symbol) === norm(t.symbol) && btrimEq(x.expiry, t.opt_expiry) && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return of(o, o?.cost_usd ?? o?.price_usd, o?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find(x => norm(x.code) === norm(t.symbol));
    return of(w, w?.cost ?? w?.price, 1);
  }
  const s = (state.stocks || []).find(x => resolveTwSymbol(x.symbol) === resolveTwSymbol(t.symbol));
  return of(s, s?.cost ?? s?.price, 1);
}

function addLosingPct(t, cost, dir) {
  if (!(num(cost) > 0)) return null;
  const px = num(t.price);
  const worse = dir > 0 ? px < num(cost) - 1e-9 : px > num(cost) + 1e-9;
  if (!worse) return null;
  return Math.abs(px - num(cost)) / num(cost);
}

function addLosingBreak(t) {
  const rule = activeRule('no_add_losing');
  if (!rule || !isOpening(t) || isRoll(t)) return null;
  const p = posCostOf(t);
  if (!p) return null;
  if ((t.side === 'buy' ? 1 : -1) !== p.dir) return null;
  const down = addLosingPct(t, p.cost, p.dir);
  if (down === null) return null;
  const tol = isNum(rule.amount) && num(rule.amount) > 0 ? num(rule.amount) / 100 : 0;
  if (down <= tol + 1e-9) return null;
  const unit = t.market === 'option' || t.market === 'usopt' ? '權利金' : '價格';
  return {
    kind: 'no_add_losing',
    text: `${tradeLabel(t)} 目前均價 ${fmtMax(p.cost, 2)}，這筆 ${fmtMax(t.price, 2)} 是${p.dir > 0 ? '往下' : '往上'}加碼（${unit}已經差 ${fmt(down * 100)}%）`,
    why: '46000 買權攤了三次，把 4.5 萬的錯變成 8.3 萬。加碼的理由永遠是「現在更便宜」，但更便宜正是市場在說方向錯了。要加碼只能加在賺錢的部位上。'
  };
}

const STOCK_CAP_PCT = 25;

const isStockTrade = t => t.market === 'tw' && !INDEX_ETFS.has(norm(t.symbol)) || t.market === 'warrant' || t.market === 'futures' && t.fut_kind === 'stock';

export function stockNotional() {
  const sleeve = new Set((state.stocks || []).filter(s => s.sleeve).map(s => resolveTwSymbol(s.symbol)));
  let v = 0;
  for (const s of state.stocks || []) if (!s.sleeve && !INDEX_ETFS.has(norm(s.symbol))) v += num(s.shares) * pxOf(s, s.symbol);
  for (const f of state.futures || []) if (f.kind === 'stock') v += num(f.lots) * futPx(f) * num(f.size);
  for (const w of state.warrants || []) {
    const e = warExposure(w);
    v += e !== null ? Math.abs(e) : warValue(w);
  }
  return {
    v: v,
    sleeve: sleeve
  };
}

function stockCapBreak(t) {
  const rule = activeRule('stock_cap');
  if (!rule || !isStockTrade(t) || !isOpening(t) || isRoll(t)) return null;
  if (sameDayReverse(t, null).length) return null;
  const {v: v, sleeve: sleeve} = stockNotional();
  if (t.market === 'tw' && sleeve.has(resolveTwSymbol(t.symbol))) return null;
  const add = Math.abs(tradeNotional(t));
  const L = idxLevNow();
  if (!(L.equity > 0) || !(add > 0)) return null;
  const pctCap = isNum(rule.amount) && num(rule.amount) > 0 ? num(rule.amount) : STOCK_CAP_PCT;
  const after = v + add, share = after / L.equity;
  if (share <= pctCap / 100 + 1e-9) return null;
  return {
    kind: 'stock_cap',
    text: `這筆之後個股名目 ${fmt(after)} 元，是自有資金 ${fmt(L.equity)} 的 ${fmt(share * 100)}%，上限 ${fmt(pctCap)}%（約 ${fmt(L.equity * pctCap / 100)} 元）`,
    why: '個股會一起跌停、連幾天出不掉。上限的意思是：連兩根跌停也只傷自有資金的 5%。主體用大盤，個股只當衛星。'
  };
}

const isIdxShortOpen = t => t.market === 'futures' && t.fut_kind !== 'stock' && t.side === 'sell' && isOpening(t) || t.market === 'option' && t.side === 'buy' && t.opt_cp === 'put' && openingLots(t) > 1e-9;

function idxShortExposure(t) {
  if (t.market === 'futures') return num(t.quantity) * num(t.price) * num(t.fut_size || indexProduct(t.symbol)?.size || 0);
  return num(t.quantity) * num(t.opt_strike) * OPT_SIZE * .5;
}

function shortTrendBreak(t) {
  const rule = activeRule('short_trend');
  if (!rule || !isIdxShortOpen(t)) return null;
  if (sameDayReverse(t, null).length) return null;
  const L = idxLevNow();
  const after = L.exp - idxShortExposure(t);
  if (after >= -1e-6) return null;
  const s = L.sig;
  if (!s || s.above20 === undefined) return null;
  if (!s.above20) return null;
  return {
    kind: 'short_trend',
    text: `這筆之後變成淨空 ${fmt(-after)} 元，但加權在月線之上（月線的 ${fmtMax(s.ma20Ratio, 3)} 倍）`,
    why: '方向性空單只在月線之下做。月線之上開盤空，十年平均是 0，等於丟銅板還付手續費。避險空單（不超過手上多單）不受這條限制。'
  };
}

const DD_ACT = [ '', '口數減半', '只做微台 1 口', '暫停 3 天，只記錄不交易' ];

const tpeDate = iso => new Date(new Date(iso).getTime() + 8 * 36e5).toISOString().slice(0, 10);

function tmfLotsAfter(t) {
  const f = (state.futures || []).find(x => x.kind !== 'stock' && norm(x.symbol) === 'TMF');
  const held = !f ? 0 : (f.side === 'short' ? -1 : 1) * num(f.lots);
  return held + (t.side === 'buy' ? 1 : -1) * num(t.quantity);
}

export function ddStatus() {
  const rule = activeRule('dd_guard');
  if (!rule) return null;
  const step = num(rule.amount) > 0 ? num(rule.amount) : 10;
  const from = String(rule.started_on || '1900-01-01');
  const c = compute();
  const cur = {
    net: num(c.netAssets),
    total: num(c.totalAssets),
    date: null
  };
  if (!Number.isFinite(cur.net)) return null;
  let peak = cur;
  const dp = (state.ddPeak || [])[0];
  if (dp && isNum(dp.net)) {
    const p = {
      net: num(dp.net),
      total: num(dp.total),
      date: dp.at ? tpeDate(dp.at) : null
    };
    if (p.net > peak.net) peak = p;
  } else {
    for (const s of state.snapshots || []) {
      if (String(s.snap_date) < from || !isNum(s.net_assets)) continue;
      if (num(s.net_assets) > peak.net) peak = {
        net: num(s.net_assets),
        total: num(s.total_assets),
        date: s.snap_date
      };
    }
  }
  const base = peak.total > 0 ? peak.total : cur.total;
  const drop = Math.max(0, peak.net - cur.net);
  const dd = base > 0 ? drop / base : 0;
  const lines = [ step, step * 1.5, step * 2 ];
  const level = lines.filter(x => dd * 100 >= x - 1e-9).length;
  const toNext = level < 3 ? lines[level] / 100 * base - drop : 0;
  return {
    step: step,
    lines: lines,
    dd: dd,
    drop: drop,
    level: level,
    peak: peak,
    cur: cur,
    base: base,
    toNext: toNext,
    act: DD_ACT[level]
  };
}

function ddBreak(t) {
  const s = ddStatus();
  if (!s || s.level === 0 || !isOpening(t)) return null;
  if ((t.market === 'tw' || t.market === 'warrant') && !(openingNotional(t) > 0)) return null;
  if (s.level <= 2 && t.market === 'futures' && t.fut_kind !== 'stock' && norm(t.symbol) === 'TMF' && Math.abs(tmfLotsAfter(t)) <= 1) return null;
  return {
    kind: 'dd_guard',
    text: `淨資產離最高點少了 ${fmt(s.drop)} 元（${fmtMax(s.dd * 100, 1)}%），到了第 ${s.level} 條煞車線（${s.lines[s.level - 1]}%）：${s.act}`,
    why: '回撤的數學不對稱：−20% 要 +25% 才回得來，−50% 要 +100%，10～11 月的 −84% 要 +525%。' + '判斷對不對是另一回事，這條只管一件事：不再掉進一個要翻倍才爬得出來的洞。'
  };
}

export function shortStatus() {
  const idxShort = (state.futures || []).filter(f => f.kind !== 'stock' && f.side === 'short').reduce((a, f) => a + num(f.lots) * futPx(f) * num(f.size), 0);
  if (!(idxShort > 0)) return null;
  const L = idxLevNow();
  const longExp = L.exp + idxShort;
  return {
    idxShort: idxShort,
    longExp: longExp,
    net: L.exp,
    naked: L.exp < -1e-6
  };
}

export function checkRules(t) {
  const out = [];
  if (!t || !state.rules.length) return out;
  const il = idxLevBreak(t);
  if (il) out.push(il);
  out.push(...sizeBreaks(t));
  const ddb = ddBreak(t);
  if (ddb) out.push(ddb);
  out.push(...futNotionalBreaks(t));
  out.push(...gateBreaks(t));
  const wp = weekPauseBreak(t, Date.now());
  if (wp) out.push(wp);
  const al = addLosingBreak(t);
  if (al) out.push(al);
  const sc = stockCapBreak(t);
  if (sc) out.push(sc);
  const st = shortTrendBreak(t);
  if (st) out.push(st);
  const hold = activeRule('no_day_trade');
  if (hold) {
    const v = dayTradeBreak(t, null);
    if (v) out.push(v);
  }
  const hedge = activeRule('opt_only_hedge');
  const opening = hedge && t.market === 'option' ? openingLots(t) : 0;
  if (hedge && t.market === 'option' && opening > 1e-9) {
    const part = opening < num(t.quantity) ? `（${fmtMax(num(t.quantity) - opening, 2)} 口是平倉，不算）` : '';
    if (isSellPut(t)) {
      out.push({
        kind: 'opt_only_hedge',
        text: `賣出賣權違反「只做 buy put 與 sell call」${part}`,
        reason: '賣方賣權沒有解 ban',
        why: '賣 put 是把所有下跌一次承接下來，跟避險的方向相反，這條沒有例外。'
      });
    } else if (isBuyCall(t)) {
      const v = buyCallBreak(t, hedge, null, opening);
      if (v) {
        v.text += part;
        out.push(v);
      }
    }
  }
  const po = putOnlyBreak(t);
  if (po) out.push(po);
  out.push(...crashCallBreaks(t));
  const ol = offListBreak(t);
  if (ol) out.push(ol);
  const cap = activeRule('day_max_amount');
  if (cap && t.is_day_trade && t.market === 'tw' && isNum(cap.amount)) {
    const amt = num(t.quantity) * num(t.price);
    if (amt > num(cap.amount)) {
      out.push({
        kind: 'day_max_amount',
        text: `這筆 ${fmt(amt)} 元，超過單檔當沖上限 ${fmt(cap.amount)} 元（超出 ${fmt(amt - num(cap.amount))} 元）`,
        why: '上限是「完全做錯也還在」的金額，不是「這檔我很有把握」的金額。'
      });
    }
  }
  const one = activeRule('day_one_at_a_time');
  if (one && t.is_day_trade && t.market === 'tw') {
    const me = resolveTwSymbol(t.symbol);
    const open = [ ...dayNet(t.trade_date, 'tw').keys() ].filter(k => k !== me);
    if (open.length) {
      out.push({
        kind: 'day_one_at_a_time',
        text: `${open.map(k => `${k} ${TW_STOCKS[k] || ''}`).join('、')} 還沒沖完就開新的一檔`,
        why: '同時開兩檔就是注意力不夠，而注意力不夠正是當沖唯一會致命的地方。'
      });
    }
  }
  return out;
}

export function breaksOn(dateISO) {
  const out = [];
  const day = state.trades.filter(t => t.trade_date === dateISO);
  const hold = activeRule('no_day_trade');
  const hedge = activeRule('opt_only_hedge');
  const cap = activeRule('day_max_amount');
  const one = activeRule('day_one_at_a_time');
  const lossDay = activeRule('no_open_after_loss');
  const cool = activeRule('cooldown_after_close');
  if ((lossDay || cool) && day.length) {
    const list = [ ...day ].sort((a, b) => String(a.created_at) < String(b.created_at) ? -1 : 1);
    let acc = 0, lastAt = null;
    const lossHits = [], coolHits = [];
    const mins = cool ? isNum(cool.amount) && num(cool.amount) > 0 ? num(cool.amount) : 60 : 60;
    for (const t of list) {
      const open = isOpening(t);
      if (open && lossDay && dateISO >= lossDay.started_on && acc < -1e-6) lossHits.push({
        t: t,
        acc: acc
      });
      if (open && cool && dateISO >= cool.started_on && lastAt) {
        const gap = (Date.parse(t.created_at) - Date.parse(lastAt)) / 6e4;
        if (gap >= 0 && gap < mins) coolHits.push({
          t: t,
          gap: gap
        });
      }
      if (isNum(t.realized_pl)) {
        acc += num(t.realized_pl) * (t.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1);
        lastAt = t.created_at;
      }
    }
    if (lossHits.length) {
      out.push({
        kind: 'no_open_after_loss',
        text: `虧損之後又開新倉 ${lossHits.length} 筆`,
        detail: lossHits.map(({t: t, acc: a}) => `${tradeLabel(t)}（當時已實現 ${fmt(a)}）`).join('、')
      });
    }
    if (coolHits.length) {
      out.push({
        kind: 'cooldown_after_close',
        text: `平倉後不滿 ${fmt(mins)} 分鐘就開新倉 ${coolHits.length} 筆`,
        detail: coolHits.map(({t: t, gap: gap}) => `${tradeLabel(t)}（隔 ${fmt(gap)} 分鐘）`).join('、')
      });
    }
  }
  if (hold && dateISO >= hold.started_on) {
    const flagged = day.filter(t => t.is_day_trade && !dayExempt(t));
    const byKey = new Map;
    for (const t of day) {
      if (t.is_day_trade || isRoll(t) || dayExempt(t)) continue;
      const k = tradeKey(t);
      const e = byKey.get(k) || {
        t: t,
        buy: 0,
        sell: 0
      };
      if (t.side === 'buy') e.buy += num(t.quantity); else e.sell += num(t.quantity);
      byKey.set(k, e);
    }
    const pairs = [ ...byKey.values() ].filter(e => e.buy > 0 && e.sell > 0);
    if (flagged.length || pairs.length) {
      const names = new Set([ ...flagged.map(tradeLabel), ...pairs.map(e => tradeLabel(e.t)) ]);
      const how = [ flagged.length ? `勾了當沖 ${flagged.length} 筆` : '', pairs.length ? `同一天一買一賣 ${pairs.length} 檔` : '' ].filter(Boolean).join('、');
      out.push({
        kind: 'no_day_trade',
        text: `當沖 ${names.size} 檔（${how}）`,
        detail: [ ...names ].join('、')
      });
    }
  }
  if (hedge && dateISO >= hedge.started_on) {
    const opts = day.filter(t => t.market === 'option').sort((a, b) => String(a.created_at) < String(b.created_at) ? -1 : 1);
    const bad = [];
    for (const t of opts) {
      const open = openingLots(t);
      if (open <= 1e-9) continue;
      if (isSellPut(t)) bad.push({
        t: t,
        reason: '賣方賣權沒有解 ban'
      }); else if (isBuyCall(t)) {
        const v = buyCallBreak(t, hedge, t.created_at, open);
        if (v) bad.push({
          t: t,
          reason: v.reason
        });
      }
    }
    if (bad.length) {
      const prem = bad.reduce((a, x) => a + optPremium(x.t), 0);
      out.push({
        kind: 'opt_only_hedge',
        text: `選擇權違規 ${bad.length} 筆，權利金合計 ${fmt(prem)} 元`,
        detail: bad.map(({t: t, reason: reason}) => `${t.side === 'buy' ? '買進' : '賣出'}${cpLabel(t.opt_cp)} ${fmt(t.quantity)} 口 @ ${fmtMax(t.price, 2)}（${reason}）`).join('、')
      });
    }
  }
  if (cap && isNum(cap.amount) && dateISO >= cap.started_on) {
    const bad = day.filter(t => t.is_day_trade && t.market === 'tw' && num(t.quantity) * num(t.price) > num(cap.amount));
    if (bad.length) {
      out.push({
        kind: 'day_max_amount',
        text: `當沖單檔超過 ${fmt(cap.amount)} 元共 ${bad.length} 筆`,
        detail: bad.map(t => `${resolveTwSymbol(t.symbol)} ${TW_STOCKS[resolveTwSymbol(t.symbol)] || ''} ${fmt(num(t.quantity) * num(t.price))}`).join('、')
      });
    }
  }
  if (one && dateISO >= one.started_on) {
    const list = day.filter(t => t.is_day_trade && t.market === 'tw').sort((a, b) => String(a.created_at) < String(b.created_at) ? -1 : 1);
    const net = new Map;
    const hit = new Set;
    for (const t of list) {
      const k = resolveTwSymbol(t.symbol);
      const others = [ ...net ].filter(([kk, v]) => kk !== k && Math.abs(v) > 1e-9).map(([kk]) => kk);
      if (!net.has(k) && others.length) others.forEach(o => hit.add(`${o} → ${k}`));
      net.set(k, num(net.get(k)) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
    }
    if (hit.size) {
      out.push({
        kind: 'day_one_at_a_time',
        text: `同時開了不只一檔當沖 ${hit.size} 次`,
        detail: [ ...hit ].join('、')
      });
    }
  }
  const putOnly = activeRule('opt_put_only');
  if (putOnly && dateISO >= putOnly.started_on) {
    const bad = day.filter(t => t.market === 'option' && openingLots(t) > 1e-9 && !isBuyPut(t));
    if (bad.length) {
      out.push({
        kind: 'opt_put_only',
        text: `不是買 put 的選擇權 ${bad.length} 筆，權利金合計 ${fmt(bad.reduce((a, t) => a + optPremium(t), 0))} 元`,
        detail: bad.map(t => `${optAction(t)} ${fmt(t.quantity)} 口 @ ${fmtMax(t.price, 2)}`).join('、')
      });
    }
  }
  const crash = activeRule('opt_crash_call');
  if (crash && dateISO >= crash.started_on) out.push(...crashCallAudit(day, dateISO, crash));
  const budgetRule = activeRule('opt_budget');
  if (budgetRule && dateISO >= budgetRule.started_on) out.push(...crashCallAudit(day, dateISO, budgetRule));
  const revRule = activeRule('opt_reversal');
  if (revRule && dateISO >= revRule.started_on) out.push(...reversalAudit(day, dateISO, revRule));
  const offRule = activeRule('off_list_cap');
  if (offRule && dateISO >= offRule.started_on && dateISO === todayISO()) {
    const le = listExposure(dateISO);
    const cap = offCap(offRule);
    if (le && le.share > cap + 1e-9) {
      const offs = le.rows.filter(r => r.where === 'off').sort((a, b) => b.v - a.v);
      out.push({
        kind: 'off_list_cap',
        text: `名單外部位佔總曝險 ${pct1(le.share)}，上限 ${pct1(cap)}（${le.rot.period} 那一期的名單）`,
        detail: offs.map(r => `${r.label} ${fmt(r.v)}${r.est ? '（估計）' : ''}`).join('、')
      });
    }
  }
  if (activeRule('week_loss_pause')) {
    const bad = day.filter(t => t.created_at && !isNum(t.realized_pl) && isOpening(t) && weekPause(Date.parse(t.created_at)));
    if (bad.length) {
      out.push({
        kind: 'week_loss_pause',
        text: `當週停損的停止期內開新倉 ${bad.length} 筆`,
        detail: bad.map(tradeLabel).join('、')
      });
    }
  }
  const addLose = activeRule('no_add_losing');
  if (addLose && dateISO >= addLose.started_on) {
    const tol = isNum(addLose.amount) && num(addLose.amount) > 0 ? num(addLose.amount) / 100 : 0;
    const bad = [];
    for (const x of day) {
      if (isRoll(x) || !isNum(x.prev_cost) || !isNum(x.prev_shares)) continue;
      const dir = num(x.prev_shares) > 0 ? 1 : num(x.prev_shares) < 0 ? -1 : 0;
      if (!dir || (x.side === 'buy' ? 1 : -1) !== dir) continue;
      const down = addLosingPct(x, x.prev_cost, dir);
      if (down === null || down <= tol + 1e-9) continue;
      bad.push({
        x: x,
        down: down
      });
    }
    if (bad.length) {
      out.push({
        kind: 'no_add_losing',
        text: `賠錢加碼 ${bad.length} 筆`,
        detail: bad.map(({x: x, down: down}) => `${tradeLabel(x)} 均價 ${fmtMax(x.prev_cost, 2)} → 加碼 ${fmt(x.quantity)} @ ${fmtMax(x.price, 2)}（差 ${fmt(down * 100)}%）`).join('、')
      });
    }
  }
  return out;
}
