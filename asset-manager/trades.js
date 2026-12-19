import { btrimEq, fail, fmtMax, isNum, norm, num, round2, sameSymbol, sb, state, sum, toast, todayISO } from './core.js';

import { refresh, refreshUsOptions } from './data.js';

import { OPT_SIZE, USOPT_SIZE, WAR_UNITS, fmtQty, futDisplayName, usOptDeltaFrom } from './instruments.js';

import { checkRules, dayNet, spreadClears } from './rules.js';

import { TW_STOCKS, indexProduct, tradeKey } from './symbols.js';

function dayTradeKeys(trades) {
  return new Set(trades.filter(t => t.is_day_trade).map(tradeKey));
}

const TAX = {
  stock: .003,
  stockDay: .0015,
  warrant: .001,
  futures: 2e-5,
  option: .001
};

export const DEFAULT_FEES = {
  fee_stock_rate: .001425,
  fee_stock_disc: .3,
  fee_min: 20,
  fee_warrant_disc: 1,
  fee_fut_per_lot: 30,
  fee_opt_per_lot: 25,
  fee_us_rate: .001,
  fee_us_min: 0,
  fee_usopt_per_lot: 5
};

export const feeCfg = k => {
  const v = state.settings[k];
  return isNum(v) ? num(v) : DEFAULT_FEES[k];
};

export function tradeCost(t, isDay) {
  const qty = num(t.quantity), px = num(t.price);
  if (!(qty > 0) || !(px > 0)) return {
    fee: 0,
    tax: 0,
    total: 0,
    ccy: 'TWD'
  };
  if (t.market === 'tw') {
    const amount = qty * px;
    const fee = Math.max(feeCfg('fee_min'), amount * feeCfg('fee_stock_rate') * feeCfg('fee_stock_disc'));
    const tax = t.side === 'sell' ? amount * (isDay ? TAX.stockDay : TAX.stock) : 0;
    return {
      fee: fee,
      tax: tax,
      total: fee + tax,
      ccy: 'TWD'
    };
  }
  if (t.market === 'warrant') {
    const amount = qty * WAR_UNITS * px;
    const fee = Math.max(feeCfg('fee_min'), amount * feeCfg('fee_stock_rate') * feeCfg('fee_warrant_disc'));
    const tax = t.side === 'sell' ? amount * TAX.warrant : 0;
    return {
      fee: fee,
      tax: tax,
      total: fee + tax,
      ccy: 'TWD'
    };
  }
  if (t.market === 'futures') {
    const notional = qty * px * num(t.fut_size);
    const fee = qty * feeCfg('fee_fut_per_lot');
    const tax = notional * TAX.futures;
    return {
      fee: fee,
      tax: tax,
      total: fee + tax,
      ccy: 'TWD'
    };
  }
  if (t.market === 'option') {
    const premium = qty * px * OPT_SIZE;
    const fee = qty * feeCfg('fee_opt_per_lot');
    const tax = premium * TAX.option;
    return {
      fee: fee,
      tax: tax,
      total: fee + tax,
      ccy: 'TWD'
    };
  }
  if (t.market === 'usopt') {
    const fee = qty * feeCfg('fee_usopt_per_lot');
    return {
      fee: fee,
      tax: 0,
      total: fee,
      ccy: 'USD'
    };
  }
  if (t.market === 'us') {
    const amount = qty * px;
    const rate = feeCfg('fee_us_rate');
    const fee = rate > 0 ? Math.max(feeCfg('fee_us_min'), amount * rate) : 0;
    return {
      fee: fee,
      tax: 0,
      total: fee,
      ccy: 'USD'
    };
  }
  return {
    fee: 0,
    tax: 0,
    total: 0,
    ccy: 'TWD'
  };
}

const costTwd = (t, isDay) => {
  const c = tradeCost(t, isDay);
  return c.total * (c.ccy === 'USD' ? num(state.settings.usd_twd) : 1);
};

const realizedTwd = t => isNum(t.realized_pl) ? num(t.realized_pl) * (t.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1) : null;

