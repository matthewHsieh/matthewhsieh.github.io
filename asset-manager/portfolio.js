import { fmt, fmtMax, isNum, norm, num, state, sum } from './core.js';

import { WAR_UNITS, futDisplayName, optDeltaExp, optLabel, optPl, optStrategies, optValue, stockFutLabel, usExposureUsd, usLevLabel, usOptExpCounted, usOptExpUsd, usOptLabel, usOptMaxLossUsd, usOptPlUsd, usOptValueUsd, warDelta, warExposure, warLabel, warMaxRisk, warPl, warValue } from './instruments.js';

import { futNotional, futPl, pxOf } from './live.js';

const POS_COLORS = [ 'var(--pos-1)', 'var(--pos-2)', 'var(--pos-3)', 'var(--pos-4)', 'var(--pos-5)', 'var(--pos-6)' ];

const POS_MAX = POS_COLORS.length;

export function exposureSlices() {
  const rate = num(state.settings.usd_twd);
  const items = [];
  for (const s of state.stocks) {
    const v = num(s.shares) * pxOf(s);
    if (v > 0) items.push({
      label: `${norm(s.symbol)} ${s.name || ''}`.trim(),
      sub: '台股',
      value: v
    });
  }
  for (const f of state.futures) {
    const v = futNotional(f);
    if (v > 0) items.push({
      label: f.contract || futDisplayName(f.kind, f.symbol, f.size),
      sub: (f.kind === 'stock' ? `個股期・${stockFutLabel(f.size)}型` : '指數期') + (f.side === 'short' ? '・空單' : ''),
      value: v
    });
  }
  for (const u of state.us) {
    const v = usExposureUsd(u) * rate;
    const lv = usLevLabel(u);
    if (v > 0) items.push({
      label: `${norm(u.symbol)} ${u.name || ''}`.trim(),
      sub: lv ? `複委託・${lv}` : '複委託',
      value: v
    });
  }
  for (const w of state.warrants) {
    const v = Math.abs(warExposure(w) ?? 0);
    if (v > 0) items.push({
      label: warLabel(w),
      sub: `權證・${w.cp === 'put' ? '認售' : '認購'}（delta 曝險）`,
      value: v
    });
  }
  for (const o of state.options) {
    const d = optDeltaExp(o) ?? 0;
    const v = o.side === 'short' ? Math.abs(d) : d;
    if (v > 0) items.push({
      label: optLabel(o),
      sub: `選擇權・${o.side === 'short' ? '賣方' : '買方'}（delta 曝險）`,
      value: v
    });
  }
  for (const o of state.usOpts || []) {
    const v = usOptExpCounted(o) * rate;
    if (v > 0) items.push({
      label: usOptLabel(o),
      sub: `美股選擇權・${o.side === 'short' ? '賣方' : '買方'}（delta 曝險）`,
      value: v
    });
  }
  items.sort((a, b) => b.value - a.value);
  const out = items.slice(0, POS_MAX).map((it, i) => ({
    ...it,
    color: POS_COLORS[i]
  }));
  const rest = items.slice(POS_MAX);
  if (rest.length) {
    out.push({
      label: `其他 ${rest.length} 筆`,
      sub: '',
      value: sum(rest, r => r.value),
      color: 'var(--pos-other)'
    });
  }
  return out;
}

