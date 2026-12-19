import { ALERT_LABEL, alertLine, alertOf } from '../alerts.js';

import { $, $$, esc, fmt, fmtMax, isNum, norm, num, plClass, rocPrevYm, rocYm, sb, signed, state, stripTags } from '../core.js';

import { stockFutLabel, usExposureUsd } from '../instruments.js';

import { beatsIdx, idxRatio, usBeats, usIdxRatio, usdB } from '../portfolio.js';

import { TW_STOCKS, resolveTwSymbol } from '../symbols.js';

import { CAT_LABEL, CAT_ORDER, realizedSummary, tradeCategory, tradeNet } from '../trades.js';

import { CONF_LABEL, mdBold, rangeHtml, riskHtml } from '../widgets.js';

function symbolRecord(mk, sym) {
  const rs = realizedSummary();
  const key = mk === 'us' ? norm(sym) : resolveTwSymbol(sym);
  let net = 0, cost = 0, n = 0, last = null;
  const byCat = Object.fromEntries(CAT_ORDER.map(c => [ c, 0 ]));
  for (const t of state.trades) {
    if (t.market === 'option') continue;
    const s = t.market === 'us' ? norm(t.symbol) : resolveTwSymbol(t.symbol);
    if (s !== key) continue;
    const r = tradeNet(t, rs);
    net += r.net;
    cost += r.cost;
    n += 1;
    byCat[tradeCategory(t, rs.held)] += r.net;
    if (!last || t.trade_date > last) last = t.trade_date;
  }
  return {
    net: net,
    cost: cost,
    n: n,
    last: last,
    byCat: byCat
  };
}

function symbolHoldings(mk, sym) {
  const key = mk === 'us' ? norm(sym) : resolveTwSymbol(sym);
  const out = [];
  if (mk === 'us') {
    for (const u of state.us) {
      if (norm(u.symbol) !== key) continue;
      out.push({
        how: '複委託',
        qty: `${fmt(u.shares)} 股`,
        cost: u.cost_usd,
        price: u.price_usd,
        expo: usExposureUsd(u),
        ccy: 'USD'
      });
    }
    return out;
  }
  for (const s of state.stocks) {
    if (norm(s.symbol) !== key) continue;
    out.push({
      how: '現股',
      qty: `${fmt(s.shares)} 股`,
      cost: s.cost,
      price: s.price,
      expo: num(s.shares) * num(s.price),
      ccy: 'TWD'
    });
  }
  for (const f of state.futures) {
    if (f.kind !== 'stock' || norm(f.symbol) !== key) continue;
    out.push({
      how: `個股期（${stockFutLabel(f.size)}型・${f.side === 'short' ? '空' : '多'}）`,
      qty: `${fmt(f.lots)} 口`,
      cost: f.cost,
      price: f.price,
      expo: num(f.lots) * num(f.price) * num(f.size || 2e3),
      ccy: 'TWD'
    });
  }
  for (const w of state.warrants) {
    if (norm(w.underlying) !== key) continue;
    out.push({
      how: `權證 ${esc(w.code || '')}（標的）`,
      qty: `${fmt(w.lots)} 張`,
      cost: w.cost,
      price: w.price,
      expo: null,
      ccy: 'TWD'
    });
  }
  return out;
}

