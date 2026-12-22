import { $, DEFAULT_SETTINGS, esc, fail, num, round2, sb, state, toast, todayISO } from './core.js';

import { ivSince } from './instruments.js';

import { ensureLevSeries } from './leverage.js';

import { compute } from './portfolio.js';

import { render } from './render.js';

const MARKET_QUERIES = {
  themeTrend: () => sb.rpc('theme_trend', {
    p_months: 1
  }),
  themeMembers: () => sb.rpc('theme_members', {}),
  themeInfo: () => sb.from('theme_info').select('*'),
  themeVal: () => sb.rpc('theme_valuation', {}),
  _risk: () => sb.rpc('app_risk', {}),
  usThemeTrend: () => sb.rpc('us_theme_trend', {}),
  usThemeMembers: () => sb.rpc('us_theme_members', {}),
  futMargin: () => sb.from('fut_margin').select('symbol,name,tier,mm_rate,im_rate,mm_amt,im_amt'),
  optSettle: () => sb.from('opt_settle').select('expiry,settle_date'),
  themeMeta: () => sb.from('theme_meta').select('*'),
  themeLinks: () => sb.from('theme_links').select('*'),
  themeDay: () => sb.rpc('theme_day', {}),
  alerts: () => sb.rpc('active_alerts', {
    p_days: 10
  }),
  themeEtf: () => sb.rpc('theme_etf', {}),
  marketLive: () => sb.from('market_live').select('*'),
  idxDaily: () => sb.from('idx_daily').select('d,high,low,close,prev_close').order('d', {
    ascending: false
  }).limit(10)
};

const personalQueries = uid => ({
  _settings: () => sb.from('settings').select('*').eq('user_id', uid).maybeSingle(),
  stocks: () => sb.from('stocks').select('*').order('created_at'),
  futures: () => sb.from('futures').select('*').order('created_at'),
  us: () => sb.from('us_stocks').select('*').order('created_at'),
  balances: () => sb.from('balances').select('*').order('kind').order('created_at'),
  stockViews: () => sb.from('stock_views').select('symbol,score,note'),
  snapshots: () => sb.from('snapshots').select('*').order('snap_date', {
    ascending: false
  }).limit(730),
  ddPeak: () => sb.from('dd_peak').select('*'),
  trades: () => sb.from('trades').select('*').order('trade_date', {
    ascending: false
  }).order('created_at', {
    ascending: false
  }).limit(500),
  options: () => sb.from('options').select('*').order('expiry').order('strike'),
  usOpts: () => sb.from('us_options').select('*').order('expiry').order('strike'),
  warrants: () => sb.from('warrants').select('*').order('created_at'),
  ivHistory: () => sb.from('warrant_iv_history').select('code,as_of,iv').gte('as_of', ivSince()).order('as_of'),
  _fwds: () => sb.from('market_prices').select('symbol,price,as_of').eq('market', 'opt').like('symbol', 'FWD|%'),
  valuation: () => sb.rpc('my_valuation', {}),
  rules: () => sb.from('rules').select('*').eq('active', true).order('sort'),
  rotationList: () => sb.from('rotation_list').select('period,symbol,name,note').order('period', {
    ascending: false
  }),
  cashItems: () => sb.from('cash_items').select('*').order('sort').order('created_at'),
  cashMonths: () => sb.from('cash_months').select('*').order('month', {
    ascending: false
  }).limit(60),
  journalDays: () => sb.rpc('journal_days', {
    p_limit: 120
  }),
  priceStatus: () => sb.from('price_status').select('market,as_of,updated_at,symbols')
});

async function runQueries(queries) {
  const keys = Object.keys(queries);
  const results = await Promise.all(keys.map(k => queries[k]()));
  for (const r of results) if (r.error && r.error.code !== '42P01') throw r.error;
  return Object.fromEntries(keys.map((k, i) => [ k, results[i].data ]));
}

function assignState(d) {
  for (const [k, v] of Object.entries(d)) {
    if (!k.startsWith('_')) state[k] = v ?? [];
  }
  if ('_risk' in d) {
    const risk = d._risk ?? [];
    state.riskStats = risk.filter(r => r.market === 'tw');
    state.usStats = risk.filter(r => r.market === 'us');
  }
}

