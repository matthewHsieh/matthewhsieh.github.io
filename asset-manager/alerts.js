import { esc, fmt, fmtMax, isNum, norm, num, state, stripTags, todayISO } from './core.js';

import { heldSymbols } from './portfolio.js';

import { resolveTwSymbol } from './symbols.js';

const SEP = '　';

const STREAK_LIMIT = {
  twse: [ 3, 5 ],
  tpex: [ 5, 5 ]
};

export function dispCountdown(al) {
  const [first, second] = STREAK_LIMIT[String(al?.src || '').toLowerCase()] || [ 3, 5 ];
  const streak = num(al?.streak), win10 = num(al?.win10), lastRn = num(al?.last_rn);
  const bits = [];
  if (streak > 0) {
    if (lastRn === 1) {
      const left = (streak >= first ? second : first) - streak;
      bits.push(`連續 ${fmt(streak)} 次` + (left > 0 ? `，再 ${fmt(left)} 次就處置` : '，已達門檻'));
    } else {
      bits.push(`連續 ${fmt(streak)} 次（已中斷 ${fmt(lastRn - 1)} 個營業日，時鐘重設）`);
    }
  }
  if (win10 > 0) bits.push(`十個營業日內 ${fmt(win10)}／6 次` + (win10 >= 6 ? '（已達門檻）' : ''));
  return bits.join(SEP);
}

function marginNote(sym) {
  const row = (state.futMargin || []).find(m => String(m.symbol) === String(sym));
  const im = num(row?.im_rate);
  if (!(im > 0)) return '';
  const held = (state.futures || []).some(f => String(f.symbol) === String(sym) && num(f.lots) > 0);
  const top = im >= .459 - 1e-9;
  return `原始保證金費率 <b>${fmtMax(im * 100, 2)}%</b>` + (top ? '（已是全市場最高的那一格，沒有進一步調升空間）' : `，被處置可能調到 <b>${fmtMax(Math.min(im * 2, .459) * 100, 2)}%</b>`) + (held ? SEP + '<b>你持有這一檔的期貨</b>' : '');
}

export const ALERT_LABEL = {
  punish: '處置中',
  near: '快達處置標準',
  notice: '注意股'
};

export const alertOf = sym => {
  const k = resolveTwSymbol(sym);
  return k ? state.alerts.find(a => norm(a.symbol) === k) || null : null;
};

export function alertLine(a) {
  if (a.kind === 'punish') {
    const days = a.end_d ? Math.round((new Date(a.end_d + 'T00:00:00') - new Date(todayISO() + 'T00:00:00')) / 864e5) : null;
    const left = days === null ? '' : days < 0 ? '（已結束）' : days === 0 ? '（今天最後一天）' : `（還有 ${fmt(days)} 天）`;
    const bits = [ `${a.start_d || ''} ～ ${a.end_d || ''}${left}` ];
    if (isNum(a.match_min)) bits.push(`人工撮合，約每 ${fmt(a.match_min)} 分鐘一次`); else bits.push('人工撮合');
    bits.push(num(a.prepay_lots) > 0 ? `單筆 ${fmt(a.prepay_lots)} 張以上要圈存（先付全部價金／先有券）` : '所有委託都要圈存（先付全部價金／先有券）');
    const mn = marginNote(a.symbol);
    if (mn) bits.push(mn);
    return bits.join('　');
  }
  const cd = dispCountdown(a);
  const why = stripTags(a.reason) || (num(a.notices) > 0 ? `最近 30 天上過 ${fmt(a.notices)} 次注意` : '');
  const tail = [ cd, why ].filter(Boolean).join(SEP);
  if (tail) return tail;
  return a.kind === 'near' ? '注意次數已經逼近處置門檻，隨時可能被處置' : '最近上過注意交易資訊';
}

export const alertBadge = a => a ? `<span class="badge alert-${esc(a.kind)}">${ALERT_LABEL[a.kind] || '警示'}</span>` : '';

export function heldAlerts() {
  const out = [];
  for (const sym of heldSymbols()) {
    const a = alertOf(sym);
    if (a) out.push(a);
  }
  return out.sort((x, y) => (y.kind === 'punish') - (x.kind === 'punish'));
}