function stockCardHtml(mk, sym) {
  const key = mk === 'us' ? norm(sym) : resolveTwSymbol(sym);
  const mem = (mk === 'us' ? state.usThemeMembers : state.themeMembers).filter(m => norm(m.symbol) === key);
  const m0 = mem[0] || null;
  const risk = mk === 'us' ? state.usStats.find(r => norm(r.symbol) === key) : state.riskStats.find(r => norm(r.symbol) === key);
  const name = m0?.name || (mk === 'tw' ? TW_STOCKS[key] : '') || '';
  const price = mk === 'us' ? num(risk?.price) || num(state.us.find(u => norm(u.symbol) === key)?.price_usd) : num(state.stocks.find(s => norm(s.symbol) === key)?.price) || num(state.futures.find(f => norm(f.symbol) === key)?.price) || num(risk?.last);
  const cur = mk === 'us' ? '$' : '';
  const bench = mk === 'us' ? usIdxRatio() : idxRatio();
  const beats = mk === 'us' ? usBeats : beatsIdx;
  const holds = symbolHoldings(mk, key);
  const rec = symbolRecord(mk, key);
  const themes = mem.map(m => {
    const meta = state.themeMeta.find(x => x.market === mk && x.theme === m.theme);
    const c = {
      up: state.themeLinks.filter(l => l.market === mk && l.dst === m.theme),
      down: state.themeLinks.filter(l => l.market === mk && l.src === m.theme)
    };
    return {
      theme: m.theme,
      meta: meta,
      c: c
    };
  });
  const sec = (title, body) => body ? `<div class="sc-sec"><div class="sc-title">${title}</div>${body}</div>` : '';
  const kv = (k, v) => `<div class="row-between sub"><span class="muted">${k}</span><span>${v}</span></div>`;
  return `\n    <div class="sc-head">\n      <div class="row-between">\n        <span class="sc-name" data-sc-nm="${esc(name)}"><b>${esc(key)}</b> ${esc(name)}</span>\n        <span class="sc-px" data-px="${isNum(price) && num(price) > 0 ? 1 : 0}">${isNum(price) && num(price) > 0 ? cur + fmtMax(price, 2) : '…'}</span>\n      </div>\n      <div class="row-between sub muted">\n        <span>${mk === 'us' ? '複委託 / 美股' : '台股'}${m0?.industry ? '・' + esc(m0.industry) : ''}<span data-sc-industry></span></span>\n        <span>${state.guest ? '' : holds.length ? '持有中' : '未持有'}</span>\n      </div>\n    </div>\n\n    <div data-sc-biz></div>\n    <div data-sc-range>${rangeHtml(risk, price)}</div>\n\n    ${mk === 'tw' && alertOf(key) ? (() => {
    const a = alertOf(key);
    return `<div class="alert-box alert-${esc(a.kind)}">\n        <div class="row-between"><b>${ALERT_LABEL[a.kind] || '警示'}</b>\n          <span class="sub">${esc(a.name || '')}</span></div>\n        <div class="sub">${esc(alertLine(a))}</div>\n        ${a.reason ? `<div class="sub muted">${esc(stripTags(a.reason))}</div>` : ''}\n        ${a.detail ? `<details class="sc-note"><summary>交易所公告原文</summary><p>${esc(a.detail)}</p></details>` : ''}\n      </div>`;
  })() : ''}\n\n    <div data-sc-day></div>\n\n    ${state.guest ? '' : sec('我的部位', holds.length ? holds.map(h => `${kv(h.how, `${h.qty}${isNum(h.expo) && num(h.expo) > 0 ? `　曝險 ${h.ccy === 'USD' ? 'US$ ' : ''}${fmt(h.expo)}` : ''}`)}${isNum(h.cost) ? kv('　成本 / 現價', `${fmtMax(h.cost, 2)} → ${fmtMax(h.price, 2)}　<span class="${plClass(num(h.price) - num(h.cost))}">${signed((num(h.price) / num(h.cost) - 1) * 100, 1)}%</span>`) : ''}`).join('') : '<p class="sub muted">現在沒有部位。</p>')}\n    ${state.guest ? '<p class="sub muted">登入之後這裡會顯示你在這一檔的部位與歷史成績。</p>' : ''}\n\n    ${state.guest ? '' : sec('我在這一檔的成績', rec.n ? `${kv('已實現（扣成本後）', `<b class="${plClass(rec.net)}">${signed(rec.net)}</b>`)}\n         ${kv('交易筆數', `${fmt(rec.n)} 筆　最後一筆 ${esc(rec.last || '')}`)}\n         ${kv('手續費與稅', fmt(rec.cost))}\n         ${CAT_ORDER.filter(c => rec.byCat[c]).map(c => kv('　' + CAT_LABEL[c], `<span class="${plClass(rec.byCat[c])}">${signed(rec.byCat[c])}</span>`)).join('')}` : '<p class="sub muted">還沒有在這一檔交易過。</p>')}\n\n    ${sec('估值', mk === 'us' ? `${kv('本年本益比', isNum(m0?.pe_this) ? fmtMax(m0.pe_this, 1) + 'x' : '–')}\n         ${kv('明年本益比', isNum(m0?.pe_next) ? fmtMax(m0.pe_next, 1) + 'x' : '–')}\n         ${kv('分析師', num(m0?.analysts) > 0 ? `${fmt(m0.analysts)} 位${num(m0.analysts) <= 5 ? ' ⚠ 樣本少' : ''}` : '無人覆蓋')}` : `${kv('近四季本益比', isNum(m0?.pe) ? fmtMax(m0.pe, 1) + 'x' : '虧損或無資料')}\n         ${isNum(m0?.pe1) ? kv(`${String(m0.fy1).slice(2)} 年預估`, `<b>${fmtMax(m0.pe1, 1)}x</b>　EPS ${fmtMax(m0.eps1, 2)}`) : ''}\n         ${isNum(m0?.pe2) ? kv(`${String(m0.fy2).slice(2)} 年預估`, `<b>${fmtMax(m0.pe2, 1)}x</b>　EPS ${fmtMax(m0.eps2, 2)}`) : ''}\n         ${kv('分析師', num(m0?.an1) > 0 ? `${fmt(m0.an1)} 位${num(m0.an1) <= 2 ? ' ⚠ 樣本少' : ''}` : '無人覆蓋')}`) + '<div data-sc-val></div>'}\n\n    <div data-sc-risk>${riskHtml(risk, bench, beats)}</div>\n\n    ${sec(mk === 'us' ? '營收預估' : '月營收', mk === 'us' ? `${kv('本年營收', `${usdB(m0?.rev_this)}美元　<span class="${plClass(num(m0?.rev_g))}">${isNum(m0?.rev_g) ? signed(num(m0.rev_g) * 100, 1) + '%' : '–'}</span>`)}\n         ${kv('明年營收', `<span data-sc-revnext></span><span class="${plClass(num(m0?.rev_g_next))}">${isNum(m0?.rev_g_next) ? signed(num(m0.rev_g_next) * 100, 1) + '%' : '–'}</span>`)}` : (m0 ? kv(rocYm(m0.ym), `${fmt(num(m0.amount) / 1e5, 1)} 億　<span class="${plClass(num(m0.yoy))}">${isNum(m0.yoy) ? signed(num(m0.yoy) * 100, 1) + '%' : '–'}</span>`) : '') + '<div data-sc-rev></div>')}\n\n    <div data-sc-fin></div>\n\n    ${sec('族群與供應鏈', themes.length ? themes.map(t => `<div class="sc-theme">\n          <div class="row-between">\n            <span>${t.meta?.stage ? `<span class="stage stage-${esc(t.meta.stage)}">${esc(t.meta.stage)}</span>` : ''}\n              <b>${esc(t.theme)}</b></span>\n            <span class="sub muted">${esc(t.meta?.parent || '')}</span>\n          </div>\n          ${t.c.up.length ? `<div class="sub muted">↑ 上游　${t.c.up.map(l => esc(l.src)).join('、')}</div>` : ''}\n          ${t.c.down.length ? `<div class="sub muted">↓ 下游　${t.c.down.map(l => esc(l.dst)).join('、')}</div>` : ''}\n        </div>`).join('') : '<p class="sub muted">沒有登記在任何族群裡。</p>')}\n\n    <p class="hint" data-sc-hint>價格與估值每天自動更新，區間與波動取自 Yahoo 三年日線。${state.guest ? '' : '「我在這一檔的成績」是這個帳號所有相關交易扣掉手續費與稅之後的淨額。'}</p>`;
}

