export const DISCLAIMER_ONE_LINE = '本工具僅供個人記帳與研究，不是投資建議；數字可能延遲或錯誤，下單前請自行向券商與官方來源查證。';

const ACK_KEY = 'disclaimerAck';

const ACK_VERSION = '2026-09-12';

export function disclaimerAcked() {
  try {
    return localStorage.getItem(ACK_KEY) === ACK_VERSION;
  } catch {
    return false;
  }
}

export function ackDisclaimer() {
  try {
    localStorage.setItem(ACK_KEY, ACK_VERSION);
  } catch {}
}

export const ackBannerHtml = () => `\n  <div class="card ack-card">\n    <div class="list-title" role="heading" aria-level="2">開始之前</div>\n    <p class="sub">${DISCLAIMER_ONE_LINE}</p>\n    <p class="sub muted">完整說明在「設定 → 免責聲明與資料來源」，隨時可以回去看。</p>\n    <button type="button" class="block" id="ack-btn">我了解了</button>\n  </div>`;

export const disclaimerCardHtml = () => `\n  <div class="card">\n    <div class="list-title" role="heading" aria-level="2">免責聲明與資料來源</div>\n\n    <dl class="defs">\n      <dt>這是什麼</dt>\n      <dd>一個記錄自己部位、追蹤產業趨勢的工具。<b>不是投資建議，也不是理財顧問服務。</b>\n          它不會、也不能幫你下單：沒有串接任何券商，不經手資金，\n          所有部位都是你自己手動記進來的，跟你實際的帳戶是兩份獨立的資料。\n          畫面上的數字只反映你輸入了什麼，不代表你真實的庫存。</dd>\n\n      <dt>哪些數字是事實，哪些是猜測</dt>\n      <dd><b>事實：</b>收盤價、結算價、月營收、近四季本益比、處置與注意股公告——\n          這些來自證交所、櫃買中心、期交所的公告，每天自動更新。<br>\n          <b>猜測：</b>26／27／28 年本益比的分母是預估 EPS，\n          有的來自公開的分析師整理、有的是人工填的，不同來源可以差一倍；\n          「整體市場預測」是產業研究的引用，標「未查證」的就是還沒查證。<br>\n          <b>推算：</b>權證的隱波與 delta、選擇權的 delta 由收盤價反推，模型只對一般型成立。\n          槓桿型 ETF 的倍數若沒手動填，是從基金名稱推出來的，畫面上會標出推出來的倍數。</dd>\n\n      <dt>可能出錯的地方</dt>\n      <dd>報價有延遲，上櫃的收盤檔 14:15 才出。來源網站改版或斷線時，\n          那一天的資料可能沒更新或不完整——畫面上的「資料日期」就是為了讓你看得出來。\n          <b>對不起來的時候以券商對帳單與官方公告為準。</b>\n          依照這裡的數字下單而產生的任何盈虧，由使用者自行承擔。</dd>\n\n      <dt>資料來源</dt>\n      <dd>臺灣證券交易所、證券櫃檯買賣中心、臺灣期貨交易所、公開資訊觀測站、\n          Yahoo Finance、CMoney。<br>\n          這些資料<b>僅供個人參考使用</b>，各來源的著作權屬於原公布機關，\n          請勿將本工具的內容重製、轉售或再散布。</dd>\n\n      <dt>你的資料</dt>\n      <dd>部位、交易紀錄與心得存在 Supabase，資料表開了 Row Level Security，\n          只有你自己的帳號讀得到。開發者不會、也沒有介面去看你的內容。\n          要整個刪掉的話，用下面「刪除帳號」。</dd>\n    </dl>\n  </div>`;