export async function loadAll() {
  state.etfBoard = null;
  if (state.guest) {
    assignState(await runQueries(MARKET_QUERIES));
    state.settings = {
      ...DEFAULT_SETTINGS
    };
    return;
  }
  const d = await runQueries({
    ...MARKET_QUERIES,
    ...personalQueries(state.user.id)
  });
  assignState(d);
  await ensureLevSeries();
  state.settings = d._settings ? {
    ...DEFAULT_SETTINGS,
    ...d._settings
  } : {
    ...DEFAULT_SETTINGS
  };
  state.optExpiries = (d._fwds ?? []).map(r => ({
    expiry: String(r.symbol).split('|')[1],
    forward: num(r.price),
    as_of: r.as_of
  })).sort((a, b) => a.expiry.localeCompare(b.expiry));
  state.priceInfo = [ ...state.priceStatus ].sort((a, b) => a.updated_at < b.updated_at ? 1 : -1)[0] ?? null;
}

function renderLoadFailure(err) {
  const el = $(`.tab-panel[data-tab="${state.tab}"]`);
  if (!el) return;
  if (el.innerHTML.trim()) return toast('更新失敗，畫面上是上次載入的資料', 4e3);
  const off = typeof navigator !== 'undefined' && navigator.onLine === false;
  el.innerHTML = `\n    <div class="card">\n      <div class="list-title" role="heading" aria-level="2">${off ? '目前離線' : '連不上伺服器'}</div>\n      <p class="sub">${off ? '沒有網路，讀不到你的部位與行情。' : '連得上網路，但伺服器沒有回應。'}\n        <b>你的資料沒有任何變動</b>，連上線之後按下面重新載入就會回來。</p>\n      <p class="sub muted">這裡刻意不顯示任何數字。抓不到資料時把欄位填 0，\n        看起來會像「淨資產歸零」，那比空白危險得多。</p>\n      <button type="button" class="primary block" id="retry-load">重新載入</button>\n      <p class="hint">${esc(String(err?.message || err || '').slice(0, 160))}</p>\n    </div>`;
  const b = $('#retry-load', el);
  if (b) b.onclick = () => {
    b.disabled = true;
    b.textContent = '載入中…';
    refresh();
  };
}

export async function refresh(msg) {
  try {
    await loadAll();
    render();
    if (msg) toast(msg);
  } catch (e) {
    console.error(e);
    renderLoadFailure(e);
  }
}

const REFRESH_STAGES = [ [ 'tw', '台股' ], [ 'fut', '指數期貨' ], [ 'opt', '選擇權' ], [ 'war', '權證' ], [ 'fx', '匯率' ], [ 'us', '美股' ], [ 'val', '估值' ], [ 'rev', '月營收' ], [ 'fin', '季報' ], [ 'est', '分析師預估' ], [ 'risk', '報酬/波動' ], [ 'usx', '美股產業' ], [ 'sync', '套用到持倉' ] ];

const isTimeout = e => e?.code === '57014' || /statement timeout|canceling statement/i.test(String(e?.message || ''));

export async function runStagedRefresh(onStage) {
  const done = [];
  for (const [kind, label] of REFRESH_STAGES) {
    if (onStage) onStage(label, done.length, REFRESH_STAGES.length);
    try {
      const {data: data, error: error} = await sb.rpc('refresh_market', {
        p_kind: kind
      });
      if (error) throw error;
      done.push({
        kind: kind,
        label: label,
        ok: true,
        rows: data?.rows ?? 0,
        cached: !!data?.cached
      });
    } catch (e) {
      console.warn('refresh ' + kind, e);
      done.push({
        kind: kind,
        label: label,
        ok: false,
        msg: e?.message || String(e),
        slow: isTimeout(e)
      });
    }
  }
  if ((state.usOpts || []).length) {
    if (onStage) onStage('美股選擇權', done.length, REFRESH_STAGES.length + 1);
    try {
      const {data: data, error: error} = await sb.rpc('refresh_us_options', {});
      if (error) throw error;
      done.push({
        kind: 'usopt',
        label: '美股選擇權',
        ok: true,
        rows: data ?? 0,
        cached: false
      });
    } catch (e) {
      console.warn('refresh usopt', e);
      done.push({
        kind: 'usopt',
        label: '美股選擇權',
        ok: false,
        msg: e?.message || String(e),
        slow: isTimeout(e)
      });
    }
  }
  return done;
}

export function refreshSummary(done) {
  const bad = done.filter(d => !d.ok);
  if (!bad.length) return null;
  const slow = bad.filter(d => d.slow), broke = bad.filter(d => !d.slow);
  const parts = [];
  if (slow.length) parts.push(slow.map(d => d.label).join('、') + ' 來源太慢，排程會自動補');
  if (broke.length) parts.push(broke.map(d => d.label).join('、') + ' 更新失敗');
  return parts.join('；');
}

export const allCached = done => done.length > 0 && done.every(d => d.ok && d.cached);

let syncHideTimer;