export function compute() {
  const {settings: settings, stocks: stocks, futures: futures, us: us, balances: balances} = state;
  const rate = num(settings.usd_twd);
  const stockValue = sum(stocks, s => num(s.shares) * pxOf(s));
  const stockCost = sum(stocks, s => num(s.shares) * (isNum(s.cost) ? num(s.cost) : pxOf(s)));
  const usValueUsd = sum(us, s => num(s.shares) * num(s.price_usd));
  const usCostUsd = sum(us, s => num(s.shares) * (isNum(s.cost_usd) ? num(s.cost_usd) : num(s.price_usd)));
  const usValue = usValueUsd * rate;
  const usExposure = sum(us, usExposureUsd) * rate;
  const usLevExtra = usExposure - usValue;
  const longs = futures.filter(f => f.side !== 'short');
  const shorts = futures.filter(f => f.side === 'short');
  const futLong = sum(longs, futNotional);
  const futShort = sum(shorts, futNotional);
  const futGross = futLong + futShort;
  const futNet = futLong - futShort;
  const futIndex = sum(futures.filter(f => f.kind !== 'stock'), futNotional);
  const futStock = sum(futures.filter(f => f.kind === 'stock'), futNotional);
  const withCost = futures.filter(f => isNum(f.cost));
  const futProfit = withCost.length ? sum(withCost, futPl) : null;
  const opts = state.options;
  const optMarket = sum(opts, optValue);
  const optExposure = opts.reduce((a, o) => {
    const d = optDeltaExp(o) ?? 0;
    return a + (o.side === 'short' ? Math.abs(d) : d);
  }, 0);
  const optGrossExp = opts.reduce((a, o) => a + Math.abs(optDeltaExp(o) ?? 0), 0);
  const optNetDelta = opts.reduce((a, o) => a + (optDeltaExp(o) ?? 0), 0);
  const optWithPl = opts.filter(o => isNum(o.cost));
  const optProfit = optWithPl.length ? sum(optWithPl, optPl) : null;
  const optPlans = optStrategies(opts);
  const optRiskUnlimited = optPlans.some(p => p.maxLoss === null);
  const optMaxLoss = optRiskUnlimited ? null : optPlans.reduce((a, p) => a + Math.max(0, -p.maxLoss), 0);
  const optMaxGain = optPlans.some(p => p.maxGain === null) ? null : optPlans.reduce((a, p) => a + p.maxGain, 0);
  const optBandOk = optPlans.length > 0 && optPlans.every(p => p.band);
  const optBandGain = optBandOk ? optPlans.reduce((a, p) => a + p.bandGain, 0) : null;
  const optBandLoss = optBandOk ? optPlans.reduce((a, p) => a + p.bandLoss, 0) : null;
  const optNoDelta = opts.some(o => !isNum(o.delta));
  const uos = state.usOpts || [];
  const usOptValueUsdSum = sum(uos, usOptValueUsd);
  const usOptValue = usOptValueUsdSum * rate;
  const usOptExposure = sum(uos, usOptExpCounted) * rate;
  const usOptWithPl = uos.filter(o => usOptPlUsd(o) !== null);
  const usOptProfitUsd = usOptWithPl.length ? sum(usOptWithPl, usOptPlUsd) : null;
  const usOptUnlimited = uos.some(o => usOptMaxLossUsd(o) === null);
  const usOptMaxLossUsdSum = usOptUnlimited ? null : sum(uos, usOptMaxLossUsd);
  const usOptNoDelta = uos.filter(o => usOptExpUsd(o) === null).length;
  const wars = state.warrants;
  const warMarket = sum(wars, warValue);
  const warExp = wars.reduce((a, w) => a + Math.abs(warExposure(w) ?? 0), 0);
  const warWithPl = wars.filter(w => isNum(w.cost));
  const warProfit = warWithPl.length ? sum(warWithPl, warPl) : null;
  const warBasis = wars.filter(w => warMaxRisk(w) !== null);
  const warMaxLoss = sum(warBasis, warMaxRisk);
  const warNoBasis = wars.length - warBasis.length;
  const warTheta = sum(wars.filter(w => isNum(w.theta_day)), w => num(w.theta_day) * num(w.lots) * WAR_UNITS);
  const warNoDelta = wars.some(w => warDelta(w) === null);
  const toTwd = b => num(b.amount) * (b.currency === 'USD' ? rate : 1);
  const cash = sum(balances.filter(b => b.kind === 'cash'), toTwd);
  const futEquity = sum(balances.filter(b => b.kind === 'futures_equity'), toTwd);
  const liabilities = sum(balances.filter(b => b.kind === 'liability'), toTwd);
  const totalAssets = stockValue + usValue + futEquity + cash + warMarket;
  const netAssets = totalAssets - liabilities;
  const exposure = stockValue + usExposure + usOptExposure + futGross + optExposure + warExp;
  const leverageAsset = netAssets > 0 ? totalAssets / netAssets : NaN;
  const leverageExposure = totalAssets > 0 ? exposure / totalAssets : NaN;
  const target = num(settings.target_amount);
  const progress = target > 0 ? netAssets / target : NaN;
  return {
    rate: rate,
    stockValue: stockValue,
    stockCost: stockCost,
    usValueUsd: usValueUsd,
    usCostUsd: usCostUsd,
    usValue: usValue,
    usExposure: usExposure,
    usLevExtra: usLevExtra,
    futEquity: futEquity,
    futLong: futLong,
    futShort: futShort,
    futGross: futGross,
    futNet: futNet,
    futIndex: futIndex,
    futStock: futStock,
    futProfit: futProfit,
    optMarket: optMarket,
    optExposure: optExposure,
    optGrossExp: optGrossExp,
    optNetDelta: optNetDelta,
    optProfit: optProfit,
    optMaxLoss: optMaxLoss,
    optMaxGain: optMaxGain,
    optBandGain: optBandGain,
    optBandLoss: optBandLoss,
    optBandOk: optBandOk,
    optPlans: optPlans,
    optRiskUnlimited: optRiskUnlimited,
    optNoDelta: optNoDelta,
    usOptValueUsd: usOptValueUsdSum,
    usOptValue: usOptValue,
    usOptExposure: usOptExposure,
    usOptProfitUsd: usOptProfitUsd,
    usOptMaxLossUsd: usOptMaxLossUsdSum,
    usOptUnlimited: usOptUnlimited,
    usOptNoDelta: usOptNoDelta,
    warMarket: warMarket,
    warExp: warExp,
    warProfit: warProfit,
    warMaxLoss: warMaxLoss,
    warNoBasis: warNoBasis,
    warTheta: warTheta,
    warNoDelta: warNoDelta,
    cash: cash,
    liabilities: liabilities,
    totalAssets: totalAssets,
    netAssets: netAssets,
    exposure: exposure,
    leverageAsset: leverageAsset,
    leverageExposure: leverageExposure,
    target: target,
    progress: progress
  };
}