const dayMult = t => t.market === 'futures' ? num(t.fut_size) : t.market === 'option' ? OPT_SIZE : t.market === 'usopt' ? USOPT_SIZE : t.market === 'warrant' ? WAR_UNITS : 1;

function matchDayTrades(trades, extra) {
  const byKey = new Map;
  const push = t => {
    const k = tradeKey(t);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(t);
  };
  for (const t of trades) if (t.is_day_trade) push(t);
  if (extra) push(extra);
  const perTrade = new Map;
  const openLeft = new Map;
  const openDay = [];
  for (const [k, list] of byKey) {
    list.sort((a, b) => {
      const x = String(a.created_at ?? '￿'), y = String(b.created_at ?? '￿');
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const queue = [];
    for (const t of list) {
      let left = num(t.quantity);
      const mult = dayMult(t);
      let pl = 0, matched = 0, basis = 0;
      while (left > 1e-9 && queue.length && queue[0].side !== t.side) {
        const head = queue[0];
        const take = Math.min(left, head.qty);
        const per = t.side === 'sell' ? num(t.price) - head.price : head.price - num(t.price);
        pl += per * take * mult;
        basis += head.price * take;
        matched += take;
        head.qty -= take;
        left -= take;
        if (head.qty <= 1e-9) queue.shift();
      }
      if (matched > 0) {
        perTrade.set(t.id ?? '__new__', {
          pl: pl,
          qty: matched,
          openAvg: basis / matched,
          ccy: t.market === 'us' || t.market === 'usopt' ? 'USD' : 'TWD'
        });
      }
      if (left > 1e-9) queue.push({
        side: t.side,
        qty: left,
        price: num(t.price)
      });
    }
    openLeft.set(k, sum(queue, x => x.qty));
    if (queue.length) {
      const first = list[0];
      openDay.push({
        date: first.trade_date,
        market: first.market,
        label: first.market === 'option' ? `TXO ${first.opt_expiry} ${num(first.opt_strike)} ${first.opt_cp === 'put' ? '賣權' : '買權'}` : first.market === 'usopt' ? `${norm(first.symbol)} ${first.opt_expiry} ${num(first.opt_strike)} ${first.opt_cp === 'put' ? 'Put' : 'Call'}` : `${norm(first.symbol)}${first.name ? ' ' + first.name : ''}${first.market === 'futures' ? `（${first.fut_kind === 'stock' ? '個股期' : '指數期'}）` : ''}`,
        side: queue[0].side,
        qty: sum(queue, x => x.qty)
      });
    }
  }
  return {
    perTrade: perTrade,
    openLeft: openLeft,
    openDay: openDay
  };
}

const posKey = t => tradeKey(t).split('|').slice(1).join('|');

function bizDays(fromISO, toISO) {
  const d = new Date(fromISO + 'T00:00:00'), end = new Date(toISO + 'T00:00:00');
  if (!(d < end)) return 0;
  let n = 0;
  while (d < end) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}

export function holdingDays(trades) {
  const byKey = new Map;
  for (const t of trades) {
    if (t.is_day_trade) continue;
    if (String(t.note || '').startsWith('轉倉')) continue;
    const k = posKey(t);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(t);
  }
  const held = new Map;
  for (const [, list] of byKey) {
    list.sort((a, b) => {
      if (a.trade_date !== b.trade_date) return a.trade_date < b.trade_date ? -1 : 1;
      const x = String(a.created_at ?? ''), y = String(b.created_at ?? '');
      return x < y ? -1 : x > y ? 1 : 0;
    });
    const queue = [];
    for (const t of list) {
      let left = num(t.quantity), maxDays = null;
      while (left > 1e-9 && queue.length && queue[0].side !== t.side) {
        const head = queue[0];
        const take = Math.min(left, head.qty);
        const d = bizDays(head.date, t.trade_date);
        maxDays = maxDays === null ? d : Math.max(maxDays, d);
        head.qty -= take;
        left -= take;
        if (head.qty <= 1e-9) queue.shift();
      }
      if (maxDays !== null && t.id) held.set(t.id, maxDays);
      if (left > 1e-9) queue.push({
        side: t.side,
        qty: left,
        date: t.trade_date
      });
    }
  }
  return held;
}

export const tradeCategory = (t, held) => String(t.note || '').startsWith('轉倉') ? 'roll' : t.is_day_trade ? 'day' : held && held.get(t.id) === 1 ? 'overnight' : 'swing';

export const CAT_LABEL = {
  day: '當沖',
  overnight: '隔日衝',
  swing: '波段',
  roll: '轉倉'
};

export const CAT_ORDER = [ 'day', 'overnight', 'swing', 'roll' ];

export const MKT_GROUP = {
  tw: 'cash',
  us: 'cash',
  futures: 'fut',
  option: 'opt',
  usopt: 'opt',
  warrant: 'war'
};

export const GRP_LABEL = {
  cash: '現貨',
  fut: '期貨',
  opt: '選擇權',
  war: '權證'
};

export const GRP_ORDER = [ 'cash', 'fut', 'opt', 'war' ];

export const groupOf = t => MKT_GROUP[t.market] || 'cash';

export function tradeNet(t, rs) {
  const c = costTwd(t, !!t.is_day_trade);
  const m = t.is_day_trade ? rs.perTrade.get(t.id) : null;
  const r = m ? m.pl * (m.ccy === 'USD' ? num(state.settings.usd_twd) : 1) : realizedTwd(t);
  return {
    net: (r ?? 0) - c,
    cost: c,
    matched: m
  };
}

const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function rangePreset(key) {
  const now = new Date(todayISO() + 'T00:00:00');
  const y = now.getFullYear(), m = now.getMonth();
  if (key === 'ytd') return {
    from: `${y}-01-01`,
    to: null
  };
  if (key === 'mtd') return {
    from: iso(new Date(y, m, 1)),
    to: null
  };
  if (key === 'prev') return {
    from: iso(new Date(y, m - 1, 1)),
    to: iso(new Date(y, m, 0))
  };
  if (key === 'd90') return {
    from: iso(new Date(now.getTime() - 89 * 864e5)),
    to: null
  };
  return {
    from: null,
    to: null
  };
}

export const RANGE_LABEL = {
  all: '全部',
  ytd: '今年',
  mtd: '本月',
  prev: '上月',
  d90: '90天'
};

export const RANGE_ORDER = [ 'all', 'ytd', 'mtd', 'prev', 'd90' ];

export const inRange = (t, r) => (!r || !r.from || t.trade_date >= r.from) && (!r || !r.to || t.trade_date <= r.to);

export function realizedSummary(range) {
  const {perTrade: perTrade, openLeft: openLeft, openDay: openDay} = matchDayTrades(state.trades);
  const held = holdingDays(state.trades);
  const byDate = new Map;
  const add = (d, v) => byDate.set(d, (byDate.get(d) || 0) + v);
  const twd = (v, ccy) => v * (ccy === 'USD' ? num(state.settings.usd_twd) : 1);
  let gross = 0, closes = 0, cost = 0;
  const cell = new Map;
  const key = (cat, grp) => `${cat}|${grp}`;
  const bump = (cat, grp, f) => {
    const k = key(cat, grp);
    if (!cell.has(k)) cell.set(k, {
      cat: cat,
      grp: grp,
      net: 0,
      gross: 0,
      cost: 0,
      closes: 0,
      trades: 0
    });
    f(cell.get(k));
  };
  for (const t of state.trades) {
    if (!inRange(t, range)) continue;
    const cat = tradeCategory(t, held), grp = groupOf(t);
    let v = null;
    if (t.is_day_trade) {
      const m = perTrade.get(t.id);
      if (m) v = twd(m.pl, m.ccy);
    } else {
      v = realizedTwd(t);
    }
    if (v !== null) {
      closes += 1;
      gross += v;
      bump(cat, grp, x => {
        x.net += v;
        x.gross += v;
        x.closes += 1;
      });
      add(t.trade_date, v);
    }
    const c = costTwd(t, !!t.is_day_trade);
    cost += c;
    add(t.trade_date, -c);
    bump(cat, grp, x => {
      x.net -= c;
      x.cost += c;
      x.trades += 1;
    });
  }
  const cells = [ ...cell.values() ];
  const cats = CAT_ORDER.filter(c => cells.some(x => x.cat === c));
  const grps = GRP_ORDER.filter(g => cells.some(x => x.grp === g));
  const at = (cat, grp) => cell.get(key(cat, grp)) || null;
  const rowOf = cat => cells.filter(x => x.cat === cat).reduce((a, x) => ({
    net: a.net + x.net,
    cost: a.cost + x.cost,
    closes: a.closes + x.closes,
    trades: a.trades + x.trades
  }), {
    net: 0,
    cost: 0,
    closes: 0,
    trades: 0
  });
  const colOf = grp => cells.filter(x => x.grp === grp).reduce((a, x) => ({
    net: a.net + x.net,
    cost: a.cost + x.cost,
    closes: a.closes + x.closes,
    trades: a.trades + x.trades
  }), {
    net: 0,
    cost: 0,
    closes: 0,
    trades: 0
  });
  const dates = [ ...byDate.keys() ].sort();
  let cum = 0;
  const series = dates.map(d => {
    cum += byDate.get(d);
    return {
      date: d,
      daily: byDate.get(d),
      cum: cum
    };
  });
  return {
    gross: gross,
    cost: cost,
    total: gross - cost,
    closes: closes,
    series: series,
    day: rowOf('day').net,
    overnight: rowOf('overnight').net,
    swing: rowOf('swing').net,
    roll: rowOf('roll').net,
    cats: cats,
    grps: grps,
    at: at,
    rowOf: rowOf,
    colOf: colOf,
    cells: cells,
    held: held,
    range: range || null,
    dayKeys: dayTradeKeys(state.trades),
    perTrade: perTrade,
    openLeft: openLeft,
    openDay: (openDay || []).filter(o => inRange({
      trade_date: o.date
    }, range))
  };
}

export const MARKET_LABEL = {
  tw: '台股',
  futures: '期貨',
  us: '複委託'
};

export const TRADE_KINDS = {
  tw: {
    label: '台股',
    market: 'tw'
  },
  fut_index: {
    label: '指數期貨',
    market: 'futures',
    fut_kind: 'index'
  },
  fut_stock: {
    label: '個股期貨',
    market: 'futures',
    fut_kind: 'stock'
  },
  option: {
    label: '台指選擇權',
    market: 'option'
  },
  warrant: {
    label: '權證',
    market: 'warrant'
  },
  us: {
    label: '複委託',
    market: 'us'
  },
  usopt: {
    label: '美股選擇權',
    market: 'usopt'
  }
};

export const tradeKindOf = t => t.market === 'futures' ? t.fut_kind === 'stock' ? 'fut_stock' : 'fut_index' : t.market;

function findPosition(t) {
  if (t.market === 'warrant') return state.warrants.find(w => norm(w.code) === norm(t.symbol));
  if (t.market === 'option') {
    return state.options.find(o => btrimEq(o.expiry, t.opt_expiry) && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp);
  }
  if (t.market === 'tw') return state.stocks.find(s => sameSymbol(s.symbol, t.symbol));
  if (t.market === 'us') return state.us.find(s => sameSymbol(s.symbol, t.symbol));
  if (t.market === 'usopt') return (state.usOpts || []).find(o => usOptMatch(o, t));
  const kind = t.fut_kind || 'index';
  return state.futures.find(f => (f.kind || 'index') === kind && sameSymbol(f.symbol, t.symbol) && (kind === 'index' || num(f.size) === num(t.fut_size)));
}

const usOptMatch = (o, t) => sameSymbol(o.symbol, t.symbol) && btrimEq(o.expiry, t.opt_expiry) && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp;

function newPositionRow(t) {
  if (t.market === 'usopt') {
    const s = isNum(t.opt_fwd) && num(t.opt_fwd) > 0 ? num(t.opt_fwd) : null;
    return {
      symbol: norm(t.symbol),
      expiry: String(t.opt_expiry).trim(),
      strike: num(t.opt_strike),
      cp: t.opt_cp,
      size: USOPT_SIZE,
      price_usd: num(t.price),
      underlying_px: s,
      delta: s ? usOptDeltaFrom(s, t.opt_strike, t.price, t.opt_cp) : null
    };
  }
  if (t.market === 'warrant') return {
    code: norm(t.symbol),
    name: t.name || null,
    price: num(t.price)
  };
  if (t.market === 'option') {
    return {
      contract: 'TXO',
      expiry: String(t.opt_expiry).trim(),
      strike: num(t.opt_strike),
      cp: t.opt_cp,
      size: OPT_SIZE,
      price: num(t.price)
    };
  }
  if (t.market === 'futures') {
    const kind = t.fut_kind || 'index';
    const size = kind === 'stock' ? num(t.fut_size) || 2e3 : indexProduct(t.symbol)?.size ?? 200;
    return {
      kind: kind,
      symbol: kind === 'stock' ? norm(t.symbol) : norm(t.symbol),
      size: size,
      contract: futDisplayName(kind, t.symbol, size),
      price: num(t.price)
    };
  }
  if (t.market === 'us') return {
    symbol: norm(t.symbol),
    name: t.name || null,
    price_usd: num(t.price),
    cost_usd: null
  };
  return {
    symbol: norm(t.symbol),
    name: t.name || TW_STOCKS[norm(t.symbol)] || null,
    price: num(t.price),
    cost: null
  };
}

function projectDayTrade(t) {
  const qty = num(t.quantity);
  if (!(qty > 0)) return {
    error: '數量必須大於 0'
  };
  const hypothetical = {
    ...t,
    id: '__new__',
    created_at: '￿'
  };
  const {perTrade: perTrade, openLeft: openLeft} = matchDayTrades(state.trades, hypothetical);
  const m = perTrade.get('__new__');
  return {
    table: null,
    pos: null,
    after: null,
    prevShares: null,
    prevCost: null,
    dayTrade: true,
    matched: m ? m.qty : 0,
    openAvg: m ? m.openAvg : null,
    openQty: openLeft.get(tradeKey(t)) ?? 0,
    realized: m ? m.pl : null,
    realizedCcy: t.market === 'us' || t.market === 'usopt' ? 'USD' : 'TWD'
  };
}

export function projectTrade(t, opts = {}) {
  if (t.is_day_trade && !opts.reverse) return projectDayTrade(t);
  const qty = num(t.quantity);
  if (!(qty > 0)) return {
    error: '數量必須大於 0'
  };
  if (t.market === 'option') {
    if (!String(t.opt_expiry ?? '').trim() || !(num(t.opt_strike) > 0)) {
      return {
        error: '請選擇到期與履約價'
      };
    }
  } else if (t.market === 'usopt') {
    if (!String(t.symbol ?? '').trim()) return {
      error: '請輸入標的代號'
    };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(t.opt_expiry ?? '').trim()) || !(num(t.opt_strike) > 0)) {
      return {
        error: '請填到期日與履約價'
      };
    }
  } else if (!String(t.symbol ?? '').trim()) {
    return {
      error: '請輸入代號或商品'
    };
  }
  const dir = t.side === 'buy' ? 1 : -1;
  const pos = findPosition(t);
  if (t.market === 'option' || t.market === 'usopt') {
    const isUsOpt = t.market === 'usopt';
    const ck = isUsOpt ? 'cost_usd' : 'cost', pk = isUsOpt ? 'price_usd' : 'price';
    const mult = isUsOpt ? USOPT_SIZE : OPT_SIZE;
    const prevNet = pos ? pos.side === 'short' ? -num(pos.lots) : num(pos.lots) : 0;
    const net = prevNet + dir * qty;
    const base = pos || newPositionRow(t);
    const prevCost = pos && isNum(pos[ck]) ? num(pos[ck]) : null;
    let newCost = prevCost;
    if (!opts.reverse && net !== 0) {
      if (prevNet === 0 || Math.sign(net) !== Math.sign(prevNet)) newCost = num(t.price); else if (Math.abs(net) > Math.abs(prevNet)) {
        const basis = prevCost ?? num(base[pk]);
        newCost = (Math.abs(prevNet) * basis + qty * num(t.price)) / Math.abs(net);
      }
    }
    const after = net === 0 ? null : {
      ...base,
      side: net > 0 ? 'long' : 'short',
      lots: Math.abs(net),
      [pk]: opts.reverse ? num(base[pk]) : num(t.price),
      [ck]: opts.reverse ? prevCost : newCost
    };
    if (after && isUsOpt && !opts.reverse && isNum(t.opt_fwd) && num(t.opt_fwd) > 0) {
      after.underlying_px = num(t.opt_fwd);
      after.delta = usOptDeltaFrom(t.opt_fwd, after.strike, t.price, after.cp);
    }
    let realized = null;
    if (!opts.reverse && prevNet !== 0 && Math.sign(dir) !== Math.sign(prevNet) && isNum(prevCost)) {
      const closed = Math.min(qty, Math.abs(prevNet));
      const perUnit = prevNet > 0 ? num(t.price) - prevCost : prevCost - num(t.price);
      realized = perUnit * closed * mult;
    }
    return {
      table: isUsOpt ? 'us_options' : 'options',
      pos: pos,
      prevShares: prevNet,
      prevCost: prevCost,
      after: after,
      prevNet: prevNet,
      net: net,
      newCost: net === 0 ? null : newCost,
      realized: realized,
      realizedCcy: isUsOpt ? 'USD' : 'TWD'
    };
  }
  if (t.market === 'futures') {
    const prevNet = pos ? pos.side === 'short' ? -num(pos.lots) : num(pos.lots) : 0;
    const net = prevNet + dir * qty;
    const base = pos || newPositionRow(t);
    const prevCost = pos && isNum(pos.cost) ? num(pos.cost) : null;
    let newCost = prevCost;
    if (!opts.reverse && net !== 0) {
      if (prevNet === 0 || Math.sign(net) !== Math.sign(prevNet)) {
        newCost = num(t.price);
      } else if (Math.abs(net) > Math.abs(prevNet)) {
        const basis = prevCost ?? num(base.price);
        newCost = (Math.abs(prevNet) * basis + qty * num(t.price)) / Math.abs(net);
      }
    }
    const after = net === 0 ? null : {
      ...base,
      side: net > 0 ? 'long' : 'short',
      lots: Math.abs(net),
      price: opts.reverse ? num(base.price) : num(t.price),
      cost: opts.reverse ? prevCost : newCost
    };
    let realized = null;
    if (!opts.reverse && prevNet !== 0 && Math.sign(dir) !== Math.sign(prevNet) && isNum(prevCost)) {
      const closed = Math.min(qty, Math.abs(prevNet));
      const perUnit = prevNet > 0 ? num(t.price) - prevCost : prevCost - num(t.price);
      realized = perUnit * closed * num(base.size);
    }
    return {
      table: 'futures',
      pos: pos,
      prevShares: prevNet,
      prevCost: prevCost,
      after: after,
      prevNet: prevNet,
      net: net,
      newCost: net === 0 ? null : newCost,
      realized: realized,
      realizedCcy: 'TWD'
    };
  }
  const isWar = t.market === 'warrant';
  const isUs = t.market === 'us';
  const priceKey = isUs ? 'price_usd' : 'price';
  const costKey = isUs ? 'cost_usd' : 'cost';
  const sharesKey = isWar ? 'lots' : 'shares';
  const prevShares = pos ? num(pos[sharesKey]) : 0;
  const prevCost = pos && isNum(pos[costKey]) ? num(pos[costKey]) : null;
  const newShares = prevShares + dir * qty;
  if (newShares < -1e-9) return {
    error: `賣出 ${fmtQty(t.market, qty)} 超過目前持有 ${fmtQty(t.market, prevShares)}`
  };
  let newCost = prevCost;
  if (dir > 0 && !opts.reverse) {
    const basis = prevCost ?? (pos ? num(pos[priceKey]) : num(t.price));
    newCost = (prevShares * basis + qty * num(t.price)) / newShares;
  }
  const gone = newShares <= 1e-9;
  const base = pos || newPositionRow(t);
  const after = gone ? null : {
    ...base,
    [sharesKey]: newShares,
    [priceKey]: opts.reverse ? num(base[priceKey]) : num(t.price),
    [costKey]: newCost
  };
  if (after && !after.name && t.name) after.name = t.name;
  let realized = null;
  if (!opts.reverse && dir < 0 && prevShares > 0 && isNum(prevCost)) {
    realized = (num(t.price) - prevCost) * Math.min(qty, prevShares);
  }
  if (isWar && isNum(realized)) realized *= WAR_UNITS;
  return {
    table: isWar ? 'warrants' : isUs ? 'us_stocks' : 'stocks',
    pos: pos,
    prevShares: prevShares,
    prevCost: prevCost,
    after: after,
    newShares: newShares,
    newCost: gone ? null : newCost,
    realized: realized,
    realizedCcy: isUs ? 'USD' : 'TWD'
  };
}