let syncDismissed = false;

function syncBar() {
  return {
    bar: $('#sync-bar'),
    fill: $('#sync-bar .sync-fill'),
    text: $('#sync-bar .sync-text')
  };
}

function syncStart() {
  syncDismissed = false;
}

function syncShow(label, i, total) {
  if (syncDismissed) return;
  const {bar: bar, fill: fill, text: text} = syncBar();
  if (!bar) return;
  clearTimeout(syncHideTimer);
  bar.classList.remove('failed');
  bar.hidden = false;
  fill.style.width = `${Math.round(i / total * 100)}%`;
  text.textContent = `更新中 ${i + 1}/${total}・${label}`;
}

function syncFinish(msg, bad) {
  const {bar: bar, fill: fill, text: text} = syncBar();
  if (!bar || syncDismissed || bar.hidden) return;
  fill.style.width = '100%';
  bar.classList.toggle('failed', !!bad);
  text.textContent = msg;
  clearTimeout(syncHideTimer);
  syncHideTimer = setTimeout(syncHide, bad ? 6e3 : 2500);
}

function syncHide(byUser) {
  const {bar: bar, fill: fill} = syncBar();
  if (!bar) return;
  if (byUser) syncDismissed = true;
  clearTimeout(syncHideTimer);
  bar.hidden = true;
  bar.classList.remove('failed');
  fill.style.width = '0';
}

export function bindSyncBar() {
  const b = $('#sync-dismiss');
  if (b) b.onclick = () => syncHide(true);
}

const MANUAL_COOLDOWN_MS = 6e4;

let lastManualRefresh = 0;

export async function refreshPrices({force: force = false} = {}) {
  const waited = Date.now() - lastManualRefresh;
  if (!force && waited < MANUAL_COOLDOWN_MS) {
    return toast(`剛剛才更新過，${Math.ceil((MANUAL_COOLDOWN_MS - waited) / 1e3)} 秒後可以再按`);
  }
  lastManualRefresh = Date.now();
  const btn = $('#refresh-btn');
  btn.classList.add('spin');
  syncStart();
  try {
    const done = await runStagedRefresh(syncShow);
    state.retSeries = null;
    await loadAll();
    render();
    const bad = refreshSummary(done);
    syncFinish(bad ? bad + '，其餘已更新' : allCached(done) ? '已是最新（剛剛更新過，直接用快取）' : `報價已更新（${statusOf('tw')?.as_of ?? ''}）`, bad);
  } catch (e) {
    lastManualRefresh = 0;
    syncHide();
    fail(e);
  } finally {
    btn.classList.remove('spin');
  }
}

export async function applyCachedPrices() {
  try {
    await sb.rpc('sync_my_positions');
  } catch (e) {
    console.warn('sync_my_positions 失敗', e);
  }
}

export async function refreshUsOptions() {
  try {
    await sb.rpc('refresh_us_options', {});
  } catch (e) {
    console.warn('refresh_us_options 失敗', e);
  }
}

export async function saveSnapshot() {
  const c = compute();
  const date = todayISO();
  const existing = state.snapshots.find(s => s.snap_date === date);
  if (existing && existing.note !== 'auto' && !confirm(`今天（${date}）已有快照，要覆蓋嗎？`)) return;
  const payload = {
    user_id: state.user.id,
    snap_date: date,
    price_as_of: statusOf('tw')?.as_of ?? null,
    total_assets: round2(c.totalAssets),
    liabilities: round2(c.liabilities),
    net_assets: round2(c.netAssets),
    stock_value: round2(c.stockValue),
    us_value: round2(c.usValue),
    futures_margin: round2(c.futEquity),
    futures_notional: round2(c.futGross),
    cash: round2(c.cash),
    leverage_asset: round2(c.leverageAsset),
    leverage_exposure: round2(c.leverageExposure),
    target_amount: round2(c.target),
    note: null
  };
  const {error: error} = await sb.from('snapshots').upsert(payload, {
    onConflict: 'user_id,snap_date'
  });
  if (error) return fail(error);
  await refresh('快照已儲存');
}

export async function deleteSnapshot(id) {
  if (!confirm('刪除這筆快照？')) return;
  const {error: error} = await sb.from('snapshots').delete().eq('id', id);
  if (error) return fail(error);
  await refresh('已刪除');
}

export const MARKET_NAME = {
  tw: '台股',
  fut: '指數期貨',
  us: '美股',
  fx: '匯率'
};

export const statusOf = m => state.priceStatus.find(p => p.market === m);

export const newestAsOf = () => state.priceStatus.map(p => p.as_of).filter(Boolean).sort().pop() || null;