export const valOf = symbol => state.valuation.find(v => norm(v.symbol) === norm(symbol)) || null;

export const peLabel = pe => isNum(pe) ? `${fmtMax(pe, 1)}x` : '虧損';

export const themePe = theme => state.themeVal.find(t => t.theme === theme) || null;

export const riskOf = symbol => state.riskStats.find(r => norm(r.symbol) === norm(symbol)) || null;

export const idxRatio = () => num(state.riskStats.find(r => r.symbol === 'TAIEX')?.ratio);

export const beatsIdx = ratio => isNum(ratio) && isNum(idxRatio()) && num(ratio) > idxRatio();

export const FWD_YEARS = [ [ 2026, 'fy2026', 'eps2026', 'conf2026', 'an2026' ], [ 2027, 'fy2027', 'eps2027', 'conf2027', 'an2027' ], [ 2028, 'fy2028', 'eps2028', 'conf2028', 'an2028' ] ];

export const heldSymbols = () => new Set([ ...state.stocks.map(x => norm(x.symbol)), ...state.futures.filter(f => f.kind === 'stock').map(f => norm(f.symbol)), ...state.warrants.map(w => norm(w.underlying)) ]);

export const usIdxRatio = () => num(state.usStats.find(r => r.symbol === 'NDX')?.ratio);

export const usBeats = r => isNum(r) && isNum(usIdxRatio()) && num(r) > usIdxRatio();

export const usdB = v => isNum(v) ? `${fmt(num(v) / 1e8, 0)} 億` : '–';