function restoreProjection(t) {
  const pos = findPosition(t);
  const prev = num(t.prev_shares);
  if (t.market === 'option' || t.market === 'usopt') {
    const after = prev === 0 ? null : {
      ...pos || newPositionRow(t),
      side: prev > 0 ? 'long' : 'short',
      lots: Math.abs(prev),
      [t.market === 'usopt' ? 'cost_usd' : 'cost']: isNum(t.prev_cost) ? num(t.prev_cost) : null
    };
    return {
      table: t.market === 'usopt' ? 'us_options' : 'options',
      pos: pos,
      after: after
    };
  }
  if (t.market === 'futures') {
    const after = prev === 0 ? null : {
      ...pos || newPositionRow(t),
      side: prev > 0 ? 'long' : 'short',
      lots: Math.abs(prev),
      cost: isNum(t.prev_cost) ? num(t.prev_cost) : null
    };
    return {
      table: 'futures',
      pos: pos,
      after: after
    };
  }
  const isWar = t.market === 'warrant';
  const isUs = t.market === 'us';
  const costKey = isUs ? 'cost_usd' : 'cost';
  const sharesKey = isWar ? 'lots' : 'shares';
  const after = prev <= 1e-9 ? null : {
    ...pos || newPositionRow(t),
    [sharesKey]: prev,
    [costKey]: isNum(t.prev_cost) ? num(t.prev_cost) : null
  };
  return {
    table: isWar ? 'warrants' : isUs ? 'us_stocks' : 'stocks',
    pos: pos,
    after: after
  };
}

