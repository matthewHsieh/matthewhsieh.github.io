import { $, $$, esc, fmt, isNum, num, plClass, signed, state, todayISO } from '../core.js';

import { editJournal, editRule } from '../forms.js';

import { loadSeries } from '../risk.js';

import { breaksOn, listExposure, offListCap, offListPicks } from '../rules.js';

const SCORE_DAYS = 20;

const SCORE_MIN_N = 30;

function scorePick(p, series) {
  const s = series.get(p.key), ix = series.get('TAIEX');
  if (!s?.days?.length || !ix?.days?.length) return null;
  const d0 = Math.round(Date.parse(`${p.date}T00:00:00Z`) / 864e5);
  const im = new Map(ix.days.map((d, i) => [ d, ix.rets[i] ]));
  let rs = 0, ri = 0, n = 0;
  for (let i = 0; i < s.days.length && n < SCORE_DAYS; i += 1) {
    if (s.days[i] <= d0) continue;
    rs += num(s.rets[i]);
    ri += num(im.get(s.days[i]));
    n += 1;
  }
  return {
    n: n,
    stock: Math.exp(rs) - 1,
    idx: Math.exp(ri) - 1,
    excess: Math.exp(rs) - Math.exp(ri)
  };
}

export function scoreSummary(picks, series) {
  const rows = picks.map(p => ({
    p: p,
    s: scorePick(p, series)
  }));
  const done = rows.filter(r => r.s && r.s.n >= SCORE_DAYS);
  const avg = done.length ? done.reduce((a, r) => a + r.s.excess, 0) / done.length : null;
  const hit = done.length ? done.filter(r => r.s.excess > 0).length / done.length : null;
  return {
    rows: rows,
    done: done,
    avg: avg,
    hit: hit
  };
}

async function fillScores(el) {
  const box = $('#offlist-scores', el);
  if (!box) return;
  const picks = offListPicks();
  if (!picks.length) {
    box.innerHTML = '<p class="muted">還沒有名單外的買進。每一筆名單外、留過夜的買進都會記在這裡。</p>';
    return;
  }
  let series;
  try {
    series = await loadSeries([ ...new Set(picks.map(p => p.key)) ]);
  } catch {
    box.innerHTML = '<p class="muted">報酬資料載入失敗，重新整理再試一次。</p>';
    return;
  }
  const {rows: rows, done: done, avg: avg, hit: hit} = scoreSummary(picks, series);
  const pc = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
  box.innerHTML = `\n    <div class="grid3">\n      <div class="stat"><div class="label">滿 ${SCORE_DAYS} 天的筆數</div><div class="value">${fmt(done.length)} / ${SCORE_MIN_N}</div></div>\n      <div class="stat"><div class="label">平均贏大盤</div><div class="value ${avg === null ? '' : plClass(avg)}">${avg === null ? '–' : pc(avg)}</div></div>\n      <div class="stat"><div class="label">贏的比例</div><div class="value">${hit === null ? '–' : `${fmt(hit * 100)}%`}</div></div>\n    </div>\n    ${rows.map(({p: p, s: s}) => `<div class="row-between line">\n      <span>${esc(p.date)} ${esc(p.label)}<br><span class="sub muted">${s ? s.n >= SCORE_DAYS ? `${SCORE_DAYS} 天：股票 ${pc(s.stock)}、加權 ${pc(s.idx)}` : `第 ${fmt(s.n)}/${SCORE_DAYS} 天：股票 ${pc(s.stock)}、加權 ${pc(s.idx)}` : '這一檔沒有報酬資料'}</span></span>\n      <span class="${s ? plClass(s.excess) : ''}">${s ? pc(s.excess) : '–'}</span></div>`).join('')}\n    <p class="hint">報酬從買進當天的收盤算起，減掉同一段時間的加權指數。滿 ${SCORE_MIN_N} 筆、平均是正的，\n      才算證明你的判斷有用，那時候再談放大名單外的額度。當天就賣掉的、家人委託的、美股不算。</p>`;
}

