import { ALERT_LABEL } from '../alerts.js';

import { $, $$, esc, fmt, fmtMax, isNum, norm, num, plClass, sb, signed, state, toast } from '../core.js';

import { heldSymbols, idxRatio, usIdxRatio } from '../portfolio.js';

import { bindStockOpen } from './stock.js';

const SCREEN_DEFAULT = {
  beat: true,
  covered: false,
  clean: true,
  drop: 20,
  peMax: 0,
  growth: null,
  q: '',
  sort: 'drop'
};

const SCREEN_SORT = [ [ 'drop', '跌最多' ], [ 'ratio', '報酬/波動' ], [ 'pe', '本益比' ], [ 'growth', '營收成長' ] ];

let screenSeq = 0;

async function runScreen(mk, f) {
  const {data: data, error: error} = await sb.rpc('screen_stocks', {
    p_market: mk,
    p_beat: !!f.beat,
    p_covered: !!f.covered,
    p_clean: !!f.clean,
    p_drop: num(f.drop),
    p_pe_max: num(f.peMax),
    p_growth: isNum(f.growth) && f.growth !== '' ? num(f.growth) : null,
    p_q: (f.q || '').trim() || null,
    p_sort: f.sort,
    p_limit: 60
  });
  if (error) throw error;
  return data ?? [];
}