function changed(pos, after) {
  if (!pos) return true;
  return Object.keys(after).some(k => {
    if ([ 'id', 'user_id', 'created_at', 'updated_at' ].includes(k)) return false;
    const a = after[k], b = pos[k];
    if (a === null || a === undefined) return !(b === null || b === undefined);
    if (typeof a === 'number' || isNum(a) && isNum(b)) return Math.abs(num(a) - num(b)) > 1e-9;
    return String(a) !== String(b ?? '');
  });
}

async function writePosition({table: table, pos: pos, after: after}) {
  if (!table) return false;
  if (after) {
    if (!changed(pos, after)) return false;
    const payload = {
      ...after,
      user_id: state.user.id
    };
    if (pos) payload.id = pos.id;
    delete payload.created_at;
    delete payload.updated_at;
    const {error: error} = await sb.from(table).upsert(payload);
    if (error) throw error;
    return true;
  }
  if (pos) {
    const {error: error} = await sb.from(table).delete().eq('id', pos.id);
    if (error) throw error;
    return true;
  }
  return false;
}

export async function saveTrade(v) {
  const proj = projectTrade(v);
  if (proj.error) return toast(proj.error, 3500);
  const breaks = checkRules(v);
  const clearFrom = spreadClears(v);
  if (breaks.length) {
    const NL = String.fromCharCode(10);
    const msg = breaks.map((x, i) => `${i + 1}. ${x.text}${NL}   ${x.why}`).join(NL + NL);
    if (!confirm(`這筆會違反你自己定的規則：${NL}${NL}${msg}${NL}${NL}還是要記錄嗎？`)) return;
  }
  try {
    await writePosition(proj);
    const {error: error} = await sb.from('trades').insert({
      user_id: state.user.id,
      market: v.market,
      fut_kind: v.fut_kind ?? null,
      fut_size: v.fut_size ?? null,
      opt_expiry: v.opt_expiry ?? null,
      opt_strike: v.opt_strike ?? null,
      opt_cp: v.opt_cp ?? null,
      opt_fwd: v.opt_fwd ?? null,
      war_code: v.market === 'warrant' ? v.symbol : null,
      is_day_trade: !!v.is_day_trade,
      side: v.side,
      trade_date: v.trade_date,
      symbol: v.symbol,
      name: v.name,
      quantity: v.quantity,
      price: v.price,
      note: v.note,
      prev_shares: proj.prevShares,
      prev_cost: proj.prevCost,
      realized_pl: isNum(proj.realized) ? round2(proj.realized) : null,
      realized_ccy: isNum(proj.realized) ? proj.realizedCcy : null
    });
    if (error) throw error;
    if (breaks.length) {
      await sb.from('rule_breaks').insert(breaks.map(x => ({
        user_id: state.user.id,
        break_date: v.trade_date,
        kind: x.kind,
        detail: x.text
      })));
    }
    if (clearFrom) {
      await sb.from('rule_breaks').delete().eq('user_id', state.user.id).eq('break_date', v.trade_date).eq('kind', 'opt_budget').like('detail', '這一筆權利金%').gte('created_at', clearFrom);
    }
    if (v.market === 'usopt') await refreshUsOptions();
    await refresh(breaks.length ? '已記錄，但違反了 ' + breaks.length + ' 條規則' : '交易已記錄，部位已更新');
  } catch (e) {
    fail(e);
  }
}

