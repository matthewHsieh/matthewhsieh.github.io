import { btrimEq, fmt, fmtMax, isNum, norm, num, state, todayISO } from './core.js';
import { OPT_SIZE, USOPT_SIZE, cpLabel, optForwardInfo, optSettleISO, usExposureUsd, usLeverage, usOptDeltaFrom, warExposure, warValue } from './instruments.js';
import { LEV_CAP, idxLevNow } from './leverage.js';
import { futPx, pxOf } from './live.js';
import { compute } from './portfolio.js';
import { exposureRows, marginState } from './risk.js';
import { TW_STOCKS, indexProduct, resolveTwSymbol, tradeKey } from './symbols.js';

// ------------------------------------------------------------
// 紀律規則
//   規則存在資料庫（rules 表），是使用者資料，程式更新不會動它。
//   這裡只負責「在記錄交易的當下」把違規算出來並顯示。
//   **刻意不阻止存檔**——那是他的錢、他的帳；但違規會被記下來，
//   而且每天在心得頁攤開來。手癢發生在下單那一刻，不是寫日誌的時候。
// ------------------------------------------------------------
export const activeRule = (kind) => state.rules.find((r) => r.kind === kind && r.active) || null;

// 今天各標的的當沖淨部位。歸零才算「沖完」。
export function dayNet(dateISO, market, extra) {
  const net = new Map();
  const feed = extra ? [...state.trades, extra] : state.trades;
  for (const t of feed) {
    if (!t.is_day_trade || t.trade_date !== dateISO || t.market !== market) continue;
    const k = market === 'tw' ? resolveTwSymbol(t.symbol) : tradeKey(t);
    net.set(k, num(net.get(k)) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
  }
  for (const [k, v] of [...net]) if (Math.abs(v) < 1e-9) net.delete(k);
  return net;
}

// ------------------------------------------------------------
// 買 call 的兩個例外
//
//   原本這條是一刀切的「只准 buy put 與 sell call」。但被它擋掉的買 call
//   其實是兩種完全不同的東西：
//     1. 結算日那張價外彩券——這個才是真正要戒的破口；
//     2. 深度價內的 call——delta 接近 1，付出去的錢幾乎全是內含價值，
//        功能上等於一口有最大損失上限的期貨多單，時間價值幾乎不吃。
//   第 2 種跟他要戒的毛病無關，所以解開。第 1 種也解開，但**用錢包關住**。
//
//   兩種都吃同一個當日額度：OPT_CALL_BUDGET，加上當天已經實現的獲利。
//   **賠錢的日子額度不會變大**——「先賺錢才能加碼」才是這條的重點，
//   不然解 ban 就只是把破口改成有上限的破口。
// ------------------------------------------------------------
export const OPT_ITM_DEEP = 0.01;       // 履約價要比遠期指數低 1% 以上才算深度價內
export const OPT_CALL_BUDGET = 40000;   // 預設當日額度，規則列的 amount 可以蓋掉

const optPremium = (t, q) => num(q === undefined ? t.quantity : q) * num(t.price) * OPT_SIZE;

// ------------------------------------------------------------
// 平倉不是新的賭注
//
//   買權價差要退出的時候，賣出的那一腳得「買回來」。可是那筆在資料上
//   就是一筆「買進買權」，於是被這條規則當成破戒擋下來——
//   **他做的是減少風險的動作，卻被記成違規。**
//   2026-09-17 收掉 45500/46800 價差時就發生了。
//
//   判斷方式不用他自己選，資料本來就知道：
//     已存檔的交易有 prev_shares（平倉前的淨口數，空方是負的）；
//     還沒存檔的就去看 state.options 裡同一個到期別、同履約價、同買賣權的部位。
//   方向相反才算平倉，而且只算平掉的那幾口——
//   買 10 口去平 5 口的空單，剩下的 5 口是真的新倉，照樣要檢查。
// ------------------------------------------------------------
function closingLots(t) {
  const dir = t.side === 'buy' ? 1 : -1;
  let prev = null;
  if (isNum(t.prev_shares)) prev = num(t.prev_shares);
  else {
    const pos = (state.options || []).find((o) => String(o.expiry) === String(t.opt_expiry)
      && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp);
    if (pos) prev = pos.side === 'short' ? -num(pos.lots) : num(pos.lots);
  }
  if (prev === null || Math.sign(prev) !== -dir) return 0;
  return Math.min(num(t.quantity), Math.abs(prev));
}

// 真正屬於「新開倉」的口數
const openingLots = (t) => Math.max(0, num(t.quantity) - closingLots(t));

const isBuyCall = (t) => t.market === 'option' && t.side === 'buy' && t.opt_cp === 'call';
const isSellPut = (t) => t.market === 'option' && t.side === 'sell' && t.opt_cp === 'put';

// before 是 created_at 的界線：回頭檢討時只算排在它前面的，
// 記錄新交易時傳 null（今天已經存檔的全部都算在它前面）。
const earlier = (t, before) => !before || String(t.created_at) < String(before);

// ------------------------------------------------------------
// 不當沖：買進的至少隔天才能賣
//
//   2026-09-23 立的。九月現股當沖 −17 萬、個股期貨＋選擇權 −127 萬，
//   六、七月各爆倉一次之後變成下殺不敢放、上漲急著跑。他自己的結論是
//   「心態恢復之前沒有資格玩短線」。
//
//   兩種情況算違規，資料本來就分得出來：
//     1. 交易勾了「當沖」——最直接；
//     2. 沒勾，但同一天同一檔已經有反向的交易（先買後賣，或先空後補）。
//        拆成兩筆波段來繞過勾選框，一樣會被抓到。
//   **同一檔**用 tradeKey 判斷：代號與中文名稱解析成同一個，
//   個股期貨看標的與規格，選擇權看到期別／履約價／買賣權。
//   **轉倉不算**：賣近月、買遠月在資料上就是同一天同一檔一買一賣，
//   但那是換合約不是進出，跟紀錄頁的分類用同一個判斷（note 開頭是「轉倉」）。
//
//   手上本來就有的部位、今天又買又賣的，也算。系統分不出賣掉的是哪一批，
//   而「今天買、今天賣」正是這條要戒的動作，寧可多問一次。
// ------------------------------------------------------------
const isRoll = (t) => String(t.note || '').startsWith('轉倉');

// 給違規訊息用的標的名稱
function tradeLabel(t) {
  if (t.market === 'option') return `${t.opt_expiry ?? ''} ${fmt(t.opt_strike)} ${cpLabel(t.opt_cp)}`.trim();
  if (t.market === 'usopt') return `${norm(t.symbol)} ${t.opt_expiry ?? ''} ${fmt(t.opt_strike)} ${t.opt_cp === 'put' ? 'Put' : 'Call'}`;
  if (t.market === 'tw' || t.fut_kind === 'stock') {
    const k = resolveTwSymbol(t.symbol);
    return `${k} ${TW_STOCKS[k] || ''}${t.market === 'futures' ? ' 個股期' : ''}`.trim();
  }
  return String(t.symbol || '').trim();
}

// 同一天、同一檔、方向相反、排在這筆之前的交易
function sameDayReverse(t, before) {
  if (isRoll(t)) return [];
  const key = tradeKey(t);
  return state.trades.filter((x) => x !== t && x.trade_date === t.trade_date && x.side !== t.side
    && !isRoll(x) && earlier(x, before) && tradeKey(x) === key);
}

// 選擇權有自己的規則（opt_crash_call）時，不當沖這條不管選擇權。
//   那條允許「大跌日買 call、當天 13:00 前出場」，這本來就是當沖；
//   兩條一起算的話，照規矩做也會被記成違規，規則就失去意義了。
const optOwnRule = (t) => t.market === 'option' && !!(activeRule('opt_crash_call') || activeRule('opt_budget'));
// 2026-11-17：不當沖只管個股。指數期貨的當沖照「空單守則」（開盤空當天平倉）走，
// 選擇權照固定額度走；兩邊一起算的話，照規矩做也會被記成違規。
const dayExempt = (t) => optOwnRule(t) || (t.market === 'futures' && t.fut_kind !== 'stock');

// 回傳 null 代表這筆沒問題
function dayTradeBreak(t, before) {
  if (dayExempt(t)) return null;
  if (t.is_day_trade) {
    return {
      kind: 'no_day_trade',
      text: `${tradeLabel(t)} 勾了當沖`,
      why: '2026-09-23 發過誓：再也不當沖。短線能力在心態恢復之前沒有資格用，會死，有多少錢都沒用。',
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
    why: '買進的至少要隔天才能賣。沒勾當沖也一樣：同一天同一檔一買一賣就是當沖，只是記成兩筆波段。',
  };
}

// 當天在這筆之前已經實現的損益。
//   **定義要跟心得頁上那個數字一樣**（journal_days 也是直接加 realized_pl），
//   不然畫面說今天賺了兩萬、規則卻說沒賺，使用者無從判斷誰對。
function realizedBefore(dateISO, before) {
  let s = 0;
  for (const t of state.trades) {
    if (t.trade_date !== dateISO || !isNum(t.realized_pl) || !earlier(t, before)) continue;
    s += num(t.realized_pl) * (t.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1);
  }
  return s;
}

// 當天在這筆之前已經花掉的買 call 權利金（違規的那幾筆也算，額度是總量管制）
function callSpentBefore(dateISO, before) {
  let s = 0;
  for (const t of state.trades) {
    if (t.trade_date !== dateISO || !isBuyCall(t) || !earlier(t, before)) continue;
    s += optPremium(t, openingLots(t));      // 回補的那幾口不吃額度
  }
  return s;
}

// 判斷價內程度要用的指數。
//   **優先用交易上記下來的那一個。** 自動抓的那個有兩層問題，而且都往同一邊錯：
//     1. 期交所的每日行情要隔一天才進得來，所以拿到的通常是昨天的；
//     2. **它只有日盤。** 期交所的結算價是日盤收盤價，夜盤（15:00–05:00）
//        的行情完全不在裡面。2026-09-16 日盤收 45,849，夜盤一開盤就 46,250，
//        差 400 點——而「價內 1%」的門檻是 460 點，同一個量級。
//   他常常是夜盤下單、收盤後才回來補紀錄，所以自動值在門檻附近等於擲硬幣。
function fwdFor(t) {
  if (isNum(t.opt_fwd) && num(t.opt_fwd) > 0) return { value: num(t.opt_fwd), as_of: null };
  return optForwardInfo(t.opt_expiry);
}

// 用的是自動值就要講出它是哪一天、哪一盤，不然誤判看起來就只是「系統壞了」
const autoNote = (f) => (f && f.as_of ? `${f.as_of} 日盤結算的` : '');

// 這口買 call 符合哪一種豁免
function callExempt(t) {
  const f = fwdFor(t);
  const fwd = f ? f.value : null;
  const k = num(t.opt_strike);
  const settle = optSettleISO(t.opt_expiry);
  if (isNum(fwd) && k > 0 && k <= num(fwd) * (1 - OPT_ITM_DEEP)) {
    return { how: 'deep', note: `深度價內（履約 ${fmt(k)}、指數 ${fmt(fwd)}，價內 ${fmt(num(fwd) - k)} 點）` };
  }
  if (settle && settle === t.trade_date) return { how: 'settle', note: `${settle} 今天結算` };
  return { how: null, fwd, auto: autoNote(f), strike: k, settle };
}

// 買 call 的判定。回傳 null 代表這筆沒問題。
function buyCallBreak(t, rule, before, open) {
  const ex = callExempt(t);
  if (!ex.how) {
    // 價內是負的就要講成「價外」。寫成「只價內 -1,070 點」沒有人看得懂。
    const into = num(ex.fwd) - ex.strike;
    const gap = isNum(ex.fwd) && ex.strike > 0
      ? `履約 ${fmt(ex.strike)}、${ex.auto}指數 ${fmt(ex.fwd)}，${
        into >= 0 ? `只價內 ${fmt(into)} 點` : `還價外 ${fmt(-into)} 點`}`
      : '抓不到指數，一律當成不符合';
    return {
      kind: 'opt_only_hedge',
      text: '買進買權違反「只做 buy put 與 sell call」',
      reason: '既不是深度價內，也不是今天結算',
      why: `只有兩種買 call 解 ban：深度價內（比指數低 ${fmt(OPT_ITM_DEEP * 100)}% 以上）`
        + `，或今天就結算的合約。這口 ${gap}${ex.settle ? `、最後交易日 ${ex.settle}` : ''}。`
        + `${ex.auto ? '　期交所的結算價只有日盤，夜盤的行情它看不到；夜盤下的單請在表單上把「當時的指數」填進去。' : ''}`,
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
      why: `額度是 ${fmt(base)} 元${earned > 0
        ? `，加上今天已經實現的 ${fmt(earned)} 元`
        : '；今天還沒有已實現獲利，額度就不會變大'}。賺到的才能打進去，賠錢的日子不行。`,
    };
  }
  return null;
}

// 給表單預覽用：解 ban 的那幾口也要看得到理由與剩餘額度，
// 不然畫面上什麼都沒出現，會以為規則根本沒在跑。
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
  if (spent > budget + 1e-6) return null;   // 超額的話由 checkRules 出面講
  return `${ex.note}　權利金 ${fmt(spent)} ／ 額度 ${fmt(budget)} 元`
    + `${earned > 0 ? `（含今天已實現的 ${fmt(earned)}）` : ''}`;
}

// ------------------------------------------------------------
// 部位大小：單檔上限與總曝險上限
//
//   2026-09-24 立的。前一天南亞個股期 20 口 = 900 萬名目 = 總資產 2.6 倍，
//   跌到 223 那天帳面 −63.6 萬、總資產的 18%，在低點停損；隔天反彈。
//   同一個判斷放 1 口，那天帳面只有 −3.2 萬，根本不會看它。
//   判斷對不對從來不是問題，**部位大到超出心理範圍，出場一定發生在低點。**
//
//   基準用**總資產**不用淨資產：他的淨資產是負的，百分比算不出來，
//   而且桌上的錢就是總資產，虧掉的每一塊都是要還家人的。
//   指數不受單檔上限（0050 / 006208 / 指數期貨），那是設計裡唯一准開槓桿的東西。
//   規則列的 amount：單檔上限填「總資產的百分比」（15 = 15%），
//   總曝險上限填「總資產的倍數」（1 = 100%）。
// ------------------------------------------------------------
const INDEX_ETFS = new Set(['0050', '006208', '00631L', '00675L']);

const isIndexTrade = (t) => (t.market === 'futures' && t.fut_kind !== 'stock')
  || (t.market === 'tw' && INDEX_ETFS.has(norm(t.symbol)));

// 這筆交易的名目金額（台幣）
function tradeNotional(t) {
  const q = num(t.quantity), p = num(t.price);
  if (t.market === 'futures') return q * p * num(t.fut_size || (t.fut_kind === 'stock' ? 2000 : indexProduct(t.symbol)?.size || 0));
  if (t.market === 'us') {
    // **槓桿型 ETF 要乘倍數。** 交易表單上沒有倍數欄，先看手上同一檔部位填的倍數，
    // 沒有就從名稱推（MUU、MRVU 這種 Bull 2X）。不乘的話 2X 的部位在這條規則裡只算一半，
    // 而他 2026-09-24 假期裡想做的正是 MRVU 換 MUU。
    const held = (state.us || []).find((u) => norm(u.symbol) === norm(t.symbol));
    const lev = Math.abs(usLeverage({ leverage: isNum(t.leverage) ? t.leverage : held?.leverage, name: t.name || held?.name }));
    return q * p * (num(state.settings?.usd_twd) || 32) * (lev || 1);
  }
  if (t.market === 'option') return 0;          // 選擇權用 delta 曝險，不在這條的範圍
  if (t.market === 'usopt') return usOptTradeExposure(t);
  return q * p;                                 // 台股、權證
}

// ------------------------------------------------------------
// 美股選擇權這一筆的曝險（台幣）：|delta| × 標的價 × 100 × 口數
//   標的價優先用表單上填的（成交當下），沒填就用手上同一口部位存的，再沒有就用同一檔現股的價。
//   **都沒有的話退回「權利金 × 口數 × 100」**——那會低估（delta 曝險通常是權利金的好幾倍），
//   但比回 0 讓曝險規則整個跳過好。
// ------------------------------------------------------------
function usOptTradeExposure(t) {
  const rate = num(state.settings?.usd_twd) || 32;
  const q = num(t.quantity) * USOPT_SIZE;
  const pos = (state.usOpts || []).find((o) => norm(o.symbol) === norm(t.symbol)
    && btrimEq(o.expiry, t.opt_expiry) && num(o.strike) === num(t.opt_strike) && o.cp === t.opt_cp);
  const held = (state.us || []).find((u) => norm(u.symbol) === norm(t.symbol));
  const s = isNum(t.opt_fwd) && num(t.opt_fwd) > 0 ? num(t.opt_fwd)
    : num(pos?.underlying_px) > 0 ? num(pos.underlying_px)
      : num(held?.price_usd) > 0 ? num(held.price_usd) : null;
  const d = s ? usOptDeltaFrom(s, t.opt_strike, t.price, t.opt_cp) : null;
  if (s && isNum(d)) return Math.abs(d) * s * q * rate;
  return num(t.price) * q * rate;
}

// 同一檔現在的曝險。個股期貨跟現股算同一檔（key 都是代號）。
function symbolExposure(t) {
  const key = t.market === 'us' || t.market === 'usopt' ? norm(t.symbol) : resolveTwSymbol(t.symbol);
  return exposureRows().filter((r) => r.key === key).reduce((a, r) => a + r.exposure, 0);
}

// ------------------------------------------------------------
// 時間閘門：做錯決定之後，不要讓它影響下一個決定
//
//   2026-09-29 用他 208 筆交易（9/08–9/29、15 個交易日）量出來的：
//     78% 的交易發生在前一筆的 5 分鐘內，只有 6% 間隔超過一小時；
//     前一筆實現虧損之後，下一筆的間隔**中位數是 0 分鐘**（35 次裡 29 次在 5 分鐘內）；
//     叢聚（前一筆在 30 分鐘內）的 79 筆合計 −120 萬，孤立的 15 筆 −14 萬；
//     當天交易 ≥8 筆的 11 天合計 −140 萬。
//   **「當天交易筆數」是他最強的單一虧損預測因子**，比任何選股指標都強。
//   所以「下一個決定」根本不是新決定，是同一個情緒事件的延長。
//   文獻：Thaler & Johnson 1990 的 break-even effect（虧損後更願意冒險求回本）、
//   Coval & Shumway 2005（早盤虧損的期貨自營商下午加大風險，而那些交易賠錢）。
//
//   **兩條都只擋開新倉與加碼，減碼與平倉永遠放行。**
//   虧損之後「賣出」是該鼓勵的動作，擋它等於懲罰他做對的事。
//   時間差用 created_at（記錄的時間）算，所以**要先在 App 記、再去券商下單**，
//   事後補記的話這條只會變成統計，不會在決定的當下擋人。
// ------------------------------------------------------------

// 手上這一檔的方向：1 多、−1 空、0 沒有部位
function heldDirection(t) {
  if (t.market === 'futures') {
    const key = t.fut_kind === 'stock' ? resolveTwSymbol(t.symbol) : norm(t.symbol);
    const f = (state.futures || []).find((x) => (x.kind === 'stock' ? resolveTwSymbol(x.symbol) : norm(x.symbol)) === key);
    if (!f) return 0;
    return f.side === 'short' ? -1 : 1;
  }
  if (t.market === 'us') return (state.us || []).some((u) => norm(u.symbol) === norm(t.symbol)) ? 1 : 0;
  if (t.market === 'warrant') return (state.warrants || []).some((w) => norm(w.code) === norm(t.symbol)) ? 1 : 0;
  if (t.market === 'usopt') {
    const o = (state.usOpts || []).find((x) => norm(x.symbol) === norm(t.symbol)
      && btrimEq(x.expiry, t.opt_expiry) && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return !o ? 0 : o.side === 'short' ? -1 : 1;
  }
  return (state.stocks || []).some((s) => resolveTwSymbol(s.symbol) === resolveTwSymbol(t.symbol)) ? 1 : 0;
}

// 這筆是不是在增加曝險。**減碼、平倉、回補一律回 false。**
function isOpening(t) {
  if (t.market === 'option') return openingLots(t) > 1e-9;
  if (isRoll(t)) return false;                      // 轉倉是換合約不是新賭注
  const held = heldDirection(t);
  if (held > 0) return t.side === 'buy';
  if (held < 0) return t.side === 'sell';
  return true;                                      // 沒部位，任何一邊都是開新倉
}

// 當天最後一筆有實現損益的交易是什麼時候
function lastRealizedAt(dateISO) {
  let at = null;
  for (const x of state.trades) {
    if (x.trade_date !== dateISO || !isNum(x.realized_pl) || !x.created_at) continue;
    if (!at || String(x.created_at) > String(at)) at = x.created_at;
  }
  return at;
}

// 當天的「痛」有多大。**不能只看已實現，也不能對未實現太敏感。**
//   2026-09-29 是反例：當天已實現 +30,000（早上賣掉 2 口華新科），
//   但含未實現是 −42 萬，而他下午想加碼金居時 no_open_after_loss 完全不會跳。
//   規則要擋的是「痛到會亂下單」的狀態，那個狀態跟著總損益走，不跟著會計科目走。
//
//   兩個訊號分開判斷，因為性質不同：
//     1. **已實現虧損**：他主動平在虧損的價位，這是刻意的痛，任何金額都算。
//     2. **淨資產相對最近快照的變化**：每天都在跳動，只差 20 元也會是負的，
//        所以要有門檻，否則每個小跌日都跳，警告就變成雜訊。
//        門檻用規則列的 amount，沒填就用總資產的 1%。
//   不把兩者相加：期貨的實現損益要等他手動更新權益數才會進總資產，相加會重複計算。
function dayPain(dateISO) {
  const realized = realizedBefore(dateISO, null);
  let drop = null;
  const snap = (state.snapshots || [])[0];
  if (snap && isNum(snap.net_assets)) {
    const now = num(compute().netAssets);
    if (Number.isFinite(now)) drop = now - num(snap.net_assets);
  }
  return { realized, drop };
}

// ------------------------------------------------------------
// 當週停損（2026-10-27）
//   一天的停損擋得住一天，擋不住「隔天想贏回來」：連續幾天、一天比一天大。
//   當週（台北時間週一起算）已實現累計虧到門檻的那一筆，從它的時間起算 48 小時
//   不開新倉。**週末不算進 48 小時**——週五下午觸發，要停到下週二下午。
//   只看已實現，理由跟 breaksOn 的時間閘門一樣：事後算不出當時的帳面損益。
//   規則開始日之前的交易不算，不然一啟用就被上週的虧損鎖住。
// ------------------------------------------------------------
const TPE = 8 * 3600e3;

function weekStartISO(dateISO) {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;            // 週一 = 0
  return new Date(d.getTime() - dow * 864e5).toISOString().slice(0, 10);
}

// 從 ms 起算加 h 個平日小時（台北時間的週六、週日跳過）
function addWeekdayHours(ms, h) {
  let t = ms, left = h * 3600e3;
  while (left > 0) {
    const local = new Date(t + TPE);
    const nextDay = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - TPE;
    const dow = local.getUTCDay();
    if (dow === 0 || dow === 6) { t = nextDay; continue; }
    const step = Math.min(left, nextDay - t);
    t += step; left -= step;
  }
  return t;
}

const fmtTpe = (ms) => {
  const d = new Date(ms + TPE);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

// atMs 那一刻有沒有在停止期裡。有的話回傳 { from, until, week, acc }
function weekPause(atMs) {
  const rule = activeRule('week_loss_pause');
  if (!rule || !(num(rule.amount) > 0)) return null;
  const floor = -Math.abs(num(rule.amount));
  const rate = num(state.settings.usd_twd);
  const byWeek = new Map();
  for (const x of state.trades) {
    if (!isNum(x.realized_pl) || !x.created_at) continue;
    if (rule.started_on && x.trade_date < rule.started_on) continue;
    const w = weekStartISO(x.trade_date);
    if (!byWeek.has(w)) byWeek.set(w, []);
    byWeek.get(w).push(x);
  }
  let hit = null;
  for (const [week, list] of byWeek) {
    list.sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
    let acc = 0;
    for (const x of list) {
      acc += num(x.realized_pl) * (x.realized_ccy === 'USD' ? rate : 1);
      if (acc > floor + 1e-6) continue;
      const from = Date.parse(x.created_at);
      const until = addWeekdayHours(from, 48);
      if (atMs >= from && atMs < until && (!hit || from > hit.from)) hit = { from, until, week, acc };
      break;                                      // 一週只從第一次觸及門檻起算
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
    why: '一天的停損擋得住一天，擋不住隔天想贏回來。停止期只能減碼、平倉，週末不算進 48 小時。',
  };
}

// ------------------------------------------------------------
// 選擇權只准買 put（2026-10-27）
//   opt_only_hedge 還留著 sell call 與兩種買 call 的例外，這條把它們全部關掉。
//   兩個月的選擇權紀錄裡，一天的結算就能抵掉其他所有交易的獲利；唯一用對的一次
//   是保護既有部位的保險 put。平倉（買回賣出的、賣掉買進的）一樣不擋。
// ------------------------------------------------------------
const isBuyPut = (t) => t.market === 'option' && t.side === 'buy' && t.opt_cp === 'put';
const optAction = (t) => `${t.side === 'buy' ? '買進' : '賣出'}${cpLabel(t.opt_cp)}`;

function putOnlyBreak(t) {
  if (!activeRule('opt_put_only') || t.market !== 'option') return null;
  const opening = openingLots(t);
  if (opening <= 1e-9 || isBuyPut(t)) return null;
  const part = opening < num(t.quantity) ? `（${fmtMax(num(t.quantity) - opening, 2)} 口是平倉，不算）` : '';
  return {
    kind: 'opt_put_only',
    text: `${optAction(t)}違反「選擇權只能買 put 當保險」${part}`,
    reason: `${optAction(t)}沒有例外`,
    why: '買 put 是保險：保護手上的部位，最多就賠權利金。其他的選擇權都是賭注，一天的結算就能抵掉其他所有交易的獲利。',
  };
}

// ------------------------------------------------------------
// 選擇權：大跌日才准買 call，而且用額度關住（2026-10-30）
//
//   取代「只准買 put」。一次全市場恐慌的盤中，他在斷頭賣壓裡買了三次 call，
//   三次都分批出場、在結算前出完——**執行是好的，問題是大小與次數**：
//   三筆的權利金分別是額度的好幾倍。同樣的動作在失控的狀態下會把獲利吐回去，
//   而過去最大的一天虧損就是一次結算。所以這條不禁止判斷，只規定判斷能用多少錢、用幾次：
//     • put 隨時可以買（保險）；不做賣方。
//     • call 只在大跌日：加權當天盤中最低比昨收跌超過 2%。
//     • 一筆權利金不超過規則列的 amount（預設 2 萬）。5 分鐘內連續下的單算同一筆——
//       10 口分三列記也是同一個決定。
//     • 一天最多 2 筆；選擇權當天已實現虧到 amount 就停。
//     • 事後檢討再看兩件事：當天到期的有沒有在 13:00 前出場、權利金跌一半有沒有出場。
//   **平倉永遠放行**，跟其他規則一樣。
//   大跌日要看盤中的加權指數（refresh_live_extra 寫進 market_live 的 idx / TAIEX）。
//   抓不到就不判定：不算違規也不算通過，畫面上說清楚。
// ------------------------------------------------------------
export const OPT_CRASH_PCT = 0.02;
export const OPT_CRASH_BUDGET = 20000;
export const OPT_CRASH_MAX = 2;
const OPT_CRASH_EXIT_MIN = 13 * 60;               // 13:00（台北）
const OPT_CLUSTER_MS = 5 * 60e3;
const pct1 = (x) => `${(x * 100).toFixed(1)}%`;
const byCreated = (a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1);
const tpeMinutes = (iso) => { const d = new Date(Date.parse(iso) + TPE); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// 加權指數在 dateISO 那天：盤中最低與最新，相對昨收。不是那一天的報價就回 null。
export function idxDay(dateISO) {
  const r = (state.marketLive || []).find((x) => x.market === 'idx' && norm(x.symbol) === 'TAIEX');
  if (!r || !isNum(r.price) || !isNum(r.chg)) return null;
  const at = Date.parse(r.at);
  if (!Number.isFinite(at) || new Date(at + TPE).toISOString().slice(0, 10) !== dateISO) return null;
  const prev = num(r.price) - num(r.chg);
  if (!(prev > 0)) return null;
  const low = isNum(r.low) && num(r.low) > 0 ? Math.min(num(r.low), num(r.price)) : num(r.price);
  return { low: low / prev - 1, now: num(r.price) / prev - 1 };
}

// 同一天的選擇權依時間重播：每一列標出開倉幾口、平倉幾口。
//   **事後檢討不能用 openingLots()**：它看 prev_shares 或「現在手上的部位」，
//   當天來回的單部位早就不在了，平倉的那一腳會被當成開新倉（做賣方）。
//   當天以前留下來的部位用 prev_shares 補；沒有就當作 0。
function optReplay(list) {
  const net = new Map();
  return list.map((t) => {
    const k = tradeKey(t);
    if (!net.has(k)) net.set(k, isNum(t.prev_shares) ? num(t.prev_shares) : 0);
    const before = net.get(k), q = num(t.quantity), dir = t.side === 'buy' ? 1 : -1;
    const close = Math.sign(before) === -dir ? Math.min(q, Math.abs(before)) : 0;
    net.set(k, before + dir * q);
    return { t, open: q - close, close };
  });
}

// 開倉的買 call 分成「筆」：跟前一列相隔 5 分鐘以內算同一筆
function callClusters(replayed, anyBuy = false) {
  const out = [];
  for (const r of replayed) {
    const ok = anyBuy ? (r.t.market === 'option' && r.t.side === 'buy') : isBuyCall(r.t);
    if (!ok || r.open <= 1e-9 || !r.t.created_at) continue;
    const at = Date.parse(r.t.created_at);
    const last = out[out.length - 1];
    const prem = optPremium(r.t, r.open);
    if (last && at - last.end <= OPT_CLUSTER_MS) { last.rows.push(r.t); last.end = at; last.prem += prem; }
    else out.push({ start: at, end: at, rows: [r.t], prem });
  }
  return out;
}

// 選擇權在 before 之前已經實現的損益（當天）
function optRealizedBefore(dateISO, before) {
  return state.trades.filter((x) => x.trade_date === dateISO && x.market === 'option'
    && isNum(x.realized_pl) && earlier(x, before)).reduce((a, x) => a + num(x.realized_pl), 0);
}

const crashCap = (rule) => (isNum(rule?.amount) && num(rule.amount) > 0 ? num(rule.amount) : OPT_CRASH_BUDGET);

// ------------------------------------------------------------
// 價差（2026-11-23）
//
//   高 IV 的時候用買權價差抄底，風險已經封頂，
//   App 卻記了兩筆違規——買進那一腳單獨算成全額權利金、賣出那一腳算成「做賣方」。
//   **價差的風險在下單那一刻就封頂了，跟裸賣是兩回事。**
//   所以同一個到期別、同一種買賣權，賣出的口數有買進的口數保護，就是價差：
//     • 不算做賣方；
//     • 額度看「整組最多虧多少」，不是看單腳權利金。
//       每一對（買 KL 權利金 pL、賣 KS 權利金 pS）：
//         最多虧 =（pL − pS）＋ max(0, 買權 KL − KS ／ 賣權 KS − KL)，再乘口數與每點 50 元。
//       借方價差（買權買低賣高）＝ 淨付出；貸方價差（買權賣低買高）＝ 寬度 − 收到的錢。
//   保護可以來自同一筆（5 分鐘內連續下的單）裡的買方腳，也可以來自手上原本就有的買方部位。
//   **沒有保護的賣出照樣是做賣方。**
// ------------------------------------------------------------
const legGroup = (t) => `${norm(t.symbol)}|${String(t.opt_expiry)}|${t.opt_cp}`;
const posGroup = (o) => `${norm(o.contract || 'TXO')}|${String(o.expiry)}|${o.cp}`;

// legs: [{ t, open }]（只看開倉的口數）
//   回傳 loss：配成對的價差＋單獨買方的最多虧損；naked：每一組沒有保護的賣方口數
function spreadLoss(legs) {
  const g = new Map();
  for (const { t, open } of legs) {
    if (!(open > 1e-9)) continue;
    const k = legGroup(t);
    if (!g.has(k)) g.set(k, { L: [], S: [] });
    g.get(k)[t.side === 'buy' ? 'L' : 'S'].push({ k: num(t.opt_strike), p: num(t.price), q: open, cp: t.opt_cp });
  }
  let loss = 0, pairs = 0;
  const naked = new Map();
  for (const [key, { L, S }] of g) {
    for (const s of S) {
      while (s.q > 1e-9) {
        const l = L.filter((x) => x.q > 1e-9).sort((a, b) => Math.abs(a.k - s.k) - Math.abs(b.k - s.k))[0];
        if (!l) { naked.set(key, num(naked.get(key)) + s.q); s.q = 0; break; }
        const q = Math.min(s.q, l.q);
        const width = s.cp === 'call' ? l.k - s.k : s.k - l.k;
        loss += q * OPT_SIZE * Math.max(0, l.p - s.p + Math.max(0, width));
        s.q -= q; l.q -= q; pairs += q;
      }
    }
    for (const l of L) loss += l.q * l.p * OPT_SIZE;
  }
  return { loss, naked, pairs };
}

// 手上原本的部位裡，這一組的淨買方口數（state.options；扣掉 exclude 這幾腳已經存進部位的部分）
function posNetLong(key, exclude = []) {
  let n = 0;
  for (const o of state.options || []) if (posGroup(o) === key) n += (o.side === 'short' ? -1 : 1) * num(o.lots);
  for (const { t, open } of exclude) if (legGroup(t) === key) n -= (t.side === 'buy' ? 1 : -1) * open;
  return n;
}

// 開倉的選擇權（買或賣）分成「筆」：跟前一列相隔 5 分鐘以內算同一筆。
//   每一筆記下開始前每一組的淨口數，事後檢討用來判斷賣方有沒有被原本的買方部位保護
function optClusters(replayed) {
  const out = [], keyNet = new Map();
  const groupNet = () => { const m = new Map(); for (const [k, v] of keyNet) { const g = k.split('§')[1]; m.set(g, num(m.get(g)) + v); } return m; };
  for (const r of replayed) {
    const t = r.t, kk = `${tradeKey(t)}§${legGroup(t)}`;
    if (!keyNet.has(kk)) keyNet.set(kk, isNum(t.prev_shares) ? num(t.prev_shares) : 0);
    if (r.open > 1e-9 && t.created_at) {
      const at = Date.parse(t.created_at);
      const last = out[out.length - 1];
      if (last && at - last.end <= OPT_CLUSTER_MS) { last.legs.push({ t, open: r.open }); last.end = at; }
      else out.push({ start: at, end: at, legs: [{ t, open: r.open }], before: groupNet() });
    }
    keyNet.set(kk, keyNet.get(kk) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
  }
  for (const c of out) {
    const s = spreadLoss(c.legs);
    c.loss = s.loss; c.pairs = s.pairs;
    // 被原本部位保護的賣方：風險是在減少，不算做賣方
    c.uncovered = [...s.naked].filter(([g, q]) => num(c.before.get(g)) + 1e-9 < q);
  }
  return out;
}

// 記錄當下：這一腳跟同一筆裡已經存檔的腳合起來
function spreadAtEntry(t, open) {
  const today = optReplay(state.trades.filter((x) => x.trade_date === t.trade_date && x.market === 'option').sort(byCreated));
  const cl = optClusters(today);
  const last = cl[cl.length - 1];
  const joins = !!last && Date.now() - last.end <= OPT_CLUSTER_MS;
  const prior = joins ? last.legs : [];
  const s = spreadLoss([...prior, { t, open }]);
  const uncovered = [...s.naked].filter(([g, q]) => posNetLong(g, prior) + 1e-9 < q);
  return { cl, joins, last, loss: s.loss, pairs: s.pairs, uncovered, priorLoss: joins ? spreadLoss(prior).loss : 0 };
}

// 存檔之前呼叫：這一腳把同一筆裡「單腳權利金超額」的違規變成合格的價差
//   → 回傳那一筆開始的時間，讓存檔的地方撤銷那幾筆違規
export function spreadClears(t) {
  const rule = activeRule('opt_budget');
  if (!rule || t.market !== 'option' || t.side !== 'sell') return null;
  const open = openingLots(t);
  if (open <= 1e-9) return null;
  const e = spreadAtEntry(t, open);
  if (!e.joins || e.uncovered.length || !(e.pairs > 0)) return null;
  const cap = crashCap(rule);
  if (e.priorLoss > cap + 1e-6 && e.loss <= cap + 1e-6) return new Date(e.last.start - 1000).toISOString();
  return null;
}

// 記錄當下的檢查（t 可以是還沒存檔的）
// ------------------------------------------------------------
// 選擇權固定額度（opt_budget，2026-11-17）
//   取代「只准大跌日買 call」。多空都可以做，但錢跟次數關住：
//     一筆（5 分鐘內連續下的單算同一筆）權利金 ≤ 金額、一天最多 2 筆新倉、
//     選擇權當天已實現虧滿金額就停、不做賣方；往下加碼由 no_add_losing 管。
//   11/16～11/17 的證據：同樣是 10 口左右、分批出、只往賺錢方向加的那幾組都賺
//   （41500 那組 +12.7 萬），攤到 20～40 口的那幾組把它們全部吐回去。
// ------------------------------------------------------------
function crashCallBreaks(t) {
  const rule = activeRule('opt_budget') || activeRule('opt_crash_call');
  if (!rule || t.market !== 'option') return [];
  const budget = rule.kind === 'opt_budget';
  const K = rule.kind;
  const open = openingLots(t);
  if (open <= 1e-9) return [];                     // 純平倉
  const cap = crashCap(rule);
  const why = budget
    ? '多空都可以做，但要有額度：一筆不超過金額、一天兩筆、虧滿金額就停、不准往下加碼。賺錢的那幾組都是 10 口左右、分批出；虧大的都是攤平攤出來的。'
    : '判斷可以用，但要有上限：大跌日才買 call、一筆不超過額度、一天兩筆、虧滿額度就停。'
      + '做對的那幾次，問題也不在方向，而在權利金是額度的好幾倍；同樣的動作在失控的時候會把獲利吐回去。';
  if (budget) return budgetBreaks(t, open, cap, K, why);
  if (t.side === 'sell') {
    return [{ kind: K, text: `賣出${cpLabel(t.opt_cp)}＝做賣方`,
      why: '賣方的虧損沒有上限，一天的結算就能抵掉其他所有交易的獲利。這條沒有例外。' }];
  }
  if (!budget && !isBuyCall(t)) return [];         // 舊規則：買 put 是保險，隨時可以
  const out = [];
  const d = idxDay(t.trade_date);
  if (!budget && d && d.low > -OPT_CRASH_PCT) {
    out.push({ kind: K, why,
      text: `今天加權盤中最低只跌 ${pct1(-d.low)}，不是大跌日（要跌超過 ${pct1(OPT_CRASH_PCT)}）` });
  }
  const today = optReplay(state.trades.filter((x) => x.trade_date === t.trade_date && x.market === 'option').sort(byCreated));
  const cl = callClusters(today, budget);
  const last = cl[cl.length - 1];
  const joins = !!last && Date.now() - last.end <= OPT_CLUSTER_MS;
  const prem = optPremium(t, open) + (joins ? last.prem : 0);
  const count = cl.length + (joins ? 0 : 1);
  if (prem > cap + 1e-6) {
    out.push({ kind: K, why,
      text: `這一筆權利金 ${fmt(prem)} 元，超過一筆上限 ${fmt(cap)} 元（超出 ${fmt(prem - cap)} 元）` });
  }
  if (count > OPT_CRASH_MAX) {
    out.push({ kind: K, why, text: `今天第 ${fmt(count)} 筆${budget ? '選擇權新倉' : '買 call'}，一天最多 ${fmt(OPT_CRASH_MAX)} 筆` });
  }
  const lost = optRealizedBefore(t.trade_date, null);
  if (lost <= -cap) {
    out.push({ kind: K, why, text: `選擇權今天已實現 ${fmt(lost)}，虧滿 ${fmt(cap)} 就停` });
  }
  return out;
}

// opt_budget 的記錄當下檢查：價差看整組
function budgetBreaks(t, open, cap, K, why) {
  const e = spreadAtEntry(t, open);
  const out = [];
  if (t.side === 'sell' && e.uncovered.length) {
    out.push({ kind: K, text: `賣出${cpLabel(t.opt_cp)}＝做賣方（同到期、同買賣權沒有足夠的買方保護）`,
      why: '賣方的虧損沒有上限，一天的結算就能抵掉其他所有交易的獲利。要做就做價差：先記買進那一腳（保護），再記賣出這一腳。' });
    return out;
  }
  // 賣出那一腳由原本的部位保護、沒有跟新的買方湊成一筆：風險在減少，不吃額度
  if (t.side === 'sell' && !e.joins) return out;
  const isSpread = e.pairs > 0;
  if (e.loss > cap + 1e-6) {
    out.push({ kind: K,
      why: isSpread ? why : why + '（如果這是價差的買進腳：5 分鐘內記上賣出腳，額度改看整組，這筆違規會自動撤銷）',
      text: isSpread
        ? `這一組價差最多虧 ${fmt(e.loss)} 元，超過一筆上限 ${fmt(cap)} 元（超出 ${fmt(e.loss - cap)} 元）`
        : `這一筆權利金 ${fmt(e.loss)} 元，超過一筆上限 ${fmt(cap)} 元（超出 ${fmt(e.loss - cap)} 元）` });
  }
  const count = e.cl.length + (e.joins ? 0 : 1);
  if (count > OPT_CRASH_MAX) out.push({ kind: K, why, text: `今天第 ${fmt(count)} 筆選擇權新倉，一天最多 ${fmt(OPT_CRASH_MAX)} 筆` });
  const lost = optRealizedBefore(t.trade_date, null);
  if (lost <= -cap) out.push({ kind: K, why, text: `選擇權今天已實現 ${fmt(lost)}，虧滿 ${fmt(cap)} 就停` });
  return out;
}

// 事後檢討：依時間重播當天所有選擇權
function crashCallAudit(day, dateISO, rule) {
  const cap = crashCap(rule);
  const budget = rule.kind === 'opt_budget';
  const K = rule.kind;
  const rep = optReplay(day.filter((t) => t.market === 'option').sort(byCreated));
  if (!rep.length) return [];
  const out = [];
  if (budget) {
    const hm = (ms) => new Date(ms + TPE).toISOString().slice(11, 16);
    const cls = optClusters(rep);
    const naked = cls.flatMap((c) => c.uncovered.map(([g, q]) => `${hm(c.start)} ${g.split('|').slice(1).join(' ')} ${fmt(q)} 口`));
    if (naked.length) out.push({ kind: K, text: `做了選擇權賣方（沒有買方保護）${naked.length} 筆`, detail: naked.join('、') });
    const bad = [];
    cls.forEach((c, i) => {
      if (c.uncovered.length) return;
      const why = [];
      if (c.loss > cap + 1e-6) why.push(`${c.pairs > 0 ? '價差最多虧' : '權利金'} ${fmt(c.loss)}，上限 ${fmt(cap)}`);
      if (i >= OPT_CRASH_MAX) why.push(`第 ${i + 1} 筆，一天最多 ${OPT_CRASH_MAX} 筆`);
      const lost = state.trades.filter((x) => x.trade_date === dateISO && x.market === 'option'
        && isNum(x.realized_pl) && x.created_at && Date.parse(x.created_at) < c.start)
        .reduce((a, x) => a + num(x.realized_pl), 0);
      if (lost <= -cap) why.push(`之前選擇權已實現 ${fmt(lost)}`);
      if (why.length) bad.push(`${hm(c.start)} ${[...new Set(c.legs.map((l) => tradeLabel(l.t)))].join('＋')}（${why.join('；')}）`);
    });
    if (bad.length) out.push({ kind: K, text: `選擇權超出額度或次數 ${bad.length} 筆`, detail: bad.join('、') });
  }
  const shorts = budget ? [] : rep.filter((r) => r.t.side === 'sell' && r.open > 1e-9);
  if (shorts.length) {
    out.push({ kind: K, text: `做了選擇權賣方 ${shorts.length} 筆`,
      detail: shorts.map((r) => `${tradeLabel(r.t)} ${fmt(r.open)} 口`).join('、') });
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
      const lost = state.trades.filter((x) => x.trade_date === dateISO && x.market === 'option'
        && isNum(x.realized_pl) && x.created_at && Date.parse(x.created_at) < c.start)
        .reduce((a, x) => a + num(x.realized_pl), 0);
      if (lost <= -cap) why.push(`之前選擇權已實現 ${fmt(lost)}`);
      if (why.length) bad.push(`${new Date(c.start + TPE).toISOString().slice(11, 16)} ${
        [...new Set(c.rows.map(tradeLabel))].join('＋')}（${why.join('；')}）`);
    });
    if (bad.length) out.push({ kind: K, text: `${budget ? '選擇權' : '買 call '}超出額度或次數 ${bad.length} 筆`, detail: bad.join('、') });
  }
  // 當天到期的：13:00 之後才出場、或抱到結算
  const late = [], held = new Map(), names = new Map();
  for (const r of rep) {
    if (optSettleISO(r.t.opt_expiry) !== dateISO) continue;
    const k = tradeKey(r.t);
    names.set(k, tradeLabel(r.t));
    held.set(k, num(held.get(k)) + (r.t.side === 'buy' ? 1 : -1) * num(r.t.quantity));
    if (r.close > 1e-9 && r.t.created_at && tpeMinutes(r.t.created_at) > OPT_CRASH_EXIT_MIN) {
      late.push(`${tradeLabel(r.t)} ${fmt(r.close)} 口`);
    }
  }
  const toSettle = [...held].filter(([, v]) => v > 1e-9);
  if (late.length || toSettle.length) {
    out.push({ kind: K, text: '當天到期的沒有在 13:00 前出場',
      detail: [...late, ...toSettle.map(([k, v]) => `${names.get(k)} 還有 ${fmt(v)} 口抱到結算`)].join('、') });
  }
  // 權利金跌一半沒出場：平倉的那一腳虧超過買進權利金的一半
  const cost = new Map();
  const stop = [];
  for (const r of rep) {
    const k = tradeKey(r.t);
    if (r.t.side === 'buy' && r.open > 1e-9) {
      const c = cost.get(k) || { q: 0, amt: 0 };
      c.q += r.open; c.amt += r.open * num(r.t.price); cost.set(k, c);
    } else if (r.t.side === 'sell' && r.close > 1e-9 && cost.get(k)?.q > 0) {
      const avg = cost.get(k).amt / cost.get(k).q;
      if (num(r.t.price) < avg * 0.5 - 1e-9) stop.push(`${tradeLabel(r.t)} 買 ${fmtMax(avg, 1)}、賣 ${fmtMax(r.t.price, 1)}`);
    }
  }
  if (stop.length) out.push({ kind: K, text: `權利金跌超過一半才出場 ${stop.length} 筆`, detail: stop.join('、') });
  return out;
}

// ------------------------------------------------------------
// 換股名單外的部位上限（2026-10-30）
//
//   一次大跌日收盤後清點：名單外的曝險比名單內還多——**一半以上的部位不是換股法選的**。
//   那天虧最多的一檔也是名單外，而且是前一天賣掉又追回來的。
//   換股法的回測講的是名單內的那些，名單外的是他的判斷。
//   判斷可以有，但要有額度，而且要記分（記分板在心得頁）。
//
//   分母是總曝險（名目，跟總覽同一套：期貨名目、現股市值、美股 × 倍數、權證 delta 曝險）。
//   **指數（指數期貨、0050 這類）算「補位」**：那是換股法塞不下時補的，不算名單外。
//   **家人委託的現股（stocks.sleeve）兩邊都不算**：那是獨立的 1 倍部位。
//   美股一律算名單外；權證看標的在不在名單。名單是 rotation_list 裡最新一期。
// ------------------------------------------------------------
export function rotationNow(dateISO) {
  const rows = (state.rotationList || []).filter((r) => !dateISO || String(r.period) <= dateISO);
  if (!rows.length) return null;
  const period = rows.reduce((a, r) => (String(r.period) > a ? String(r.period) : a), '');
  return { period, set: new Set(rows.filter((r) => String(r.period) === period).map((r) => resolveTwSymbol(r.symbol))) };
}

// 權證的曝險：算得出 delta 就用 delta 曝險，否則用市值 × 實質槓桿（都沒有就只算市值，標成估計）
function warExp(w) {
  const e = warExposure(w);
  if (e !== null) return { v: Math.abs(e), est: false };
  return { v: warValue(w) * (isNum(w.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1), est: true };
}

export function listExposure(dateISO = todayISO()) {
  const rot = rotationNow(dateISO);
  if (!rot) return null;
  const rows = [];
  const where = (key) => (rot.set.has(key) ? 'in' : 'off');
  for (const f of state.futures || []) {
    const v = num(f.lots) * futPx(f) * num(f.size);
    if (!(v > 0)) continue;
    if (f.kind === 'stock') { const k = resolveTwSymbol(f.symbol); rows.push({ key: k, label: `${k} ${TW_STOCKS[k] || ''}`.trim(), v, where: where(k) }); }
    else rows.push({ key: `IDX:${f.symbol}`, label: f.contract || f.symbol, v, where: 'fill' });
  }
  for (const s of state.stocks || []) {
    if (s.sleeve) continue;
    const k = resolveTwSymbol(s.symbol);
    const v = num(s.shares) * pxOf(s, s.symbol);
    if (v > 0) rows.push({ key: k, label: `${k} ${s.name || TW_STOCKS[k] || ''}`.trim(), v, where: INDEX_ETFS.has(k) ? 'fill' : where(k) });
  }
  const rate = num(state.settings?.usd_twd) || 32;
  for (const u of state.us || []) {
    const v = usExposureUsd(u) * rate;
    if (v > 0) rows.push({ key: norm(u.symbol), label: norm(u.symbol), v, where: 'off' });
  }
  for (const w of state.warrants || []) {
    const { v, est } = warExp(w);
    if (!(v > 0)) continue;
    const k = w.underlying ? resolveTwSymbol(w.underlying) : null;
    rows.push({ key: `WAR:${norm(w.code)}`, label: `${w.code} ${w.name || '權證'}`, v, est, where: k ? where(k) : 'off' });
  }
  const total = rows.reduce((a, r) => a + r.v, 0);
  const off = rows.filter((r) => r.where === 'off').reduce((a, r) => a + r.v, 0);
  return { rot, rows, total, off, share: total > 0 ? off / total : 0 };
}

const offCap = (rule) => (isNum(rule?.amount) && num(rule.amount) > 0 ? num(rule.amount) / 100 : 0.2);
export const offListCap = () => { const r = activeRule('off_list_cap'); return r ? offCap(r) : null; };

// 記分板用：規則開始那天起，名單外、而且有留過夜的買進。
//   當天就賣掉的不算（那是當沖，不是「挑股票」的判斷），家人委託的不算，
//   權證看標的（標的不知道就跳過），美股沒有可比的基準，也跳過。
//   名單用**那一天**有效的那一期，不是現在的。
export function offListPicks() {
  const rule = activeRule('off_list_cap');
  if (!rule) return [];
  const since = String(rule.started_on || '');
  const sleeve = new Set((state.stocks || []).filter((s) => s.sleeve).map((s) => resolveTwSymbol(s.symbol)));
  const out = [];
  for (const t of state.trades) {
    if (t.trade_date < since || t.side !== 'buy' || isRoll(t) || t.is_day_trade) continue;
    if (!['tw', 'futures', 'warrant'].includes(t.market) || isIndexTrade(t)) continue;
    if (t.market === 'futures' && t.fut_kind !== 'stock') continue;
    if (isNum(t.prev_shares) && num(t.prev_shares) < 0) continue;        // 回補空單
    let key = resolveTwSymbol(t.symbol);
    if (t.market === 'warrant') {
      const w = (state.warrants || []).find((x) => norm(x.code) === norm(t.symbol));
      if (!w?.underlying) continue;
      key = resolveTwSymbol(w.underlying);
    }
    if (t.market === 'tw' && sleeve.has(key)) continue;
    const rot = rotationNow(t.trade_date);
    if (!rot || rot.set.has(key)) continue;
    // 同一天、排在後面的反向單＝當天就出掉了
    const tk = tradeKey(t);
    const outSameDay = state.trades.some((x) => x.trade_date === t.trade_date && x.side === 'sell'
      && tradeKey(x) === tk && String(x.created_at) > String(t.created_at));
    if (outSameDay) continue;
    out.push({ t, key, date: t.trade_date, label: tradeLabel(t) });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : -1));
}

function offListBreak(t) {
  const rule = activeRule('off_list_cap');
  if (!rule || t.market === 'option' || isIndexTrade(t) || !isOpening(t)) return null;
  const le = listExposure(t.trade_date);
  if (!le) return null;
  let key = null, mult = 1;
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find((x) => norm(x.code) === norm(t.symbol));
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
    why: '換股法的回測講的是名單內的股票；名單外的是你的判斷。判斷可以用，但要有額度，'
      + '而且心得頁的記分板會算它 20 個交易日後有沒有贏大盤。',
  };
}

// ------------------------------------------------------------
// 大盤等效槓桿上限（2026-10-30，取代名目的 max_exposure）
//   公式的天花板是 2.5 倍「大盤等效」。這條不是用來調到目標的（那是週五檢查的事），
//   是在他盤中越下越大的時候攔住——虧損之後下一筆是之前的 2.6 倍，那個動作。
//   名目的 1.3 倍上限在他實際的 2～3 倍之間每一筆都會跳，警告變成噪音，等於沒有。
//   選擇權不在這條（有自己的額度）；平倉、減碼永遠放行。
// ------------------------------------------------------------
function idxLevBreak(t) {
  const rule = activeRule('idx_lev_cap');
  // 只看買進：新開的空單會讓淨多方曝險變小，不會超過上限
  if (!rule || t.market === 'option' || t.side !== 'buy' || !isOpening(t)) return null;
  // 2026-11-17：上限跟著趨勢走（200 日線之上 1.3、之下 0.5），規則列的金額只當絕對天花板
  const ruleCap = isNum(rule.amount) && num(rule.amount) > 0 ? num(rule.amount) : LEV_CAP;
  let sym = null, mult = 1;
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find((x) => norm(x.code) === norm(t.symbol));
    sym = w?.underlying || null;
    mult = isNum(w?.gearing) && num(w.gearing) > 0 ? num(w.gearing) : 1;
  } else if (!isIndexTrade(t) && t.market !== 'us' && t.market !== 'usopt') sym = t.symbol;
  const v = openingNotional(t) * mult;          // 現股當沖的回補腳只算超過平倉的部分
  if (!(v > 0)) return null;
  const L = idxLevNow({ exposure: v, sym });
  const cap = L.target === null ? ruleCap : Math.min(ruleCap, L.target);
  if (!(L.equity > 0) || !(L.lev > cap + 1e-9)) return null;
  const trend = L.sig ? `（加權${L.sig.above ? '在 200 日線之上' : '跌破 200 日線'}）` : '';
  return {
    kind: 'idx_lev_cap',
    text: `這筆之後大盤等效槓桿 ${fmtMax(L.lev, 2)} 倍（大跌時 ${fmtMax(L.levDown, 2)} 倍），超過上限 ${fmtMax(cap, 2)} 倍${trend}`,
    why: '上限是公式的天花板，不是目標。名目 × beta 才是大盤跌 1% 你會跌幾 %；'
      + '這類股票大盤大跌的時候跌得比 beta 還多，所以另外列「大跌時」。減碼與平倉不受這條限制。',
  };
}

function gateBreaks(t) {
  const out = [];
  const lossDay = activeRule('no_open_after_loss');
  const cool = activeRule('cooldown_after_close');
  if ((!lossDay && !cool) || !isOpening(t)) return out;

  if (lossDay) {
    const { realized, drop } = dayPain(t.trade_date);
    // 未實現的門檻：amount 有填就用它，沒填用總資產的 1%
    const floor = isNum(lossDay.amount) && num(lossDay.amount) > 0
      ? Math.abs(num(lossDay.amount))
      : Math.abs(num(compute().totalAssets)) * 0.01;
    const byRealized = realized < -1e-6;
    const byDrop = drop !== null && drop < -floor;
    if (byRealized || byDrop) {
      const parts = [];
      if (byRealized) parts.push(`已實現 ${fmt(realized)}`);
      if (drop !== null) parts.push(`含未實現 ${fmt(drop)}`);
      out.push({
        kind: 'no_open_after_loss',
        text: `今天${parts.join('、')}，這筆是開新倉或加碼`,
        why: byRealized
          ? '虧損之後的下一筆，中位數在 0 分鐘內發生，而那些交易合計輸掉 120 萬。今天結束，明天再看。減碼不受這條限制。'
          : `今天的未實現跌幅超過門檻 ${fmt(floor)} 元。帳面在痛的時候開新倉，跟實現虧損之後開新倉是同一個狀態。減碼不受這條限制。`,
      });
    }
  }

  if (cool) {
    const mins = isNum(cool.amount) && num(cool.amount) > 0 ? num(cool.amount) : 60;
    const at = lastRealizedAt(t.trade_date);
    if (at) {
      const gap = (Date.now() - Date.parse(at)) / 60000;
      if (gap >= 0 && gap < mins) {
        out.push({
          kind: 'cooldown_after_close',
          text: `上一筆平倉是 ${fmt(gap)} 分鐘前，還沒滿 ${fmt(mins)} 分鐘`,
          why: `你 94% 的交易間隔在一小時以內，而那些正是虧損集中的地方。等滿 ${fmt(mins)} 分鐘再決定，通常就不會想做了。`,
        });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------
// 期貨名目上限
//
// 2026-10-13 回測出來的分界線。資料：16 檔（他的持股＋CCL／半導體同族群）、
// 2024-11～2026-10、6,975 個交易日，其中 36 天是「全市場恐慌日」
// （當天半數以上個股跳空 ≤−2%，平均每 2.9 週一次）。
// 把每個恐慌日當天所有個股的等權組合報酬當成他的組合，看各槓桿水準會不會被追繳：
//
//   名目/權益   追繳距離   單一恐慌日觸及   三個月內
//     2.50x      21.9%          0%            0%
//     3.00x      13.2%          0%            0%
//     3.25x       9.9%        2.8%         11.4%
//     3.50x       7.0%       27.8%         75.3%     ← 懸崖
//     4.00x       2.3%      100.0%        100.0%     ← 36 個恐慌日 36 次全中
//
// **他 2026-10-12 在 4.06 倍，恐慌日在隔一個交易日到。那不是運氣。**
// 懸崖在 3.0 → 3.5 倍之間：半倍的差距把三個月的追繳機率從 0% 推到 75%。
// 而 0/36 不等於 0%——三倍法則的上界約 8%／恐慌日（三個月約 30%），
// 所以上限訂在 **2.5 倍**才有真正的餘裕。
//
// 【為什麼要同時查絕對金額】倍數是比率，賺錢的時候分母會長，所以同一個倍數
// 對應的名目一直在變大——而「正在賺錢」剛好是他最容易加倉的時候。實測：
// 他 2026-09-23 到 10-05 把名目從 506 萬加到 1,055 萬（兩倍），
// 倍數只從 2.15x 走到 3.01x，因為獲利把權益養大了 57%。
// **倍數在最需要警告他的那一刻，最不會警告他。** 他自己的歷史也指到同一條線：
// 名目 >1,000 萬的 11 個樣本，之後 5 天淨資產 **0/11 為正**，平均 −51 萬；
// <600 萬的 5 個樣本 **5/5 為正**，平均 +52 萬。
//
// 平倉不擋——這條管的是加倉。
// ------------------------------------------------------------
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
  if (levRule && isNum(levRule.amount) && num(st.equity) > 0)
    caps.push({ v: num(st.equity) * num(levRule.amount), kind: 'fut_lev_cap',
                why: `期貨權益 ${fmt(st.equity)} × ${fmtMax(levRule.amount, 2)} 倍` });
  if (absRule && isNum(absRule.amount))
    caps.push({ v: num(absRule.amount), kind: 'fut_notional_cap', why: '絕對上限' });
  if (!caps.length) return out;
  const tight = caps.reduce((a, b) => (b.v < a.v ? b : a));
  if (after > tight.v + 1e-9) {
    out.push({
      kind: tight.kind,
      // **不要只寫倍數。** 1,010 萬 / 1,000 萬四捨五入是「1.0 倍」，看起來像沒超過。
      text: `這筆之後期貨名目 ${fmt(after)} 元，超過上限 ${fmt(tight.v)} 元（${tight.why}），超出 ${fmt(after - tight.v)} 元`,
      why: '回測 36 個全市場恐慌日：名目/權益 3.0 倍時 36 次都沒被追繳，3.5 倍是 27.8%（三個月 75%），'
         + '4.0 倍是 36/36 全部被追繳。你 10/12 在 4.06 倍，恐慌日隔一個交易日就到——在那個位置沒有「剛好」這回事。'
         + '恐慌日平均每 2.9 週一次，所以這不是看得準不準的問題，是時間問題。',
    });
  }
  return out;
}

// 這筆真正「新增」的曝險（元）。減碼、平倉、回補是 0。
//   2026-12-08：現股（權證）當沖不會留下部位，isOpening 看不到「今天稍早先買的」，
//   所以 200 張當沖的賣出腳被當成開空、記了單檔上限。改用當天同一檔、比這筆早的淨買賣量判斷：
//   方向相反的部分是平倉，超過的部分才算新開。
function openingNotional(t) {
  if (!isOpening(t)) return 0;
  const full = tradeNotional(t);
  if (t.market === 'tw' || t.market === 'warrant') {
    const key = tradeKey(t), dir = t.side === 'buy' ? 1 : -1, q = num(t.quantity);
    const net = state.trades.filter((x) => x !== t && x.trade_date === t.trade_date && !isRoll(x)
      && earlier(x, t.created_at) && tradeKey(x) === key)
      .reduce((a, x) => a + (x.side === 'buy' ? 1 : -1) * num(x.quantity), 0);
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
  // 2026-11-30：用「開倉／加碼」判斷，不用買賣方向。
  //   以前用 side === 'buy' 當加碼：回補空單（買進平倉）被算成加曝險、記違規；開空單反而不檢查。
  //   isOpening：減碼、平倉、回補一律 false，開空、加空、開多、加多才是 true。
  const add = openingNotional(t);
  if (cap && isNum(cap.amount) && !isIndexTrade(t) && add > 0) {
    // 單檔上限的分母是「總曝險上限」，不是總資產：他要的是「這檔佔整個部位的幾 %」。
    // 冷靜期上限 1 倍，兩者相同；上限放到 1.3 倍時單檔跟著變 19.5% 的總資產。
    // **用上限不用實際曝險**：用實際曝險的話，曝險開越大單檔上限跟著越寬，規則會自己失效。
    // 2026-10-30 起總曝險上限改成大盤等效（idx_lev_cap），單檔的分母跟著用它的倍數。
    const idxCap = activeRule('idx_lev_cap');
    const mult = idxCap && isNum(idxCap.amount) && num(idxCap.amount) > 0 ? num(idxCap.amount)
      : tot && isNum(tot.amount) && num(tot.amount) > 0 ? num(tot.amount) : 1;
    const base = assets * mult;
    const after = symbolExposure(t) + add;
    const pct = after / base;
    if (pct > num(cap.amount) / 100 + 1e-9) {
      const label = t.market === 'us' || t.market === 'usopt' ? norm(t.symbol) : `${resolveTwSymbol(t.symbol)} ${TW_STOCKS[resolveTwSymbol(t.symbol)] || ''}`.trim();
      out.push({
        kind: 'max_position_pct',
        text: `${label} 這筆之後曝險 ${fmt(after)} 元，佔總曝險上限的 ${fmt(pct * 100)}%，超過單檔上限 ${fmt(cap.amount)}%（上限約 ${fmt(base * num(cap.amount) / 100)} 元）`,
        why: `一檔一天動 3% 的金額要是你看了不會想動的數字。南亞 20 口那天是 −63.6 萬、總資產的 18%，在低點停損；照上限只會是 −3 萬。判斷對不對從來不是問題，大小才是。`,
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
        why: '冷靜期總曝險不超過一倍：現貨買多少就是多少，沒有借來的部位。要開槓桿只能開在指數上，而且要等冷靜期結束。',
      });
    }
  }
  return out;
}

// ------------------------------------------------------------
// 賠錢不加碼
//
//   2026-11-04 從一篇期貨當沖的分享文裡抄過來的。原文只有一句：
//   「但是有一點一定要做到，賠錢的時候，絕對不能做加碼的動作。」
//
//   值得抄是因為 46000 買權那一組部位把代價算得很清楚：
//     10/30 買 5 口 @182
//     11/2  買 5 口 @72.2 → 均價 127.1   （第一次賠錢加碼）
//     11/2  買 10 口 @80  → 均價 103.55  （第二次）
//     11/2  買 10 口 @78  → 均價 90.775  （第三次）
//     11/3  20 口 @7.5 出場 → −83,275
//   三次加碼的理由都是「現在更便宜」。沒有這三次，這組部位賠到歸零
//   也只是 5 口 × 182 × 50 = 45,500。加碼把 4.5 萬的錯變成 8.3 萬。
//
//   全樣本（9/8–11/4，用交易自己存的 prev_cost 判斷）：
//     曾經被往壞的方向加碼的 13 個標的，合計 −218.6 萬（平均 −16.8 萬）
//     沒有被這樣加碼的 59 個標的，合計 −109.0 萬（平均 −1.9 萬）
//   **這個對比有反向因果**：會讓人想攤平的標的，本來就是走勢不利的標的。
//   所以它不是「攤平造成 9 倍虧損」的證據。真正站得住的是機制本身——
//   攤平在「已經做錯」的那一刻把部位放大，而部位大小是他唯一真正的死因。
//   （同一天試過「一天最多開 N 檔」，證據只在「當天碰過的標的數」上成立，
//    改成只算開新倉就完全消失——那是崩盤日要出場的標的多，不是開倉多。沒有採用。）
//
//   **用成交價跟目前均價比，不用即時報價。** 你願意用這個價錢買，
//   它就是你此刻對這個部位的估值；而且事後重播時 prev_cost 就在那裡。
//   **只擋加碼，平倉與減碼永遠放行**，跟其他規則一致。
// ------------------------------------------------------------

// 手上這一檔的均價與方向（1 多、−1 空）。沒有部位、或沒有均價，回 null。
function posCostOf(t) {
  const of = (row, cost, dir) => {
    if (!row || !isNum(cost)) return null;
    return { cost: num(cost), dir };
  };
  if (t.market === 'option') {
    const o = (state.options || []).find((x) => btrimEq(x.expiry, t.opt_expiry)
      && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return of(o, o?.cost ?? o?.price, o?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'futures') {
    const key = t.fut_kind === 'stock' ? resolveTwSymbol(t.symbol) : norm(t.symbol);
    const f = (state.futures || []).find((x) =>
      (x.kind === 'stock' ? resolveTwSymbol(x.symbol) : norm(x.symbol)) === key);
    return of(f, f?.cost ?? f?.price, f?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'us') {
    const u = (state.us || []).find((x) => norm(x.symbol) === norm(t.symbol));
    return of(u, u?.cost_usd ?? u?.price_usd, 1);
  }
  if (t.market === 'usopt') {
    const o = (state.usOpts || []).find((x) => norm(x.symbol) === norm(t.symbol)
      && btrimEq(x.expiry, t.opt_expiry) && num(x.strike) === num(t.opt_strike) && x.cp === t.opt_cp);
    return of(o, o?.cost_usd ?? o?.price_usd, o?.side === 'short' ? -1 : 1);
  }
  if (t.market === 'warrant') {
    const w = (state.warrants || []).find((x) => norm(x.code) === norm(t.symbol));
    return of(w, w?.cost ?? w?.price, 1);
  }
  const s = (state.stocks || []).find((x) => resolveTwSymbol(x.symbol) === resolveTwSymbol(t.symbol));
  return of(s, s?.cost ?? s?.price, 1);
}

// 這一筆是不是「往壞的方向加碼」。回傳退了多少 %，不是的話回 null。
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
  if ((t.side === 'buy' ? 1 : -1) !== p.dir) return null;   // 反向＝減碼
  const down = addLosingPct(t, p.cost, p.dir);
  if (down === null) return null;
  // 規則列的 amount 當容忍度（%）：留空就是一毛錢都不准
  const tol = isNum(rule.amount) && num(rule.amount) > 0 ? num(rule.amount) / 100 : 0;
  if (down <= tol + 1e-9) return null;
  const unit = t.market === 'option' || t.market === 'usopt' ? '權利金' : '價格';
  return {
    kind: 'no_add_losing',
    text: `${tradeLabel(t)} 目前均價 ${fmtMax(p.cost, 2)}，這筆 ${fmtMax(t.price, 2)} 是${
      p.dir > 0 ? '往下' : '往上'}加碼（${unit}已經差 ${fmt(down * 100)}%）`,
    why: '46000 買權攤了三次，把 4.5 萬的錯變成 8.3 萬。加碼的理由永遠是「現在更便宜」，但更便宜正是市場在說方向錯了。要加碼只能加在賺錢的部位上。',
  };
}

// 一筆交易（可以是還沒存檔的）違反了哪些規則
// ------------------------------------------------------------
// 個股上限（stock_cap，2026-11-17）
//   所有個股（現股、個股期、權證，家人委託不算）的名目，不超過自有資金的 amount %（預設 25）。
//   25% 的意思：**連續兩根跌停（約 −19%）也只傷自有資金的 5%**。
//   11/16～11/17 的教訓：大盤跌 3% 個股就跌停、連兩天出不掉，名目 2 倍的個股期一天就是 −20%。
//   平倉、減碼永遠放行；只看增加名目的那一邊（買進開倉、或放空開倉）。
// ------------------------------------------------------------
const STOCK_CAP_PCT = 25;
// 大盤 ETF（0050、00631L 這類）是指數曝險，不算個股
const isStockTrade = (t) => (t.market === 'tw' && !INDEX_ETFS.has(norm(t.symbol))) || t.market === 'warrant' || (t.market === 'futures' && t.fut_kind === 'stock');
export function stockNotional() {
  const sleeve = new Set((state.stocks || []).filter((s) => s.sleeve).map((s) => resolveTwSymbol(s.symbol)));
  let v = 0;
  for (const s of state.stocks || []) if (!s.sleeve && !INDEX_ETFS.has(norm(s.symbol))) v += num(s.shares) * pxOf(s, s.symbol);
  for (const f of state.futures || []) if (f.kind === 'stock') v += num(f.lots) * futPx(f) * num(f.size);
  for (const w of state.warrants || []) { const e = warExposure(w); v += e !== null ? Math.abs(e) : warValue(w); }
  return { v, sleeve };
}
function stockCapBreak(t) {
  const rule = activeRule('stock_cap');
  if (!rule || !isStockTrade(t) || !isOpening(t) || isRoll(t)) return null;
  // 當沖的回補／賣出那一腳是在平倉，不是新的曝險（部位表裡看不到當沖部位，isOpening 會誤判）
  if (sameDayReverse(t, null).length) return null;
  const { v, sleeve } = stockNotional();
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
    why: '個股會一起跌停、連幾天出不掉。上限的意思是：連兩根跌停也只傷自有資金的 5%。主體用大盤，個股只當衛星。',
  };
}

// ------------------------------------------------------------
// 空單守則（short_trend，2026-11-17）
//   開大盤空單（指數期貨放空開倉、或買進賣權）時檢查：
//     • **避險空單**：開完之後大盤等效還是淨多（空單 ≤ 手上多單），放行。
//       避險的大小照多單的大盤等效算，多單出掉的時候空單要一起平。
//     • **方向性空單**（開完變淨空）：只准在月線（20 日均線）之下做——開盤空的趨勢濾網。
//       十年回測：月線下開盤空每次 +0.07%、月線上 ≈ 0；加 1% 停損再翻一倍。
//       當天平倉、不留夜盤、1% 停損，這三件事 App 在進場時看不到，寫在空單守則卡裡。
// ------------------------------------------------------------
const isIdxShortOpen = (t) => (t.market === 'futures' && t.fut_kind !== 'stock' && t.side === 'sell' && isOpening(t))
  || (t.market === 'option' && t.side === 'buy' && t.opt_cp === 'put' && openingLots(t) > 1e-9);
function idxShortExposure(t) {
  if (t.market === 'futures') return num(t.quantity) * num(t.price) * num(t.fut_size || indexProduct(t.symbol)?.size || 0);
  // 買 put：用 delta 0.5 粗估；履約價 × 50 × 口數 × 0.5
  return num(t.quantity) * num(t.opt_strike) * OPT_SIZE * 0.5;
}
function shortTrendBreak(t) {
  const rule = activeRule('short_trend');
  if (!rule || !isIdxShortOpen(t)) return null;
  if (sameDayReverse(t, null).length) return null;   // 當天多單的賣出＝平倉
  const L = idxLevNow();
  const after = L.exp - idxShortExposure(t);
  if (after >= -1e-6) return null;                 // 還是淨多：避險
  const s = L.sig;
  if (!s || s.above20 === undefined) return null;  // 指數資料沒載入：不判定
  if (!s.above20) return null;
  return {
    kind: 'short_trend',
    text: `這筆之後變成淨空 ${fmt(-after)} 元，但加權在月線之上（月線的 ${fmtMax(s.ma20Ratio, 3)} 倍）`,
    why: '方向性空單只在月線之下做。月線之上開盤空，十年平均是 0，等於丟銅板還付手續費。避險空單（不超過手上多單）不受這條限制。',
  };
}

// 總覽頁用：大盤空單的狀態（淨空要提醒當天平倉；多單出清了空單還在＝避險變裸空）
// ------------------------------------------------------------
// 回撤煞車（2026-12-09，他說「MDD 才是問題，吃到一個大的就很難翻」）
//   10/1 → 11/20 總資產 382 萬 → 60 萬（−84%，要 +525% 才回得來）。重生後三週 +71% 還差很遠。
//   **用淨資產，不用期貨權益數**：出金、轉帳、付交割款只是搬錢，淨資產不變，不會誤判成回撤。
//   峰值 = 規則開始日以後每日快照的淨資產最高點（含現在）；回撤 % 的分母用峰值那天的總資產。
//   三條線 = 金額、1.5 倍、2 倍（預設 10／15／20%）：口數減半 → 只做微台 1 口 → 暫停 3 天。
//   只擋開新倉與加碼；平倉、減碼永遠放行。
// ------------------------------------------------------------
const DD_ACT = ['', '口數減半', '只做微台 1 口', '暫停 3 天，只記錄不交易'];

export function ddStatus() {
  const rule = activeRule('dd_guard');
  if (!rule) return null;
  const step = num(rule.amount) > 0 ? num(rule.amount) : 10;
  const from = String(rule.started_on || '1900-01-01');
  const c = compute();
  const cur = { net: num(c.netAssets), total: num(c.totalAssets), date: null };
  if (!Number.isFinite(cur.net)) return null;
  let peak = cur;
  for (const s of state.snapshots || []) {
    if (String(s.snap_date) < from || !isNum(s.net_assets)) continue;
    if (num(s.net_assets) > peak.net) peak = { net: num(s.net_assets), total: num(s.total_assets), date: s.snap_date };
  }
  const base = peak.total > 0 ? peak.total : cur.total;
  const drop = Math.max(0, peak.net - cur.net);
  const dd = base > 0 ? drop / base : 0;
  const lines = [step, step * 1.5, step * 2];
  const level = lines.filter((x) => dd * 100 >= x - 1e-9).length;
  const toNext = level < 3 ? lines[level] / 100 * base - drop : 0;
  return { step, lines, dd, drop, level, peak, cur, base, toNext, act: DD_ACT[level] };
}

function ddBreak(t) {
  const s = ddStatus();
  if (!s || s.level === 0 || !isOpening(t)) return null;
  if (s.level === 2 && t.market === 'futures' && norm(t.symbol) === 'TMF' && num(t.quantity) <= 1) return null;
  return {
    kind: 'dd_guard',
    text: `淨資產離最高點少了 ${fmt(s.drop)} 元（${fmtMax(s.dd * 100, 1)}%），到了第 ${s.level} 條煞車線（${s.lines[s.level - 1]}%）：${s.act}`,
    why: '回撤的數學不對稱：−20% 要 +25% 才回得來，−50% 要 +100%，10～11 月的 −84% 要 +525%。'
      + '判斷對不對是另一回事，這條只管一件事：不再掉進一個要翻倍才爬得出來的洞。',
  };
}

export function shortStatus() {
  const idxShort = (state.futures || []).filter((f) => f.kind !== 'stock' && f.side === 'short')
    .reduce((a, f) => a + num(f.lots) * futPx(f) * num(f.size), 0);
  if (!(idxShort > 0)) return null;
  const L = idxLevNow();
  const longExp = L.exp + idxShort;                // 拿掉空單之後的多方大盤等效
  return { idxShort, longExp, net: L.exp, naked: L.exp < -1e-6 };
}

export function checkRules(t) {
  const out = [];
  if (!t || !state.rules.length) return out;

  // 部位大小排最前面：這是 2026-09-24 之後最要緊的一條
  const il = idxLevBreak(t);
  if (il) out.push(il);
  out.push(...sizeBreaks(t));
  const ddb = ddBreak(t);
  if (ddb) out.push(ddb);
  // 期貨名目上限：2026-10-13 的恐慌日回測，懸崖在 3.0 → 3.5 倍
  out.push(...futNotionalBreaks(t));
  // 時間閘門：2026-09-29 之後，這兩條攔的是「連環決定」
  out.push(...gateBreaks(t));
  const wp = weekPauseBreak(t, Date.now());
  if (wp) out.push(wp);
  // 2026-11-04：賠錢不加碼
  const al = addLosingBreak(t);
  if (al) out.push(al);
  // 2026-11-17：個股上限、空單守則
  const sc = stockCapBreak(t);
  if (sc) out.push(sc);
  const st = shortTrendBreak(t);
  if (st) out.push(st);

  // 排第一個：這是 2026-09-23 之後最要緊的一條
  const hold = activeRule('no_day_trade');
  if (hold) {
    const v = dayTradeBreak(t, null);
    if (v) out.push(v);
  }

  const hedge = activeRule('opt_only_hedge');
  // **平倉先扣掉。** 買回自己賣出的買權、賣掉自己買進的賣權，都是在收部位，
  // 不是在開新的賭注，擋它等於懲罰他做對的事。
  const opening = hedge && t.market === 'option' ? openingLots(t) : 0;
  if (hedge && t.market === 'option' && opening > 1e-9) {
    const part = opening < num(t.quantity)
      ? `（${fmtMax(num(t.quantity) - opening, 2)} 口是平倉，不算）` : '';
    if (isSellPut(t)) {
      out.push({
        kind: 'opt_only_hedge',
        text: `賣出賣權違反「只做 buy put 與 sell call」${part}`,
        reason: '賣方賣權沒有解 ban',
        why: '賣 put 是把所有下跌一次承接下來，跟避險的方向相反，這條沒有例外。',
      });
    } else if (isBuyCall(t)) {
      const v = buyCallBreak(t, hedge, null, opening);
      if (v) { v.text += part; out.push(v); }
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
        // **不要寫倍數。** 1,240,000 / 1,200,000 四捨五入是「1.0 倍」，
        // 看起來像剛好沒超過，可是它超過了。講超出多少錢不會有歧義。
        text: `這筆 ${fmt(amt)} 元，超過單檔當沖上限 ${fmt(cap.amount)} 元（超出 ${fmt(amt - num(cap.amount))} 元）`,
        why: '上限是「完全做錯也還在」的金額，不是「這檔我很有把握」的金額。',
      });
    }
  }

  const one = activeRule('day_one_at_a_time');
  if (one && t.is_day_trade && t.market === 'tw') {
    const me = resolveTwSymbol(t.symbol);
    const open = [...dayNet(t.trade_date, 'tw').keys()].filter((k) => k !== me);
    if (open.length) {
      out.push({
        kind: 'day_one_at_a_time',
        text: `${open.map((k) => `${k} ${TW_STOCKS[k] || ''}`).join('、')} 還沒沖完就開新的一檔`,
        why: '同時開兩檔就是注意力不夠，而注意力不夠正是當沖唯一會致命的地方。',
      });
    }
  }
  return out;
}

// 掃某一天已經記錄的交易，回報違規。用於心得頁的每日檢討。
export function breaksOn(dateISO) {
  const out = [];
  const day = state.trades.filter((t) => t.trade_date === dateISO);
  const hold = activeRule('no_day_trade');
  const hedge = activeRule('opt_only_hedge');
  const cap = activeRule('day_max_amount');
  const one = activeRule('day_one_at_a_time');
  const lossDay = activeRule('no_open_after_loss');
  const cool = activeRule('cooldown_after_close');

  // 時間閘門的每日檢討：依時間重播，累加到那一筆之前的已實現損益。
  // **檢討只看得到已實現**：事後回頭算不出當時的帳面損益（沒有逐筆的盤中報價），
  // 所以這裡的門檻固定是「任何已實現虧損」，不用規則列的 amount
  //（amount 在即時檢查裡是未實現的門檻，用在這裡會變成兩種意思）。
  if ((lossDay || cool) && day.length) {
    const list = [...day].sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
    let acc = 0, lastAt = null;
    const lossHits = [], coolHits = [];
    const mins = cool ? (isNum(cool.amount) && num(cool.amount) > 0 ? num(cool.amount) : 60) : 60;
    for (const t of list) {
      const open = isOpening(t);
      if (open && lossDay && dateISO >= lossDay.started_on && acc < -1e-6) lossHits.push({ t, acc });
      if (open && cool && dateISO >= cool.started_on && lastAt) {
        const gap = (Date.parse(t.created_at) - Date.parse(lastAt)) / 60000;
        if (gap >= 0 && gap < mins) coolHits.push({ t, gap });
      }
      if (isNum(t.realized_pl)) {
        acc += num(t.realized_pl) * (t.realized_ccy === 'USD' ? num(state.settings.usd_twd) : 1);
        lastAt = t.created_at;
      }
    }
    if (lossHits.length) {
      out.push({ kind: 'no_open_after_loss',
        text: `虧損之後又開新倉 ${lossHits.length} 筆`,
        detail: lossHits.map(({ t, acc: a }) => `${tradeLabel(t)}（當時已實現 ${fmt(a)}）`).join('、') });
    }
    if (coolHits.length) {
      out.push({ kind: 'cooldown_after_close',
        text: `平倉後不滿 ${fmt(mins)} 分鐘就開新倉 ${coolHits.length} 筆`,
        detail: coolHits.map(({ t, gap }) => `${tradeLabel(t)}（隔 ${fmt(gap)} 分鐘）`).join('、') });
    }
  }

  if (hold && dateISO >= hold.started_on) {
    // 勾了當沖的直接算；沒勾的看同一檔當天有沒有一買一賣（轉倉不算）
    const flagged = day.filter((t) => t.is_day_trade && !dayExempt(t));
    const byKey = new Map();
    for (const t of day) {
      if (t.is_day_trade || isRoll(t) || dayExempt(t)) continue;
      const k = tradeKey(t);
      const e = byKey.get(k) || { t, buy: 0, sell: 0 };
      if (t.side === 'buy') e.buy += num(t.quantity); else e.sell += num(t.quantity);
      byKey.set(k, e);
    }
    const pairs = [...byKey.values()].filter((e) => e.buy > 0 && e.sell > 0);
    if (flagged.length || pairs.length) {
      const names = new Set([...flagged.map(tradeLabel), ...pairs.map((e) => tradeLabel(e.t))]);
      const how = [
        flagged.length ? `勾了當沖 ${flagged.length} 筆` : '',
        pairs.length ? `同一天一買一賣 ${pairs.length} 檔` : '',
      ].filter(Boolean).join('、');
      out.push({ kind: 'no_day_trade',
        text: `當沖 ${names.size} 檔（${how}）`,
        detail: [...names].join('、') });
    }
  }

  if (hedge && dateISO >= hedge.started_on) {
    // 額度是「當天累計」，所以要照時間重播，不能各看各的。
    const opts = day.filter((t) => t.market === 'option')
      .sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
    const bad = [];
    for (const t of opts) {
      const open = openingLots(t);
      if (open <= 1e-9) continue;                  // 純平倉，不是新的賭注
      if (isSellPut(t)) bad.push({ t, reason: '賣方賣權沒有解 ban' });
      else if (isBuyCall(t)) {
        const v = buyCallBreak(t, hedge, t.created_at, open);
        if (v) bad.push({ t, reason: v.reason });
      }
    }
    if (bad.length) {
      const prem = bad.reduce((a, x) => a + optPremium(x.t), 0);
      out.push({ kind: 'opt_only_hedge',
        text: `選擇權違規 ${bad.length} 筆，權利金合計 ${fmt(prem)} 元`,
        detail: bad.map(({ t, reason }) => `${t.side === 'buy' ? '買進' : '賣出'}${cpLabel(t.opt_cp)} ${
          fmt(t.quantity)} 口 @ ${fmtMax(t.price, 2)}（${reason}）`).join('、') });
    }
  }
  if (cap && isNum(cap.amount) && dateISO >= cap.started_on) {
    const bad = day.filter((t) => t.is_day_trade && t.market === 'tw'
      && num(t.quantity) * num(t.price) > num(cap.amount));
    if (bad.length) {
      out.push({ kind: 'day_max_amount',
        text: `當沖單檔超過 ${fmt(cap.amount)} 元共 ${bad.length} 筆`,
        detail: bad.map((t) => `${resolveTwSymbol(t.symbol)} ${TW_STOCKS[resolveTwSymbol(t.symbol)] || ''} ${fmt(num(t.quantity) * num(t.price))}`).join('、') });
    }
  }
  if (one && dateISO >= one.started_on) {
    // 依時間重播，只要在還有未沖完部位時開了另一檔就算違規
    const list = day.filter((t) => t.is_day_trade && t.market === 'tw')
      .sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
    const net = new Map(); const hit = new Set();
    for (const t of list) {
      const k = resolveTwSymbol(t.symbol);
      const others = [...net].filter(([kk, v]) => kk !== k && Math.abs(v) > 1e-9).map(([kk]) => kk);
      if (!net.has(k) && others.length) others.forEach((o) => hit.add(`${o} → ${k}`));
      net.set(k, num(net.get(k)) + (t.side === 'buy' ? 1 : -1) * num(t.quantity));
    }
    if (hit.size) {
      out.push({ kind: 'day_one_at_a_time',
        text: `同時開了不只一檔當沖 ${hit.size} 次`, detail: [...hit].join('、') });
    }
  }
  const putOnly = activeRule('opt_put_only');
  if (putOnly && dateISO >= putOnly.started_on) {
    const bad = day.filter((t) => t.market === 'option' && openingLots(t) > 1e-9 && !isBuyPut(t));
    if (bad.length) {
      out.push({ kind: 'opt_put_only',
        text: `不是買 put 的選擇權 ${bad.length} 筆，權利金合計 ${fmt(bad.reduce((a, t) => a + optPremium(t), 0))} 元`,
        detail: bad.map((t) => `${optAction(t)} ${fmt(t.quantity)} 口 @ ${fmtMax(t.price, 2)}`).join('、') });
    }
  }
  const crash = activeRule('opt_crash_call');
  if (crash && dateISO >= crash.started_on) out.push(...crashCallAudit(day, dateISO, crash));
  const budgetRule = activeRule('opt_budget');
  if (budgetRule && dateISO >= budgetRule.started_on) out.push(...crashCallAudit(day, dateISO, budgetRule));

  // 名單外：只檢討今天。過去那幾天的部位已經變了，拿現在的部位去算當時的佔比是錯的。
  const offRule = activeRule('off_list_cap');
  if (offRule && dateISO >= offRule.started_on && dateISO === todayISO()) {
    const le = listExposure(dateISO);
    const cap = offCap(offRule);
    if (le && le.share > cap + 1e-9) {
      const offs = le.rows.filter((r) => r.where === 'off').sort((a, b) => b.v - a.v);
      out.push({ kind: 'off_list_cap',
        text: `名單外部位佔總曝險 ${pct1(le.share)}，上限 ${pct1(cap)}（${le.rot.period} 那一期的名單）`,
        detail: offs.map((r) => `${r.label} ${fmt(r.v)}${r.est ? '（估計）' : ''}`).join('、') });
    }
  }

  if (activeRule('week_loss_pause')) {
    // 用每一筆自己的時間去問「那一刻是不是在停止期」。
    // **有實現損益的就是平倉**：事後回頭看，部位已經不在了，isOpening 會把平倉誤認成開新倉
    //（觸發停損的那一筆本身就會被抓進來）。
    const bad = day.filter((t) => t.created_at && !isNum(t.realized_pl) && isOpening(t)
      && weekPause(Date.parse(t.created_at)));
    if (bad.length) {
      out.push({ kind: 'week_loss_pause',
        text: `當週停損的停止期內開新倉 ${bad.length} 筆`,
        detail: bad.map(tradeLabel).join('、') });
    }
  }

  // 賠錢加碼：事後重播用交易自己存下來的 prev_cost，是當時的真實均價，
  // 不受現在的部位影響（部位可能早就平掉了）。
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
      bad.push({ x, down });
    }
    if (bad.length) {
      out.push({ kind: 'no_add_losing',
        text: `賠錢加碼 ${bad.length} 筆`,
        detail: bad.map(({ x, down }) => `${tradeLabel(x)} 均價 ${fmtMax(x.prev_cost, 2)} → 加碼 ${
          fmt(x.quantity)} @ ${fmtMax(x.price, 2)}（差 ${fmt(down * 100)}%）`).join('、') });
    }
  }

  return out;
}
