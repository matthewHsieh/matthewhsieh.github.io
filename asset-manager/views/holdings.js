import { alertBadge, alertOf } from '../alerts.js';

import { $, $$, esc, fmt, fmtMax, isNum, norm, num, plClass, signed, state } from '../core.js';

import { editEps } from '../forms.js';

import { fmtQty, futDaysLeft, futDisplayName, futMonthLabel, futSettleISO, ivChange, optDeltaExp, optExpiryLabel, optLabel, optPl, optValue, stockFutLabel, usExposureUsd, usLevLabel, usOptBreakEven, usOptDaysLeft, usOptExpUsd, usOptLabel, usOptPlUsd, usOptValueUsd, warDaysLeft, warExposure, warLabel, warModelOk, warPl, warPx, warValue } from '../instruments.js';

import { futNotional, futPl, futPx, livePx, liveTag, pxOf } from '../live.js';

import { compute } from '../portfolio.js';

import { autoPriceOk, twKnown } from '../symbols.js';

import { bindListActions, itemRow, section, tradeButton, valuationCard } from '../widgets.js';

const payoffAt = (v, strikes) => {
  if (v === null) return '';
  const lo = strikes[0], hi = strikes[strikes.length - 1];
  if (v >= hi) return `（指數 ≥ ${fmt(hi)}）`;
  if (v <= lo) return `（指數 ≤ ${fmt(lo)}）`;
  return `（指數 ${fmt(v)}）`;
};

const payoffLines = plans => (plans || []).map(p => {
  const parts = [ p.maxGain === null ? '<span class="gain">最大獲利無上限</span>' : `最大獲利 <span class="gain">${signed(p.maxGain)}</span>${payoffAt(p.gainAt, p.strikes)}`, p.maxLoss === null ? '<span class="loss">最大虧損無上限</span>' : `最大虧損 <span class="loss">${signed(p.maxLoss)}</span>${payoffAt(p.lossAt, p.strikes)}` ];
  if (p.breakEvens.length) parts.push(`損益兩平 ${p.breakEvens.map(x => fmt(x)).join(' / ')}`);
  const head = `<b>${esc(p.expiry)}</b>　${esc(optExpiryLabel(p.expiry))}　${esc(p.name)}`;
  return `<div class="sub muted payoff-line">${[ head, ...parts ].map(x => `<span>${x}</span>`).join('　')}</div>`;
}).join('');

const monthBadge = ym => {
  const label = futMonthLabel(ym);
  if (!label) return '';
  const d = futDaysLeft(ym);
  const cls = d === null ? '' : d < 0 ? ' alert-punish' : d <= 7 ? ' warn-badge' : '';
  const tip = d === null ? '' : d < 0 ? `已過最後交易日 ${futSettleISO(ym)}` : `最後交易日 ${futSettleISO(ym)}，剩 ${d} 天`;
  return `<span class="badge${cls}" title="${tip}">${label}</span>`;
};