const tradeLabel = t => `${t.trade_date} ${t.side === 'buy' ? '買' : '賣'} ${t.symbol} ${t.name || ''} ${fmtQty(t.market, t.quantity)} @ ${fmtMax(t.price, 2)}`;

export async function deleteTrade(id) {
  const t = state.trades.find(x => x.id === id);
  if (!t) return;
  if (!confirm(`刪除這筆交易並還原部位？\n${tradeLabel(t)}`)) return;
  if (t.is_day_trade) {
    const {error: error} = await sb.from('trades').delete().eq('id', id);
    if (error) return fail(error);
    return refresh('已刪除當沖紀錄');
  }
  const latest = state.trades.find(x => {
    if (x.market !== t.market) return false;
    if (t.market === 'option') {
      return btrimEq(x.opt_expiry, t.opt_expiry) && num(x.opt_strike) === num(t.opt_strike) && x.opt_cp === t.opt_cp;
    }
    if (t.market === 'usopt') {
      return sameSymbol(x.symbol, t.symbol) && btrimEq(x.opt_expiry, t.opt_expiry) && num(x.opt_strike) === num(t.opt_strike) && x.opt_cp === t.opt_cp;
    }
    if (!sameSymbol(x.symbol, t.symbol)) return false;
    return t.market !== 'futures' || x.fut_kind === t.fut_kind && num(x.fut_size) === num(t.fut_size);
  });
  const proj = latest?.id === t.id ? restoreProjection(t) : projectTrade({
    ...t,
    side: t.side === 'buy' ? 'sell' : 'buy'
  }, {
    reverse: true
  });
  if (proj.error) return toast('無法還原：' + proj.error, 3500);
  try {
    await writePosition(proj);
    const {error: error} = await sb.from('trades').delete().eq('id', id);
    if (error) throw error;
    await refresh('已刪除交易並還原部位');
  } catch (e) {
    fail(e);
  }
}
