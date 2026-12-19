# 資產管理系統

手機 Chrome 就能用的個人資產登記與淨值 / 槓桿追蹤工具。
純靜態網頁（無需 build），後端用 **Supabase 免費方案**（Postgres 資料庫 + Email 登入）。

功能：
- **每日報價自動更新**：收盤價、期貨結算價、美股、美金匯率每天自動抓，手機不用開著，也不用自己改數字
- **記一筆交易**：選買/賣、打代號、輸入張數（或股數／口數）與價格，自動加減部位、重算均價
- **代號自動帶名稱**：台股打 `2330` 或「台積」就跳出台積電（上市＋上櫃約 2,700 檔）；期貨打「小台」自動帶每點價值
- **期貨**：指數期貨（大台/小台/微台/電子/金融）與**個股期貨**（大型 2 張、小型 100 股），權益數計入總資產、名目金額計入曝險
- **圖表**：圓餅圖可切換「資產組成」與「曝險明細」（每一檔股票、每一筆期貨各自的曝險佔比）；
  折線圖有資產走勢與槓桿走勢；**買賣收益**有累計已實現損益折線圖與單日長條圖
- **當沖**：同一天同一標的既有買也有賣會自動標記，收益分成「當沖」與「波段」兩欄
- **期貨也有平均成本與損益**，跟股票一樣；沒填成本就不顯示損益
- **歷史交易紀錄**，可刪除並自動還原部位
- **台指選擇權**：權利金市值計入資產、delta 曝險計入槓桿、最大風險獨立顯示。
  delta 由期交所每日結算價自動反推，不用手動輸入
- **權證**：輸入 6 碼代號即可，履約價、行使比例、到期日自動帶入；
  隱波、delta、theta、實質槓桿每日自動反推；**發行券商調降隱波會自動標示**
- **族群趨勢**：把成分股的月營收加總比去年同期，得出**整個產業的營收年增率**（39 個族群、184 檔）。
- **本益比**：近四季本益比每天自動抓官方公告；26/27/28 年預估本益比 = 現價 ÷ 預估 EPS，股價自動、預估自填。
- **心得與紀律**：每日交易日誌，加上會在下單當下跳出來的規則檢查。
- **期貨轉倉**：填兩個成交價，自動記成平倉＋建倉兩筆，並算好兩邊的手續費與交易稅。
- **報酬/波動**：用加權指數當及格線的選股計分，低於指數代表承受的波動換不到相稱的報酬。
- **配置**：用日報酬算真實的相關係數矩陣，算出現在的組合波動、誰在製造風險、離追繳多遠；
  再試算「同樣的風險該怎麼分」。目標用「指數的幾倍」當單位（可自訂），不是固定的波動百分比。
  **同時給「大盤曝險倍率」與「波動倍率」**，兩者的差額就是選股帶來的個別風險。
  附一張樣本外對照表，老實說明最佳化做到的其實不多。
- **美股 AI 產業地圖**：39 個族群、126 檔，用分析師的營收預估當前瞻的產業趨勢訊號。
  衡量的是產業景氣本身，不是股價漲跌
- 登記 **台股、期貨、選擇權、權證、複委託（USD）、現金、期貨權益數、負債**
- 自動算 **總資產、淨資產、槓桿①（資產槓桿）、槓桿②（曝險槓桿）**、目標達成率
- 一鍵存 **每日快照**，在「紀錄」看淨資產與槓桿的變化
- Email + 密碼登入，資料以 Row Level Security 隔離，只有自己看得到

---

## 1. 建立 Supabase 專案（免費）

1. 到 <https://supabase.com> 註冊，**New project**，區域選 Singapore 或 Tokyo（離台灣近）。
2. 左側 **SQL Editor → New query**，依序執行兩個檔案（都可重複執行）：
   - `supabase/schema.sql` — 建立資料表、RLS 政策與索引
   - `supabase/prices.sql` — 建立每日自動更新報價的排程
3. 左側 **Project Settings → API**，複製：
   - `Project URL`
   - `anon` `public` key
4. 打開 `config.js`，填入這兩個值：
   ```js
   export const SUPABASE_URL = 'https://xxxxxxxx.supabase.co';
   export const SUPABASE_ANON_KEY = 'eyJhbGciOi...';
   ```
   anon key 本來就是設計給前端用的，資料由資料庫的 RLS 保護，放在公開網頁沒問題。

## 2. 建立自己的帳號（建議做法）

個人使用最省事、也最安全的方式是**自己在後台建帳號、然後關閉公開註冊**：

1. **Authentication → Users → Add user → Create new user**，輸入 Email 與密碼，勾選 **Auto Confirm User**。
2. **Authentication → Sign In / Providers → Email**，關閉 **Allow new users to sign up**（可選，關掉後別人就不能在你的網站註冊）。

之後直接用網頁上的「登入」即可。若想改用網頁「註冊」功能也可以，Supabase 會寄確認信（免費方案每小時只有少量額度）。

## 3. 本機試跑

ES module 不能用 `file://` 直接開，需要一個靜態伺服器：

```powershell
cd asset-manager
python -m http.server 8000
# 開 http://localhost:8000
```

## 4. 部署到 GitHub Pages（讓手機可以用）

你已經有 `matthewhsieh.github.io` 這個 repo，把整個資料夾放進去即可：

```powershell
# 在 code 資料夾
Copy-Item -Recurse asset-manager matthewhsieh.github.io\asset-manager
cd matthewhsieh.github.io
git add asset-manager
git commit -m "add asset manager"
git push
```

幾分鐘後網址是 **https://matthewhsieh.github.io/asset-manager/**

然後回 Supabase：**Authentication → URL Configuration**
- **Site URL** 填 `https://matthewhsieh.github.io/asset-manager/`
- **Redirect URLs** 加同一個網址（忘記密碼、註冊確認信會導回這裡）

## 5. 手機使用

1. Android Chrome 開上面的網址並登入。
2. 右上角選單 → **加到主畫面**，之後就像 App 一樣全螢幕開啟。
3. 登入狀態會保留，不用每次輸入密碼。