function etfOwnHtml(e) {
  if (!e || !num(e.funds)) return '';
  const own = num(e.own_pct);
  const heavy = own >= 3;
  const list = (e.list || []).slice(0, 6);
  return `<div class="sc-etf${heavy ? ' heavy' : ''}">\n    <div class="row-between">\n      <span class="sc-story-tag">主動型 ETF</span>\n      <span class="sc-own ${heavy ? 'gain' : ''}">${isNum(e.own_pct) ? fmt(own, 2) + '% 股本' : '–'}</span>\n    </div>\n    <p class="sub">${fmt(e.funds)} 檔主動型 ETF 持有它，單檔押最重的佔該檔基金\n      <b>${fmt(e.max_weight, 1)}%</b>${heavy ? '，合計吃掉的股本已經到<b>浮額會變少</b>的量級' : ''}。</p>\n    <div class="etf-chips">${list.map(x => `<span class="etf-chip hold">${esc(x.name || x.etf)} <b>${fmt(x.weight, 1)}%</b></span>`).join('')}${(e.list || []).length > list.length ? `<span class="etf-chip">還有 ${(e.list || []).length - list.length} 檔</span>` : ''}</div>\n    <p class="sub muted">${esc(e.as_of || '')}　資料來源 CMoney</p>\n  </div>`;
}