function offListLine() {
  const le = listExposure();
  const cap = offListCap();
  if (!le || cap === null) return '';
  const offs = le.rows.filter(r => r.where === 'off').sort((a, b) => b.v - a.v);
  const over = le.share > cap + 1e-9;
  return `<div class="row-between line"><span>名單外部位（${esc(le.rot.period)} 那一期）<br><span class="sub muted">${offs.length ? offs.map(r => `${esc(r.label)}${r.est ? '（估計）' : ''}`).join('、') : '沒有'}</span></span>\n    <span class="${over ? 'loss' : ''}"><b>${(le.share * 100).toFixed(1)}%</b> / ${(cap * 100).toFixed(0)}%</span></div>`;
}

function cleanStreak() {
  let n = 0;
  for (const d of state.journalDays) {
    if (num(d.trades) === 0) continue;
    if (breaksOn(d.d).length) break;
    n += 1;
  }
  return n;
}

export function renderJournal(el) {
  const today = todayISO();
  const days = state.journalDays;
  const todayRow = days.find(d => d.d === today);
  const tb = breaksOn(today);
  const streak = cleanStreak();
  const brokenKinds = new Set(tb.map(x => x.kind));
  const past = days.filter(d => d.d !== today);
  el.innerHTML = `\n    <div class="card">\n      <div class="row-between">\n        <span class="list-title" role="heading" aria-level="2">${esc(today)}</span>\n        <span class="${plClass(num(todayRow?.realized))}">${signed(num(todayRow?.realized))}</span>\n      </div>\n      <div class="row-between sub muted">\n        <span>${fmt(num(todayRow?.trades))} 筆交易・當沖 ${fmt(num(todayRow?.day_trades))} 筆</span>\n        <span class="streak">${streak > 0 ? `連續 ${fmt(streak)} 個交易日沒違規` : '今天重新開始'}</span>\n      </div>\n      ${tb.length ? `<div class="breaks">${tb.map(x => `<div class="break-item"><b>${esc(x.text)}</b>${x.detail ? `<br><span class="muted">${esc(x.detail)}</span>` : ''}</div>`).join('')}</div>` : '<p class="sub" style="margin-top:8px">今天沒有偵測到違規。</p>'}\n      ${todayRow?.body ? `<div class="journal-body">${esc(todayRow.body)}</div>` : ''}\n      <button type="button" class="primary block" data-journal="${esc(today)}">${todayRow?.body ? '編輯今天的心得' : '寫今天的心得'}</button>\n    </div>\n\n    <div class="card">\n      <div class="row-between">\n        <span class="list-title" role="heading" aria-level="2">我的規則</span>\n        <button type="button" class="link" data-add-rule>＋ 新增</button>\n      </div>\n      ${state.rules.length ? state.rules.map(r => `<div class="rule${brokenKinds.has(r.kind) ? ' broken' : ''}" data-rule="${esc(r.id)}">\n            <div class="rule-title">${esc(r.title)}${brokenKinds.has(r.kind) ? '<span class="badge warn-badge">今天違反</span>' : ''}</div>\n            ${r.detail ? `<div class="rule-detail">${esc(r.detail)}</div>` : ''}\n            <div class="rule-since">自 ${esc(r.started_on)}　已經 ${fmt(Math.max(0, Math.round((Date.parse(today) - Date.parse(r.started_on)) / 864e5)))} 天</div>\n          </div>`).join('') : '<p class="muted">還沒有規則。</p>'}\n      ${offListLine()}\n      <p class="hint">規則不會擋住你存檔，那是你的錢、你的帳。\n        <b>系統跟券商的下單 App 沒有連線</b>，所以擋不到你下單，只能在你回來記錄時算給你看。\n        像「選擇權只做避險」「當沖一次一檔」「單檔上限」這種，\n        從記錄下來的資料就算得出來，會標「今天違反」並累計；\n        而「不放空當天強勢股」這種要看盤中強弱的，事後無從判斷，只能當提醒靠自己記得。</p>\n    </div>\n\n\n    <div class="card">\n      <div class="list-title" role="heading" aria-level="2">空單守則</div>\n      <p class="sub"><b>只有兩種空單，先分清楚是哪一種再下單。</b></p>\n      <p class="sub"><b>① 避險空單</b>：手上有個股被跌停鎖住、或怕隔夜跳空時用。</p>\n      <ul class="sub">\n        <li>只用<b>微台</b>（顆粒細、永遠有量）。<b>下單前確認商品是 TMF 微台</b>，不是大台。</li>\n        <li>口數 ＝ 多單的大盤等效 ÷（指數 × 10），四捨五入；<b>不能超過多單</b>，超過就變成方向性空單。</li>\n        <li>多單賣掉的那一刻，<b>空單一起平</b>。總覽頁會提醒「避險變裸空」。</li>\n      </ul>\n      <p class="sub"><b>② 方向性空單（開盤空）</b>：十年回測每次 +0.09%、只在空頭年賺錢。</p>\n      <ul class="sub">\n        <li>三個條件都成立才做：前一天收盤在<b>月線之下</b>、前一天波動在近 250 天排名 &gt; 40%、<b>08:45～09:00 收黑</b>。</li>\n        <li>09:00 進場，<b>微台 2～3 口</b>，不加碼、不攤平。</li>\n        <li><b>停損 1%</b>：15 分 K 收盤超過進場價 +1% 就出。沒停損就 13:40 左右全平，<b>不留夜盤</b>。</li>\n        <li>沒有停利，讓大跌日跑完。</li>\n      </ul>\n      <p class="sub"><b>兩種都不做的事</b>：不放空當天強勢的個股；不在急拉之後追空；空單被軋時不加碼。</p>\n      <p class="hint">App 會在你記錄大盤空單時檢查：開完之後如果變成淨空、而加權在月線之上，就記一筆違規（short_trend）。\n        當天平倉、1% 停損這兩件事進場時看不到，要靠這張卡跟收盤前的自己。</p>\n    </div>\n\n    ${offListCap() !== null ? `<div class="card">\n      <div class="list-title" role="heading" aria-level="2">名單外自選記分板</div>\n      <div id="offlist-scores"><p class="muted">計算中…</p></div>\n    </div>` : ''}\n\n    <div class="card">\n      <div class="list-title" role="heading" aria-level="2">過去的日子</div>\n      ${past.length ? past.map(d => {
    const b = breaksOn(d.d);
    return `<div class="journal-day" data-journal="${esc(d.d)}">\n              <div class="row-between">\n                <span>${esc(d.d)}${b.length ? `<span class="badge warn-badge">${fmt(b.length)} 項違規</span>` : ''}${d.followed ? '<span class="badge day-badge">守住</span>' : ''}</span>\n                <span class="${plClass(num(d.realized))}">${signed(num(d.realized))}</span>\n              </div>\n              <div class="row-between sub muted">\n                <span>${fmt(num(d.trades))} 筆・當沖 ${fmt(num(d.day_trades))}${num(d.opt_pl) !== 0 ? `・選擇權 ${signed(num(d.opt_pl))}` : ''}</span>\n                <span>${isNum(d.mood) ? `紀律 ${fmt(d.mood)}/5` : ''}</span>\n              </div>\n              ${d.body ? `<div class="journal-body">${esc(d.body)}</div>` : '<div class="sub muted">（沒寫）</div>'}\n            </div>`;
  }).join('') : '<p class="muted">還沒有紀錄。每天寫一則，三個月後回頭看會很有用。</p>'}\n    </div>`;
  $$('[data-journal]', el).forEach(b => b.onclick = () => editJournal(b.dataset.journal));
  $$('[data-rule]', el).forEach(b => b.onclick = () => editRule(state.rules.find(r => r.id === b.dataset.rule)));
  const add = $('[data-add-rule]', el);
  if (add) add.onclick = e => {
    e.stopPropagation();
    editRule(null);
  };
  fillScores(el);
}