export function renderHoldings(el) {
  const c = compute();
  const stockRows = state.stocks.map(s => {
    const v = num(s.shares) * pxOf(s);
    const pl = isNum(s.cost) ? v - num(s.shares) * num(s.cost) : null;
    return itemRow('stock', s.id, `${esc(s.symbol)} ${esc(s.name || '')}${alertBadge(alertOf(s.symbol))}${twKnown(s.symbol) ? '' : '<span class="badge warn-badge">價格不會自動更新</span>'}`, `${fmtQty('tw', s.shares)} × ${fmtMax(pxOf(s), 2)}${livePx(s.symbol) ? liveTag(s.symbol) : ''}${isNum(s.cost) ? `　均價 ${fmtMax(s.cost, 2)}` : ''}`, fmt(v), pl === null ? '' : `<span class="${plClass(pl)}">${signed(pl)}</span>`, `tw:${norm(s.symbol)}`);
  });
  const futRows = state.futures.map(f => {
    const isStock = f.kind === 'stock';
    const pl = futPl(f);
    return itemRow('future', f.id, `${esc(f.contract || futDisplayName(f.kind, f.symbol, f.size))}${monthBadge(f.month)}<span class="badge">${f.side === 'short' ? '空' : '多'}</span>${isStock ? alertBadge(alertOf(f.symbol)) : ''}${autoPriceOk(f) ? '' : '<span class="badge warn-badge">價格不會自動更新</span>'}${f.price_src === 'spot' ? '<span class="badge warn-badge">現貨推算</span>' : ''}`, `${fmtMax(f.lots, 2)} 口 × ${fmtMax(futPx(f), 2)}${isStock && livePx(f.symbol) ? liveTag(f.symbol) : ''} × ${fmt(f.size)}${isStock ? ' 股' : ' 元/點'}${isNum(f.cost) ? `　均價 ${fmtMax(f.cost, 2)}` : ''}`, `名目 ${fmt(futNotional(f))}`, pl === null ? `${isStock ? `個股期・${stockFutLabel(f.size)}型` : '指數期'}<span class="muted">・未填成本</span>` : `<span class="${plClass(pl)}">${signed(pl)}</span>`, isStock && f.symbol ? `tw:${norm(f.symbol)}` : '');
  });
  const settleNote = (() => {
    const rows = state.futures.filter(f => /^\d{6}$/.test(String(f.month || '')));
    const soon = rows.map(f => ({
      f: f,
      d: futDaysLeft(f.month)
    })).filter(x => x.d !== null && x.d <= 7).sort((a, b) => a.d - b.d);
    const noMonth = state.futures.length - rows.length;
    const parts = [];
    if (soon.length) {
      parts.push(`<p class="hint warn-hint">⚠ ${soon.map(({f: f, d: d}) => `${esc(f.contract || futDisplayName(f.kind, f.symbol, f.size))} ${futMonthLabel(f.month)}${d < 0 ? `<b>已過最後交易日</b>（${futSettleISO(f.month)}）` : d === 0 ? '<b>今天就是最後交易日</b>' : `<b>剩 ${d} 天</b>到最後交易日（${futSettleISO(f.month)}）`}`).join('；')}。要留倉就先轉倉，不轉會被結算。</p>`);
    }
    if (noMonth) {
      parts.push(`<p class="hint">有 ${noMonth} 筆還沒填交割月份，點進去補上就會顯示剩幾天。</p>`);
    }
    return parts.join('');
  })();
  const usRows = state.us.map(s => {
    const v = num(s.shares) * num(s.price_usd);
    const pl = isNum(s.cost_usd) ? v - num(s.shares) * num(s.cost_usd) : null;
    const lv = usLevLabel(s);
    return itemRow('us', s.id, `${esc(s.symbol)} ${esc(s.name || '')}${lv ? `<span class="badge lev-badge">${esc(lv)}</span>` : ''}`, `${fmtMax(s.shares, 4)} 股 × ${fmtMax(s.price_usd, 2)}${isNum(s.cost_usd) ? `　均價 ${fmtMax(s.cost_usd, 2)}` : ''}${lv ? `　曝險 US$ ${fmt(usExposureUsd(s), 2)}` : ''}`, `US$ ${fmt(v, 2)}`, pl === null ? `≈ ${fmt(v * c.rate)}` : `<span class="${plClass(pl)}">${signed(pl, 2)}</span> ≈ ${fmt(v * c.rate)}`, `us:${norm(s.symbol)}`);
  });
  const usOptRows = (state.usOpts || []).map(o => {
    const v = usOptValueUsd(o);
    const pl = usOptPlUsd(o);
    const de = usOptExpUsd(o);
    const days = usOptDaysLeft(o);
    const at = o.quote_at ? new Date(o.quote_at).toLocaleString('zh-TW', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }) : null;
    return itemRow('usopt', o.id, `${usOptLabel(o)}<span class="badge">${o.side === 'short' ? '賣方' : '買方'}</span>${days !== null && days <= 3 ? `<span class="badge warn-badge">${days <= 0 ? '今天到期' : `剩 ${days} 天`}</span>` : ''}`, `${fmtMax(o.lots, 2)} 口 × ${fmtMax(o.price_usd, 2)} × 100${isNum(o.cost_usd) ? `　成本 ${fmtMax(o.cost_usd, 2)}` : ''}` + `${isNum(o.underlying_px) ? `　標的 ${fmtMax(o.underlying_px, 2)}` : ''}` + `${isNum(o.delta) ? `　delta ${fmtMax(o.delta, 2)}` : '　<span class="muted">delta 計算中</span>'}` + `${isNum(o.iv) ? `　隱波 ${(num(o.iv) * 100).toFixed(0)}%` : ''}` + `　兩平 ${fmtMax(usOptBreakEven(o), 2)}` + `${days !== null && days > 3 ? `　剩 ${fmt(days)} 天` : ''}` + `${at ? `　<span class="muted">報價 ${esc(at)}</span>` : ''}`, `US$ ${fmt(v, 0)}`, pl === null ? de === null ? '曝險待算' : `曝險 ${fmt(Math.abs(de) * c.rate)}` : `<span class="${plClass(pl)}">${signed(pl, 0)}</span> ≈ ${fmt(v * c.rate)}`, `us:${norm(o.symbol)}`);
  });
  const warRows = state.warrants.map(w => {
    const de = warExposure(w);
    const pl = warPl(w);
    const days = warDaysLeft(w);
    const ivc = ivChange(w.code);
    const ivCut = ivc && ivc.diff < -.005;
    return itemRow('warrant', w.id, `${warLabel(w)}<span class="badge">${w.cp === 'put' ? '認售' : '認購'}</span>${warModelOk(w) ? '' : '<span class="badge warn-badge">模型不適用</span>'}${ivCut ? '<span class="badge warn-badge">隱波被調降</span>' : ''}`, `${fmtMax(w.lots, 2)} 張 × ${fmtMax(warPx(w), 2)} 元${liveTag(w.code)}${isNum(w.cost) ? `　成本 ${fmtMax(w.cost, 2)}` : ''}` + `${isNum(w.iv) ? `　隱波 ${(num(w.iv) * 100).toFixed(1)}%` : ''}` + `${isNum(w.gearing) ? `　槓桿 ${fmtMax(w.gearing, 1)}x` : ''}` + `${days !== null ? `　剩 ${fmt(days)} 天` : ''}`, `市值 ${fmt(warValue(w))}`, pl === null ? de === null ? '曝險待算' : `曝險 ${fmt(Math.abs(de))}` : `<span class="${plClass(pl)}">${signed(pl)}</span>`, w.underlying ? `tw:${norm(w.underlying)}` : '');
  });
  const openEnded = new Set(c.optPlans.filter(p => p.maxLoss === null).map(p => p.expiry));
  const optRows = state.options.map(o => {
    const de = optDeltaExp(o);
    const pl = optPl(o);
    return itemRow('option', o.id, `${optLabel(o)}<span class="badge">${o.side === 'short' ? '賣方' : '買方'}</span>${openEnded.has(String(o.expiry)) && o.side === 'short' && o.cp === 'call' ? '<span class="badge warn-badge">風險無上限</span>' : ''}`, `${fmtMax(o.lots, 2)} 口 × ${fmtMax(o.price, 2)} 點 × 50${isNum(o.cost) ? `　成本 ${fmtMax(o.cost, 2)}` : ''}${isNum(o.delta) ? `　delta ${fmtMax(o.delta, 3)}` : '　<span class="muted">delta 計算中</span>'}`, `市值 ${fmt(optValue(o))}`, pl === null ? de === null ? '曝險待算' : `曝險 ${fmt(Math.abs(de))}` : `<span class="${plClass(pl)}">${signed(pl)}</span>`);
  });
  const equityRows = state.balances.filter(b => b.kind === 'futures_equity').map(b => itemRow('balance', b.id, esc(b.name), esc(b.note || ''), `${fmt(b.amount, b.currency === 'USD' ? 2 : 0)} ${b.currency}`, '計入總資產'));
  const stockPl = c.stockValue - c.stockCost;
  const usPl = c.usValueUsd - c.usCostUsd;
  el.innerHTML = tradeButton() + section('台股', 'stock', stockRows, `市值 ${fmt(c.stockValue)}　<span class="${plClass(stockPl)}">${signed(stockPl)}</span>`) + section('期貨部位（指數 + 個股）', 'future', futRows, `名目合計 ${fmt(c.futGross)}　${c.futProfit === null ? '<span class="muted">填了平均成本才會顯示損益</span>' : `<span class="${plClass(c.futProfit)}">${signed(c.futProfit)}</span>`}` + (state.futures.length ? '<br><button type="button" class="small" data-roll>⇄ 轉倉</button>' : '')) + settleNote + section('權證', 'warrant', warRows, `市值 ${fmt(c.warMarket)}　delta 曝險 ${fmt(c.warExp)}　最大損失 ${fmt(c.warMaxLoss)}${c.warNoBasis ? `<span class="loss">（${fmt(c.warNoBasis)} 檔無成本未計入）</span>` : ''}${c.warProfit === null ? '' : `　<span class="${plClass(c.warProfit)}">${signed(c.warProfit)}</span>`}${c.warTheta ? `　<span class="loss">每日時間價值 ${fmt(c.warTheta)}</span>` : ''}`) + section('台指選擇權', 'option', optRows, `權利金市值 ${fmt(c.optMarket)}　delta 曝險 ${fmt(c.optExposure)}　${c.optRiskUnlimited ? '<span class="loss">最大虧損無上限</span>' : `到期最大虧損 ${fmt(c.optMaxLoss)}`}${c.optProfit === null ? '' : `　<span class="${plClass(c.optProfit)}">${signed(c.optProfit)}</span>`}` + payoffLines(c.optPlans)) + section('期貨帳戶權益數', 'balance', equityRows, `合計 ${fmt(c.futEquity)}`, {
    kind: 'futures_equity',
    name: '期貨帳戶'
  }) + section('複委託 (USD)', 'us', usRows, `US$ ${fmt(c.usValueUsd, 2)} <span class="${plClass(usPl)}">${signed(usPl, 2)}</span>　≈ ${fmt(c.usValue)}`) + section('美股選擇權 (USD)', 'usopt', usOptRows, `市值 US$ ${fmt(c.usOptValueUsd, 0)}（≈ ${fmt(c.usOptValue)}，已含在海期權益數、不另計總資產）　delta 曝險 ${fmt(c.usOptExposure)}　${c.usOptUnlimited ? '<span class="loss">最大虧損無上限</span>' : `到期最大虧損 US$ ${fmt(c.usOptMaxLossUsd, 0)}`}${c.usOptProfitUsd === null ? '' : `　<span class="${plClass(c.usOptProfitUsd)}">${signed(c.usOptProfitUsd, 0)}</span>`}${c.usOptNoDelta ? `<br><span class="muted">${fmt(c.usOptNoDelta)} 口 delta 還沒算出來，曝險暫時沒計入；報價每 30 分鐘更新一次（美股盤中）</span>` : ''}`) + valuationCard() + `<p class="hint">「記一筆交易」會自動加減部位、重算均價；部位沒變動就不會動資料，賣光才移除。\n      期貨的<b>權益數</b>計入總資產，<b>名目金額</b>計入曝險。個股期貨以標的股價計價：大型 = 2 張（2,000 股）、小型 = 100 股。\n      選擇權的<b>權利金市值</b>計入總資產（買方為正、賣方為負），<b>delta 曝險</b>計入槓桿；\n      delta 由期交所結算價每天自動反推，不用手動填。</p>`;
  bindListActions(el);
  $$('[data-eps]', el).forEach(b => b.onclick = () => editEps(b.dataset.eps, b.dataset.nm));
}