export function bindStockOpen(host) {
  $$('[data-stock]', host).forEach(b => b.onclick = e => {
    e.preventDefault();
    e.stopPropagation();
    const [mk, sym] = b.dataset.stock.split(':');
    openStock(mk, sym);
  });
}

export async function openStock(mk, sym) {
  const market = mk === 'us' ? 'us' : 'tw';
  const key = market === 'us' ? norm(sym) : resolveTwSymbol(sym);
  if (!key) return;
  const dlg = $('#info-dialog');
  $('.info-body', dlg).innerHTML = stockCardHtml(market, key);
  $('#info-close').onclick = () => dlg.close();
  dlg.showModal();
  let d = null;
  try {
    const {data: data, error: error} = await sb.rpc('stock_detail', {
      p_market: market,
      p_symbol: key
    });
    if (!error) d = data;
  } catch {}
  if (!d || !dlg.open) return;
  const body = $('.info-body', dlg);
  const kv = (k, v) => `<div class="row-between sub"><span class="muted">${k}</span><span>${v}</span></div>`;
  const ind = $('[data-sc-industry]', body);
  if (ind && d.industry) ind.textContent = '・' + d.industry;
  const nm = $('[data-sc-nm]', body);
  if (nm && d.name && d.name !== nm.dataset.scNm) {
    nm.innerHTML = `<b>${esc(key)}</b> ${esc(d.name)}`;
  }
  const k = market === 'us' ? d.usrisk : d.risk;
  if (k) {
    const px = num(d.day?.price) || num(k.price) || num(k.last);
    const bench2 = market === 'us' ? usIdxRatio() : idxRatio();
    const beats2 = market === 'us' ? usBeats : beatsIdx;
    const rg = $('[data-sc-range]', body);
    if (rg && !rg.innerHTML.trim()) rg.innerHTML = rangeHtml(k, px);
    const rk = $('[data-sc-risk]', body);
    if (rk && !rk.innerHTML.trim()) rk.innerHTML = riskHtml(k, bench2, beats2);
    const pxEl = $('.sc-px', body);
    if (pxEl && isNum(px) && num(px) > 0 && !num(pxEl.dataset.px)) {
      pxEl.textContent = (market === 'us' ? '$' : '') + fmtMax(px, 2);
    }
  }
  const bz = $('[data-sc-biz]', body);
  if (bz) {
    const st = d.story;
    bz.innerHTML = (st ? `<div class="sc-story stage-${esc(String(st.stage || '').slice(0, 4))}">\n        <div class="row-between">\n          <span class="sc-story-tag">轉型故事</span>\n          <span class="sc-stage">${esc(st.stage || '')}</span>\n        </div>\n        <p class="sc-story-title">${mdBold(st.title)}</p>\n        ${st.detail ? `<p class="sub">${mdBold(st.detail)}</p>` : ''}\n        ${st.caution ? `<p class="sub sc-caution"><b>但書</b>　${mdBold(st.caution)}</p>` : ''}\n        ${st.relates ? `<p class="sub muted">實質上屬於：${esc(st.relates)}</p>` : ''}\n        <p class="sub muted">${esc(st.source || '')}${st.checked_on ? `　查證於 ${esc(st.checked_on)}` : ''}</p>\n      </div>` : '') + etfOwnHtml(d.etf) + (d.business ? `<p class="sc-biz">${esc(d.business)}</p>` : '');
    bindStockOpen(bz);
  }
  const rn = $('[data-sc-revnext]', body);
  if (rn && isNum(d.us?.rev_next)) rn.textContent = usdB(d.us.rev_next) + '美元　';
  const dh = $('[data-sc-day]', body);
  if (dh && d.day && isNum(d.day.chg)) {
    const strong = num(d.day.off_low) > .05;
    dh.innerHTML = `<div class="sc-sec"><div class="sc-title">今日（${esc(d.day.as_of || '')} 收盤）</div>\n      ${kv('對昨收', `<b class="${plClass(num(d.day.chg_pct))}">${signed(num(d.day.chg_pct) * 100, 2)}%</b>　${signed(num(d.day.chg), 2)}`)}\n      ${kv('從當日低點拉起', `<b class="${strong ? 'gain' : ''}">${signed(num(d.day.off_low) * 100, 1)}%</b>${strong ? '　⚠ 今天是強勢股' : ''}`)}\n      ${kv('開 / 高 / 低', `${fmtMax(d.day.open, 2)} / ${fmtMax(d.day.high, 2)} / ${fmtMax(d.day.low, 2)}`)}\n      ${strong ? '<p class="sub warn-text">今天從低點拉起超過 5%。你的紀律是<b>不放空當天強勢的股票</b>，' + '尤其族群一起漲的時候。</p>' : ''}</div>`;
  }
  const vh = $('[data-sc-val]', body);
  if (vh && d.val) {
    vh.innerHTML = (isNum(d.val.pb) ? kv('股價淨值比', fmtMax(d.val.pb, 2) + 'x') : '') + (isNum(d.val.dy) && num(d.val.dy) > 0 ? kv('現金殖利率', fmtMax(d.val.dy, 2) + '%') : '');
  }
  if (Array.isArray(d.fc) && d.fc.length && vh) {
    const mem0 = (market === 'us' ? state.usThemeMembers : state.themeMembers).find(m => norm(m.symbol) === key);
    const shown = new Set([ Number(mem0?.fy1), Number(mem0?.fy2) ].filter(Number.isFinite));
    const rest = d.fc.filter(f => !shown.has(Number(f.fy)));
    vh.insertAdjacentHTML('beforeend', rest.map(f => kv(`${f.fy} 年 EPS`, `${fmtMax(f.eps, 2)}${isNum(f.analysts) && num(f.analysts) > 0 ? `　${fmt(f.analysts)} 位` : ''}${f.confidence ? `　<span class="muted">${CONF_LABEL[f.confidence] || esc(f.confidence)}</span>` : ''}`)).join('') + (d.fc.some(f => f.note) ? `<details class="sc-note"><summary>預估的來源與但書</summary>${d.fc.filter(f => f.note).map(f => `<p><b>${f.fy}：</b>${esc(f.note)}</p>`).join('')}</details>` : ''));
  }
  const rh = $('[data-sc-rev]', body);
  if (rh && Array.isArray(d.rev) && d.rev.length > 1) {
    const cur = d.rev[0];
    const prev = d.rev.find(r => r !== cur && r.ym === rocPrevYm(cur.ym));
    const ly = d.rev.find(r => r !== cur && r !== prev);
    rh.innerHTML = (prev ? kv(`上月 ${rocYm(prev.ym)}`, `${fmt(num(prev.amount) / 1e5, 1)} 億　<span class="${plClass(num(cur.amount) - num(prev.amount))}">月增 ${signed((num(cur.amount) / num(prev.amount) - 1) * 100, 1)}%</span>`) : '') + (ly ? kv(`去年同月 ${rocYm(ly.ym)}`, `${fmt(num(ly.amount) / 1e5, 1)} 億`) : '');
  }
  const fh = $('[data-sc-fin]', body);
  if (fh && Array.isArray(d.fin) && d.fin.length) {
    fh.innerHTML = `<div class="sc-sec"><div class="sc-title">財報（累計）</div>${d.fin.slice(0, 4).map(f => kv(`${f.fy} 年 Q1–Q${f.q}`, `EPS ${fmtMax(f.eps_cum, 2)}${isNum(f.revenue) ? `　營收 ${fmt(num(f.revenue) / 1e5, 1)} 億` : ''}`)).join('')}\n      <p class="sub muted">累計是年初到該季的合計，不是單季。用來檢查上面的預估合不合理——\n        已經賺到的如果比整年預估還多，那個預估就有問題。</p></div>`;
  }
}