export function renderScreener(host, mk) {
  const f = {
    ...SCREEN_DEFAULT,
    ...state.screen || {}
  };
  state.screen = f;
  const held = mk === 'us' ? new Set(state.us.map(s => norm(s.symbol))) : heldSymbols();
  const bench = mk === 'us' ? usIdxRatio() : idxRatio();
  const rows = state.screenRows || [];
  const total = rows.length ? num(rows[0].total) : 0;
  const chk = (k, label, hint) => `<label class="screen-chk">\n    <input type="checkbox" data-sc="${k}" ${f[k] ? 'checked' : ''}>\n    <span>${label}${hint ? `<span class="sub muted">　${hint}</span>` : ''}</span></label>`;
  const open = !!state.screenOpen;
  const summary = [ f.beat ? `贏過${mk === 'us' ? 'NDX' : '大盤'}` : null, num(f.drop) > 0 ? `跌${fmt(f.drop)}%以上` : null, f.covered ? '有分析師' : null, mk === 'tw' && f.clean ? '排除警示' : null, num(f.peMax) > 0 ? `本益比≤${fmt(f.peMax)}` : null, isNum(f.growth) && f.growth !== null && f.growth !== '' ? `成長≥${fmt(f.growth)}%` : null ].filter(Boolean);
  host.innerHTML = `\n    <div class="card">\n      <div class="row-between">\n        <span class="list-title" role="heading" aria-level="2">選股<span class="muted sub">　${mk === 'us' ? '美股' : '台股'}全市場</span></span>\n        <span class="sub muted" data-screen-count>${state.screenBusy ? '篩選中…' : `${fmt(total)} 檔符合${total > rows.length ? `，顯示前 ${fmt(rows.length)} 檔` : ''}`}</span>\n      </div>\n      <label class="screen-q">\n        <input type="search" data-sc-q value="${esc(f.q || '')}" enterkeyhint="search"\n          placeholder="${mk === 'us' ? '搜尋代號、名稱、族群、產業、業務' : '搜尋代號、名稱、族群、主要經營業務'}">\n      </label>\n      <button type="button" class="screen-toggle" data-sc-open aria-expanded="${open}">\n        <span>${summary.length ? esc(summary.join('・')) : '沒有設任何條件'}</span>\n        <span class="chev">${open ? '收起' : '改條件'}</span>\n      </button>\n      <div class="screen-form" ${open ? '' : 'hidden'}>\n        ${chk('beat', `報酬/波動贏過${mk === 'us' ? '那斯達克 100' : '加權指數'}`, isNum(bench) ? `>${fmtMax(bench, 2)}` : '')}\n        ${chk('covered', '至少三位分析師', '避開沒人看的')}\n        ${mk === 'tw' ? chk('clean', '排除處置與注意股', '進去會卡住') : ''}\n        <div class="screen-nums">\n          <label>離高點跌<input type="number" data-sc-n="drop" value="${esc(f.drop)}"\n            min="0" max="90" step="5" inputmode="decimal"><span>%</span></label>\n          <label>本益比≤<input type="number" data-sc-n="peMax" value="${esc(f.peMax)}"\n            min="0" step="5" inputmode="decimal" placeholder="不限"><span>x</span></label>\n          <label>成長≥<input type="number" data-sc-n="growth"\n            value="${f.growth === null ? '' : esc(f.growth)}" step="10" inputmode="decimal"\n            placeholder="不限"><span>%</span></label>\n        </div>\n        <p class="sub muted">你說過的策略是<b>在下跌中買好公司</b>——贏得過大盤、離高點夠遠、\n          有人在報而且沒被盯上，就是這三格。\n          ${mk === 'us' ? '池子是日成交額 <b>2,000 萬美元</b>以上的股票，成長率是<b>明年營收預估</b>（前瞻）。' : '池子是<b>全市場</b>有公告月營收的普通股，成長率是<b>月營收年增</b>（已發生）。'}\n          ${mk === 'tw' ? '搜尋吃的是公司申報的業務，所以想找「小金居」就搜<b>銅箔</b>。' : ''}</p>\n      </div>\n      <div class="seg nav-seg sort-seg">${SCREEN_SORT.map(([v, l]) => `<label><input type="radio" name="scsort" value="${v}" ${f.sort === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div>\n    </div>\n    ${rows.length ? `<div class="card list">${rows.map(r => `\n      <div class="line member" role="button" tabindex="0" data-stock="${mk}:${esc(norm(r.symbol))}">\n        <div class="row-between">\n          <span>${esc(r.symbol)} ${esc(r.name || '')}${held.has(norm(r.symbol)) ? '<span class="badge day-badge">持有</span>' : ''}${r.story ? `<span class="badge story-badge">${esc(String(r.story).split(' ')[0])}</span>` : ''}${r.alert_kind ? `<span class="badge alert-${esc(r.alert_kind)}">${ALERT_LABEL[r.alert_kind] || ''}</span>` : ''}</span>\n          <span class="${plClass(num(r.drop_pct))}">${isNum(r.drop_pct) ? signed(num(r.drop_pct) * 100, 0) + '%' : '–'}<span class="sub muted"> 距高點</span></span>\n        </div>\n        <div class="row-between sub muted">\n          <span>${mk === 'us' ? '$' : ''}${fmtMax(r.price, 2)}　三年區間 ${fmtMax(r.lo3y, 1)}–${fmtMax(r.hi3y, 1)}</span>\n          <span>報酬/波動 <b class="${isNum(r.ratio) && isNum(bench) && num(r.ratio) > bench ? 'gain' : ''}">${fmtMax(r.ratio, 2)}</b></span>\n        </div>\n        <div class="row-between sub muted">\n          <span>${isNum(r.pe) ? `本益比 ${fmtMax(r.pe, 1)}x<span class="muted">（${esc(r.pe_src || '')}${r.fy ? ' ' + String(r.fy).slice(2) : ''}）</span>` : '無本益比'}${num(r.analysts) > 0 ? `　${fmt(r.analysts)} 位` : ''}</span>\n          <span>${mk === 'us' ? '明年營收' : '營收年增'} <span class="${plClass(num(r.growth))}">${isNum(r.growth) ? signed(num(r.growth) * 100, 0) + '%' : '–'}</span></span>\n        </div>\n        <div class="sub muted ellip">${(() => {
    const desc = (r.business || r.industry || '').trim();
    const parts = [ r.themes, desc.length > 30 ? desc.slice(0, 30) + '…' : desc ].filter(Boolean);
    return esc(parts.join('　'));
  })()}</div>\n      </div>`).join('')}</div>` : `<div class="card"><p class="muted">${state.screenBusy ? '篩選中…' : '沒有符合的。條件放寬一點——通常是「跌幅」設太深了。'}</p></div>`}\n    <p class="hint"><b>這頁挑出來的是候選，不是買進訊號。</b>\n      跌得深有兩種原因：被錯殺，或是基本面真的壞了，這頁分不出來，要自己點進去看營收與預估。\n      「距高點」用的是三年最高收盤，跟波動、報酬取自同一份 Yahoo 日線，所以一定一致。\n      ${mk === 'tw' ? '本益比優先用分析師預估，沒有預估的退回官方每日公告的近四季，括號裡會標是哪一種。' + '台股只有大約六成有人覆蓋，勾「至少三位分析師」會少掉很多檔，那是正常的。' : '本益比是明年預估。池子已經先用流動性篩過，太冷門的不會出現在這裡。'}\n      報酬/波動需要三年日線，<b>上市未滿兩年的算不出來，會被「贏過大盤」這個條件濾掉</b>。</p>`;
  const refire = () => renderScreener(host, mk);
  $$('[data-sc]', host).forEach(c => c.onchange = () => {
    state.screen = {
      ...state.screen,
      [c.dataset.sc]: c.checked
    };
    loadScreen(host, mk);
  });
  $$('[data-sc-n]', host).forEach(i => i.onchange = () => {
    const v = i.value === '' ? null : num(i.value);
    state.screen = {
      ...state.screen,
      [i.dataset.scN]: v
    };
    loadScreen(host, mk);
  });
  $$('input[name=scsort]', host).forEach(r => r.onchange = () => {
    state.screen = {
      ...state.screen,
      sort: r.value
    };
    loadScreen(host, mk);
  });
  const tg = $('[data-sc-open]', host);
  if (tg) tg.onclick = () => {
    state.screenOpen = !state.screenOpen;
    refire();
  };
  const q = $('[data-sc-q]', host);
  if (q) {
    let timer = null;
    const fire = () => {
      clearTimeout(timer);
      state.screen = {
        ...state.screen,
        q: q.value
      };
      loadScreen(host, mk, () => {
        const el = $('[data-sc-q]', host);
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    };
    q.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(fire, 400);
    };
    q.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        fire();
      }
    };
  }
  bindStockOpen(host);
  return refire;
}

export async function loadScreen(host, mk, after) {
  const seq = ++screenSeq;
  state.screenBusy = true;
  const count = $('[data-screen-count]', host);
  if (count) count.textContent = '篩選中…';
  try {
    const rows = await runScreen(mk, state.screen || SCREEN_DEFAULT);
    if (seq !== screenSeq) return;
    state.screenRows = rows;
  } catch (e) {
    if (seq !== screenSeq) return;
    state.screenRows = [];
    toast(e.message || '篩選失敗');
  } finally {
    if (seq === screenSeq) {
      state.screenBusy = false;
      renderScreener(host, mk);
      if (after) after();
    }
  }
}
