import { $, $$, esc, fail, fmt, fmtMax, isNum, norm, num, sb, state, toast } from '../core.js';

import { refresh as reloadAll } from '../data.js';

import { assumedMu, betaVs, dropZ, exposureRows, indexLeverage, indexSignal, loadSeries, marginRoom, maxSharpe, moveOdds, portVol, riskContrib, riskParity, scaleTo, sharpeOf, statsOf, usableKeys } from '../risk.js';

import { usLeverage } from '../instruments.js';

import { compute } from '../portfolio.js';

import { TW_STOCKS, attachLookup, resolveTwSymbol } from '../symbols.js';

const PICK_KEY = 'allocPicks';

const TARGETS = [ .75, 1, 1.5, 2 ];

const MODE_KEY = 'allocMode';

const NOFIN_KEY = 'allocNoFin';

const EXCL = () => localStorage.getItem(NOFIN_KEY) === '1' ? [ '金融保險業' ] : null;

const DDK_KEY = 'allocDdK';

const ASSETS_KEY = 'allocAssets';

const guestAssets = () => {
  const v = num(localStorage.getItem(ASSETS_KEY));
  return v > 0 ? v : 1e6;
};

const VIEW_STEP = .5;

const VIEW_LABEL = {
  '-2': '很看壞',
  '-1': '看壞',
  0: '中性',
  1: '看好',
  2: '很看好'
};

const viewOf = sym => num((state.stockViews || []).find(v => String(v.symbol) === String(sym))?.score);

async function setView(sym, score) {
  try {
    if (num(score) === 0) {
      const {error: error} = await sb.from('stock_views').delete().eq('user_id', state.user.id).eq('symbol', String(sym));
      if (error) throw error;
    } else {
      const {error: error} = await sb.from('stock_views').upsert({
        user_id: state.user.id,
        symbol: String(sym),
        score: num(score),
        updated_at: (new Date).toISOString()
      }, {
        onConflict: 'user_id,symbol'
      });
      if (error) throw error;
    }
    await reloadAll();
  } catch (e) {
    fail(e);
  }
}

const ddK = () => localStorage.getItem(DDK_KEY) === '1' ? 1 : 0;

const DEF_IDX_VOL = .27;

const picks = () => {
  try {
    const v = JSON.parse(localStorage.getItem(PICK_KEY) || '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};

const setPicks = v => localStorage.setItem(PICK_KEY, JSON.stringify([ ...new Set(v) ]));

const cache = () => state.retSeries ||= new Map;

async function ensure(symbols) {
  const want = symbols.filter(s => s && !cache().has(s));
  if (!want.length) return false;
  const got = await loadSeries([ ...want, 'TAIEX' ]);
  for (const s of [ ...want, 'TAIEX' ]) cache().set(s, got.get(s) || null);
  return true;
}

const labelOf = sym => {
  const s = String(sym);
  if (s === 'TAIEX') return '加權指數（台指期）';
  if (s.startsWith('IDX:')) return s.slice(4);
  return TW_STOCKS[s] ? `${s} ${TW_STOCKS[s]}` : s;
};

const IDX_SIZES = [ [ '大台 TX', 200 ], [ '小台 MTX', 50 ], [ '微台 TMF', 10 ] ];

function idxLots(exposure) {
  const lvl = num((state.riskStats || []).find(x => String(x.symbol) === 'TAIEX')?.last);
  if (!(lvl > 0)) return '–';
  const micro = exposure / (lvl * 10);
  const mini = exposure / (lvl * 50);
  return `${fmtMax(micro, 1)} 口<span class="sub muted">微台／小台 ${fmtMax(mini, 2)} 口</span>`;
}

function lotValue(sym) {
  const f = (state.futures || []).find(x => norm(x.symbol) === norm(sym) && x.kind === 'stock');
  if (f && num(f.price) > 0) return num(f.price) * num(f.size || 2e3);
  const r = (state.riskStats || []).find(x => String(x.symbol) === String(sym));
  if (r && num(r.last) > 0) return num(r.last) * 2e3;
  const s = (state.stocks || []).find(x => norm(x.symbol) === norm(sym));
  if (s && num(s.price) > 0) return num(s.price) * 2e3;
  return null;
}

function usShares(sym, exposure) {
  const u = (state.us || []).find(x => norm(x.symbol) === norm(sym));
  const rate = num(state.settings?.usd_twd) || 32;
  const lev = u ? Math.abs(usLeverage(u)) : 1;
  const px = u && num(u.price_usd) > 0 ? num(u.price_usd) : num((state.usStats || []).find(x => String(x.symbol) === String(sym))?.price);
  if (!(px > 0)) return '–';
  return `${fmt(exposure / (px * rate * lev))} 股`;
}

const bar = pct => `<span class="rc-bar"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></span>`;

function currentBlock(c) {
  const all = exposureRows().map(r => ({
    ...r,
    exposure: num(r.exposure) * (r.side < 0 ? -1 : 1)
  }));
  const idx = all.filter(r => r.key.startsWith('IDX:'));
  const flat = all.filter(r => !r.key.startsWith('IDX:'));
  const idxExp = idx.reduce((a, r) => a + num(r.exposure), 0);
  if (idxExp !== 0) flat.push({
    key: 'TAIEX',
    exposure: idxExp
  });
  const merged = new Map;
  for (const r of flat) {
    const prev = merged.get(r.key);
    if (prev) prev.exposure += num(r.exposure); else merged.set(r.key, {
      key: r.key,
      exposure: num(r.exposure)
    });
  }
  const rows = [ ...merged.values() ];
  const keys = rows.map(r => r.key);
  const loaded = keys.filter(k => cache().get(k));
  const pickable = usableKeys(cache(), loaded);
  const have = pickable.kept;
  const st = statsOf(cache(), have);
  const miss = [ ...keys.filter(k => !cache().get(k)), ...pickable.dropped ];
  if (!st) {
    return state.guest ? '<p class="muted">沒有登入，所以沒有部位可以分析。下面的「推薦配置」不需要帳號就能用。</p>' : `<p class="muted">還沒有足夠的日報酬資料可以算組合波動${miss.length ? `（缺 ${miss.map(esc).join('、')}）` : ''}。每小時的排程會自動補上。</p>`;
  }
  const assets = num(c.totalAssets);
  const w = have.map(k => num(rows.find(r => r.key === k).exposure) / assets);
  const pv = portVol(w, st);
  const rc = riskContrib(w, st);
  const twii = cache().get('TAIEX');
  const ivol = twii ? statsOf(cache(), [ 'TAIEX' ])?.vol[0] : null;
  const daily = pv / Math.sqrt(252);
  const betas = betaVs(cache(), have);
  const {lev: betaLev, missing: noBeta} = indexLeverage(have, w, betas);
  const notional = (state.futures || []).reduce((a, f) => a + num(f.lots) * num(f.price) * num(f.size), 0);
  const eq = num(c.futEquity);
  const mr = notional > 0 ? marginRoom(notional, eq) : null;
  const worstVol = Math.max(...have.map((k, i) => st.vol[i]), 0);
  const odds = mr && mr.pct > 0 ? moveOdds(mr.pct, worstVol) : null;
  const totExp = have.reduce((a, k) => a + Math.abs(num(rows.find(r => r.key === k).exposure)), 0);
  const list = have.map((k, i) => {
    const r = rows.find(x => x.key === k);
    return {
      k: k,
      label: labelOf(k),
      exp: num(r.exposure),
      vol: st.vol[i],
      rc: rc[i] / pv
    };
  }).sort((a, b) => b.rc - a.rc);
  return `\n    <div class="rc-kpis">\n      <div><span class="rc-k">大盤曝險倍率</span><b class="${betaLev > 2 ? 'loss' : ''}">${fmtMax(betaLev, 2)}x</b>\n        <span class="sub muted">${noBeta.length ? `缺 ${noBeta.length} 檔的 beta` : '指數跌 10%，約 ' + fmt(betaLev * 10) + '%'}</span></div>\n      <div><span class="rc-k">組合年化波動</span><b class="${pv > 1 ? 'loss' : ''}">${fmt(pv * 100)}%</b>\n        ${ivol ? `<span class="sub muted">波動倍率 ${fmtMax(pv / ivol, 2)}x</span>` : ''}</div>\n      <div><span class="rc-k">一天的標準差</span><b>${fmtMax(daily * 100, 1)}%</b>\n        <span class="sub muted">${fmt(assets * daily)} 元／天</span></div>\n      ${mr ? `<div><span class="rc-k">離追繳</span><b class="${mr.pct < .25 ? 'loss' : ''}">${mr.pct === null ? '–' : fmtMax(mr.pct * 100, 1) + '%'}</b>\n        <span class="sub muted">${odds ? `一個月內走到約 ${fmt(odds.p * 100)}%` : ''}</span></div>` : ''}\n    </div>\n    <div class="rc-scroll"><table class="rc-tab"><thead><tr><th>標的</th><th>波動</th>\n      <th title="對加權指數的 beta">beta</th><th title="曝險 × beta，等值的大盤部位">大盤等值</th>\n      <th>曝險佔比</th><th>風險佔比</th></tr></thead><tbody>\n    ${list.map(x => {
    const b = betas.get(x.k);
    return `<tr>\n      <td>${esc(x.label)}${x.exp < 0 ? '<span class="badge">空</span>' : ''}</td>\n      <td>${fmt(x.vol * 100)}%</td>\n      <td>${b === undefined ? '<span class="loss">–</span>' : fmtMax(b, 2)}</td>\n      <td>${b === undefined ? '–' : fmt(x.exp * b)}</td>\n      <td>${fmt(totExp ? Math.abs(x.exp) / totExp * 100 : 0)}%</td>\n      <td class="${x.rc < 0 ? 'gain' : ''}">${fmt(x.rc * 100)}% ${bar(x.rc * 100)}</td></tr>`;
  }).join('')}\n    </tbody></table></div>\n    <p class="sub muted">樣本 ${st.days} 個交易日${miss.length ? `　未納入：${miss.map(esc).join('、')}（資料太短或還沒抓到）` : ''}</p>\n    ${idx.length ? `<p class="sub muted">指數期貨（${idx.map(r => esc(r.label)).join('、')}）\n      併成一筆，用加權指數的日報酬納入計算。</p>` : ''}\n    <p class="hint"><b>兩個倍率要分開看，它們回答不同的問題。</b><br>\n      <b>大盤曝險倍率 ${fmtMax(betaLev, 2)}x</b> ＝ Σ(曝險 × beta) ÷ 總資產。\n      意思是「我現在等於持有多少大盤」，用來回答<b>大盤跌 10% 我大概跌多少</b>。<br>\n      ${ivol ? `<b>波動倍率 ${fmtMax(pv / ivol, 2)}x</b> ＝ 組合波動 ÷ 指數波動。\n      意思是「我承受的總風險相當於開幾倍指數」。<br>\n      ${pv / ivol > betaLev * 1.15 ? `<b>你的波動倍率比大盤曝險倍率高出 ${fmtMax(pv / ivol / (betaLev || 1), 2)} 倍</b>，\n           那個差額是<b>選股帶來的個別風險</b>——押在少數幾檔或同一個族群的結果。\n           它不會因為大盤沒跌就不存在。` : '兩者接近，代表你的風險主要來自大盤本身，不是個股的集中度。'}<br>` : ''}\n      ${noBeta.length ? `<b>⚠ ${noBeta.map(esc).join('、')} 算不出 beta，沒有計入大盤曝險倍率</b>，\n        實際數字比顯示的大。<br>` : ''}\n      風險佔比是「這一檔對組合波動的貢獻」，加起來等於 100%。\n      <b>它跟曝險佔比常常差很多</b>——高波動的標的用少少的錢就能佔掉大部分風險。\n      空單的曝險記成負的，所以它的風險佔比可能是<b>負數</b>，那代表它在扣掉組合的風險，不是壞事。\n      <b>追繳距離在「總覽」那一頁</b>，維持保證金率是逐檔查期交所的（處置股會個別調高，\n      例如 2026-10 的金居是 17.60%，而級距 1 只有 10.35%），不是用一個固定比例估的。</p>`;
}

function allocBlock(c) {
  const sel = picks();
  const loaded = sel.filter(s => cache().get(s));
  const pickable = usableKeys(cache(), loaded);
  const have = pickable.kept;
  const assets = state.guest ? guestAssets() : num(c.totalAssets);
  const sig = indexSignal(cache(), (state.riskStats || []).find(x => String(x.symbol) === 'TAIEX'));
  const mult = state.allocTarget === undefined ? sig ? Math.round(sig.lev * 100) / 100 : 1 : num(state.allocTarget);
  const withIdx = have.includes('TAIEX') ? have : [ ...have, 'TAIEX' ];
  const stIdx = cache().get('TAIEX') && have.length ? statsOf(cache(), withIdx) : null;
  const ivol = stIdx ? stIdx.vol[withIdx.indexOf('TAIEX')] : cache().get('TAIEX') ? statsOf(cache(), [ 'TAIEX' ])?.vol[0] ?? DEF_IDX_VOL : DEF_IDX_VOL;
  const target = mult * ivol;
  const presets = [ ...sig ? [ Math.round(sig.lev * 100) / 100 ] : [], ...TARGETS ];
  const customTarget = () => presets.some(p => Math.abs(p - mult) < 1e-9) ? null : mult;
  const chip = (id, on, label) => `<label class="rc-toggle"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span>${label}</span></label>`;
  const head = `\n    ${state.guest ? `<div class="rc-group"><span class="rc-lab">試算金額（總資產）</span>\n      <div class="rc-add"><input type="number" id="rc-assets" inputmode="numeric"\n        value="${assets}" min="10000" step="10000"></div></div>` : ''}\n    <div class="rc-add">\n      <input type="text" id="rc-sym" autocomplete="off" autocapitalize="characters"\n        placeholder="代號／名稱，或「台指」">\n      <button type="button" class="small" id="rc-add">＋ 加入</button>\n    </div>\n    <div class="rc-btns">\n      <button type="button" class="small" id="rc-top">★ 推薦 20 檔</button>\n      <button type="button" class="small" id="rc-clear">清空</button>\n    </div>\n    <div class="rc-toggles">\n      ${chip('rc-nofin', localStorage.getItem(NOFIN_KEY) === '1', '排除金融股')}\n      ${chip('rc-ddk', localStorage.getItem(DDK_KEY) === '1', '考慮位階')}\n    </div>\n\n    <div class="rc-group"><span class="rc-lab">配置方式</span>\n      <div class="seg rc-seg">${[ [ 'sharpe', '最佳報酬/波動' ], [ 'aggr', '潛在報酬最大' ], [ 'parity', '風險平價' ] ].map(([v, lab]) => `<label><input type="radio" name="rcmode"\n        value="${v}" ${(localStorage.getItem(MODE_KEY) || 'sharpe') === v ? 'checked' : ''}><span>${lab}</span></label>`).join('')}</div></div>\n\n    <div class="rc-group"><span class="rc-lab">整體曝險</span>\n      <div class="seg rc-seg">${presets.filter((v, i, a) => a.indexOf(v) === i).map((tv, i) => `<label><input type="radio" name="rctgt"\n        value="${tv}" ${Math.abs(tv - mult) < 1e-9 ? 'checked' : ''}><span>${sig && i === 0 ? '<b>規則</b><br>' : ''}指數 ${fmtMax(tv, 2)} 倍</span></label>`).join('')}</div>\n      \x3c!-- 自訂倍率。**預設鈕只有五格，但他腦子裡的數字常常落在格子之間**\n           （規則給 2.0、他想試 1.3）。給一個輸入框而不是再加幾顆鈕，\n           因為再加幾顆還是會落在格子之間。上限 5 倍純粹是防手滑打成 50。 --\x3e\n      <label class="rc-custom">自訂\n        <input type="number" id="rc-tgt-custom" step="0.05" min="0" max="5"\n          inputmode="decimal" placeholder="${fmtMax(mult, 2)}"\n          value="${customTarget() === null ? '' : fmtMax(mult, 2)}">\n        <span class="muted">倍</span>\n      </label></div>\n\n    ${sig ? `<p class="sub rc-sig">規則算出來是 <b>${fmtMax(sig.lev, 2)} 倍</b>\n      （純趨勢：指數${sig.above ? '在' : '跌破'} 200 日線，現在是均線的 ${fmtMax(sig.maRatio, 2)} 倍；\n      線上 1.3 倍、線下 0.5 倍）<br>\n      <span class="muted">2026-11-17 起拿掉回撤加碼：崩跌時它會把曝險往上加，舊公式最差的一天 −20%。</span></p>` : ''}\n    <p class="sub muted">指數年化波動 ${fmt(ivol * 100)}%　→　目標組合波動 ${fmt(target * 100)}%</p>`;
  if (!sel.length) {
    return head + `<p class="muted">還沒選標的。加幾檔進來，我算「同樣的風險該怎麼分」。</p>`;
  }
  const st = have.length ? statsOf(cache(), have) : null;
  if (!st) {
    return head + `<div class="rc-picks">${sel.map(s => `<span class="rc-chip">${esc(labelOf(s))}<button type="button" data-rm="${esc(s)}">×</button></span>`).join('')}</div>\n      <p class="muted">資料載入中，或這幾檔還沒有日報酬序列。</p>`;
  }
  const mode = localStorage.getItem(MODE_KEY) || 'sharpe';
  const kk = ddK();
  const rawRatios = have.map((s2, i2) => {
    const base = cache().get(s2)?.ratio;
    if (!isNum(base)) return base;
    let r = num(base);
    if (kk) {
      const d = dropZ(cache(), s2);
      const v = st.vol[i2];
      if (d && v > 0) r += kk * (1 - Math.exp(-Math.abs(d.dd))) / v;
    }
    return r + viewOf(s2) * VIEW_STEP;
  });
  const known = rawRatios.filter(r => isNum(r) && r !== 0);
  const avgR = known.length ? known.reduce((a, b) => a + num(b), 0) / known.length : 1;
  const ratios = rawRatios.map(r => isNum(r) && r !== 0 ? num(r) : avgR);
  const guessed = have.filter((_, i) => !(isNum(rawRatios[i]) && rawRatios[i] !== 0));
  const mu = assumedMu(st, ratios);
  const raw = mode === 'parity' ? riskParity(st) : mode === 'aggr' ? maxSharpe(st, assumedMu(st, ratios, .85), {
    cap: .6
  }) : maxSharpe(st, mu);
  const w = scaleTo(raw, st, target);
  const aBetas = betaVs(cache(), have);
  const {lev: aBetaLev, missing: aNoBeta} = indexLeverage(have, w, aBetas);
  const pv = portVol(w, st);
  const rc = riskContrib(w, st);
  const totExp = w.reduce((a, x) => a + x * assets, 0);
  const shOpt = sharpeOf(raw, st, mu);
  const shPar = sharpeOf(riskParity(st), st, mu);
  const order = have.map((s, i) => i).sort((a, b) => w[b] - w[a]);
  const rows = order.map(i => {
    const s = have[i];
    const exp = w[i] * assets;
    const lv = lotValue(s);
    const held = (state.futures || []).find(f => norm(f.symbol) === norm(s) && f.kind === 'stock');
    const dz = dropZ(cache(), s);
    return `<tr class="${w[i] < 1e-4 ? 'rc-zero' : ''}">\n      <td>${esc(labelOf(s))}</td>\n      <td>${fmtMax(ratios[i], 2)}${guessed.includes(s) ? '<span class="sub muted">估</span>' : kk || viewOf(s) ? `<span class="sub muted">原 ${fmtMax(num(cache().get(s)?.ratio), 2)}</span>` : ''}</td>\n      <td><select class="rc-view" data-view="${esc(s)}" ${state.guest ? 'disabled title="登入後才能存主觀看法"' : ''}>${[ 2, 1, 0, -1, -2 ].map(v => `<option value="${v}" ${viewOf(s) === v ? 'selected' : ''}>${v > 0 ? '+' : ''}${v === 0 ? '－' : v}</option>`).join('')}</select></td>\n      <td>${fmt(st.vol[i] * 100)}%</td>\n      <td class="${dz && dz.z <= -1.5 ? 'gain' : ''}">${dz ? `${fmtMax(dz.z, 1)}σ` : '–'}</td>\n      <td>${fmt(exp)}</td>\n      <td><b>${s === 'TAIEX' ? idxLots(exp) : lv ? `${fmtMax(exp / lv, 2)} 口` : usShares(s, exp)}</b>${lv && s !== 'TAIEX' ? `<span class="sub muted">小型 ${fmtMax(exp / lv * 20, 1)} 口</span>` : ''}</td>\n      <td>${fmt(rc[i] / pv * 100)}%</td>\n      <td class="${held ? '' : 'muted'}">${held ? `${fmtMax(held.lots, 2)} 口` : '－'}</td>\n    </tr>`;
  }).join('');
  const cor = have.length > 1 ? `\n    <div class="rc-scroll"><table class="rc-tab rc-corr"><thead><tr><th></th>${have.map(s => `<th>${esc(String(s))}</th>`).join('')}</tr></thead><tbody>\n    ${have.map((a, i) => `<tr><th>${esc(String(a))}</th>${have.map((b, j) => `<td class="${st.corr[i][j] >= .7 && i !== j ? 'loss' : ''}">${fmtMax(st.corr[i][j], 2)}</td>`).join('')}</tr>`).join('')}\n    </tbody></table></div>` : '';
  return head + `\n    <div class="rc-picks">${sel.map(s => `<span class="rc-chip${cache().get(s) ? '' : ' rc-chip-off'}">${esc(labelOf(s))}<button type="button"\n      data-rm="${esc(s)}">×</button></span>`).join('')}</div>\n    <div class="rc-scroll"><table class="rc-tab"><thead><tr><th>標的</th><th title="過去三年 報酬÷波動">比值</th>\n      <th title="主觀看法，每格調整比值 0.5">看法</th>\n      <th>波動</th><th title="離三個月高點幾個標準差">位階</th><th>建議曝險</th>\n      <th>大型個股期</th><th>風險佔比</th><th>目前</th></tr></thead><tbody>${rows}</tbody></table></div>\n    <p class="rc-sum">合計曝險 <b>${fmt(totExp)}</b> 元　＝ 總資產的 ${fmtMax(totExp / assets, 2)} 倍　組合波動 ${fmt(target * 100)}%\n      <br>大盤曝險倍率 <b>${fmtMax(aBetaLev, 2)}x</b>\n      <span class="sub muted">（Σ 曝險 × beta ÷ 總資產。你上面選的「指數 ${fmtMax(mult, 2)} 倍」\n        是<b>波動</b>目標，這一個是 <b>beta</b> 加權的方向性曝險，兩者不是同一回事——\n        挑到高波動但低 beta 的標的時會差很多，而下單前該看的是這一個。${aNoBeta.length ? `<b>${aNoBeta.map(esc).join('、')} 算不出 beta，未計入。</b>` : ''}）</span>\n      ${order.filter(i => w[i] < 1e-4).length ? `<br><span class="sub muted">有 ${order.filter(i => w[i] < 1e-4).length} 檔配到 0——不是壞掉，是它的風險已經被其他檔涵蓋（看相關係數）</span>` : ''}\n      <br>組合報酬/波動 <b>${fmtMax(shOpt, 2)}</b>\n      <span class="sub muted">（這是用估出來的預期報酬算的，不是實測績效——\n        設定頁「配置最佳化到底做到了什麼」有樣本外的對照表）</span>${mode === 'sharpe' ? `（風險平價會是 ${fmtMax(shPar, 2)}）` : `（最佳化可到 ${fmtMax(shOpt > shPar ? shOpt : shPar, 2)}）`}\n      <span class="sub muted">（樣本 ${st.days} 天${pickable.dropped.length ? `；${pickable.dropped.map(esc).join('、')} 資料太短，未納入` : ''}）</span></p>\n    ${cor}\n    <p class="hint"><b>在固定的波動目標下，「最佳報酬/波動」本來就是報酬最大的組合</b>\n      ——報酬 ＝ 比值 × 目標波動，同樣波動下比值最高的報酬就最高。\n      所以<b>潛在報酬最大</b>調的不是目標，是「你有多相信那組預期報酬」：\n      收縮從一半降到 15%、單檔上限從 35% 放寬到 60%，往比值高的那幾檔壓得更重。\n      押對賺更多，押錯也錯更多。<b>風險平價</b>則完全不看報酬。<br>\n      <b>預期報酬是「假設」不是「預測」</b>：用過去三年的比值往橫斷面平均收縮一半，\n      再乘回各自的波動。單檔上限 35%——沒有上限的最佳化幾乎一定會把錢全壓在一檔，\n      那是對估計誤差的過度反應。<br>\n      <b>位階加權</b>把三個月跌幅加進報酬再除波動，等於問「不算這段回檔，它的報酬是多少」。\n      <b>回測站不住</b>：用 App 的比值定義（簡單報酬）測出來是每期 −0.14%、t = −0.83。\n      我第一版測出 +0.40% 是因為分子誤用了對數報酬，那會把極端報酬壓扁\n      （旺矽年化 212% 取對數只剩 1.14），那個效果被我誤算成位階的功勞。\n      <b>換個尺度就變號的效果不是真的效果</b>——這個開關只是讓排序符合你看位階的直覺，\n      不要當成優勢。\n      開著的時候會強制要求原始比值不低於加權指數，否則它會變成「誰跌最慘買誰」。<br>\n      <b>位階</b>是「離三個月高點幾個標準差」。算法：取最近 63 個交易日的日對數報酬，\n      分母 = 這 63 天的標準差 × √63（＝三個月的一個標準差），\n      分子 = 今天收盤相對這 63 天內最高收盤的對數報酬（≤ 0，今天就是高點時為 0）。\n      跌 20% 在月波動 10% 的股票上是 −1.2σ，\n      但指數只跌 10%、月波動 4%，卻是 −1.4σ，其實更極端——**用百分比比不同標的會比錯**。\n      2026-09-23 之前這個數字算反了（量的是離最低點多遠），漲最多的反而最負。<br>\n      <b>看法</b>是你自己的判斷，每一格把比值調 ${VIEW_STEP}\n      （在波動 60% 的股票上約等於年化 ±30%、波動 25% 的約 ±12.5%——\n      一格在不同標的上代表同樣的「每單位風險值不值得」）。\n      刻意只給五格不讓你填數字：<b>填數字會產生精確的錯覺</b>，看法本來就是序位判斷。\n      它存在雲端、跟著帳號走。<br>\n      <b>但要知道這是整套裡最不可靠的輸入</b>——最佳化會忠實放大你給的任何觀點，\n      包括錯的。看法設得越極端，單檔上限那條護欄就越重要。<br>\n      單檔要獨立抓就用這條：<b>曝險 ＝ 總資產 × 風險預算 ÷ 年化波動</b>。</p>`;
}

export const watchList = () => [ ...new Set([ ...exposureRows().filter(r => !r.key.startsWith('IDX:')).map(r => r.key), ...picks(), 'TAIEX' ]) ];

const Z_HIT = -2;

export async function loadDropHits() {
  try {
    const {data: data, error: error} = await sb.rpc('drop_hits', {
      p_z: Z_HIT,
      p_scope: 'fut',
      p_limit: 12,
      p_exclude_ind: EXCL()
    });
    if (error) throw error;
    return data || [];
  } catch {
    return [];
  }
}

export function renderDropWatch(el) {
  if (!el) return;
  loadDropHits().then(hits => {
    if (!hits.length) {
      el.innerHTML = '';
      return;
    }
    const held = new Set(watchList());
    el.innerHTML = `\n      <div class="card list">\n        <div class="list-title" role="heading" aria-level="2">位階警示（≤ ${Z_HIT}σ）</div>\n        <div class="rc-scroll"><table class="rc-tab"><thead><tr>\n          <th>標的</th><th>位階</th><th>近三個月跌幅</th><th>年波動</th>\n          <th title="近 21 日年化波動 ÷ 近一年">近期波動</th><th>比值</th>\n        </tr></thead><tbody>\n        ${hits.map(h => {
      const shift = num(h.vol_shift);
      const moved = shift >= 1.2;
      return `<tr>\n          <td>${esc(h.symbol)} ${esc(h.name || '')}${held.has(String(h.symbol)) ? '<span class="badge">持有</span>' : ''}${moved ? '<span class="badge warn-badge">波動變了</span>' : ''}</td>\n          <td class="${moved ? 'muted' : 'gain'}">${fmtMax(num(h.z), 2)}σ</td>\n          <td>${fmt(num(h.dd) * 100)}%</td>\n          <td>${fmt(num(h.vol1y) * 100)}%</td>\n          <td class="${moved ? 'loss' : ''}">${fmt(num(h.vol_recent) * 100)}%${shift ? `<span class="sub muted">${fmtMax(shift, 2)}x</span>` : ''}</td>\n          <td>${fmtMax(num(h.ratio), 2)}</td></tr>`;
    }).join('')}\n        </tbody></table></div>\n        <p class="hint">離<b>近三個月高點</b>超過 ${-Z_HIT} 個標準差，而且實際跌幅 ≥ 12%、\n          報酬/波動不低於加權指數。<br>\n          <b>兩個條件缺一不可。</b>只看標準差會掃出一堆金融股——波動 20% 的金控跌一點點\n          就是好幾個標準差，但那個跌幅小到沒有交易價值；只看跌幅則會一直掃到高波動股，\n          因為它們本來就天天在跌。<br>\n          <b>標了「波動變了」的那幾檔，位階數字不能當真。</b>z 分數的分母是歷史波動，\n          一檔年化 18% 的股票跌 27%，代表那個波動估計已經不適用——分母是舊的，z 會被高估。\n          近 21 日波動超過近一年 1.2 倍就標出來。<br>\n          實測 2022-2026：−2σ 以下的樣本未來 20 個交易日平均 <b>+2.93%</b>、勝率 64%\n          （全市場 347 個樣本，t ≈ 2.3）。<b>但那是全市場的數字</b>——在報酬/波動前段的\n          好標的裡，回檔與未來報酬其實是 U 型（貼近高點最好、−1σ 附近最差），\n          所以這張表只拿來看極端值，不是「回檔就買」的理由。</p>\n      </div>`;
  });
}

export function renderAlloc(el) {
  if (!el) return;
  const c = compute();
  el.innerHTML = `\n    <div class="card list rc-card">\n      <div class="list-title" role="heading" aria-level="2">現在的組合風險</div>\n      <div data-rc-now>${currentBlock(c)}</div>\n    </div>\n    <div class="card list rc-card">\n      <div class="list-title" role="heading" aria-level="2">推薦配置</div>\n      <div data-rc-alloc>${allocBlock(c)}</div>\n    </div>`;
  const input = $('#rc-sym', el);
  const add = () => {
    const raw = norm(input.value);
    if (!raw) return;
    const IDX_ALIAS = [ '台指', '台指期', '加權', '加權指數', 'TAIEX', 'TX', 'MTX', 'TMF', '大盤' ];
    const sym = IDX_ALIAS.includes(raw) ? 'TAIEX' : /^[0-9]/.test(raw) ? resolveTwSymbol(raw) : raw;
    if (sym !== 'TAIEX' && !/^[0-9]{4,6}[A-Z]?$/.test(sym) && !/^[A-Z][A-Z.]{0,5}$/.test(sym)) return;
    setPicks([ ...picks(), sym ]);
    input.value = '';
    refresh(el);
  };
  if (input) {
    attachLookup(input, 'tw', (m, picked) => {
      if (picked) {
        input.value = m.code;
        add();
      }
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        add();
      }
    });
  }
  const btn = $('#rc-add', el);
  if (btn) btn.onclick = add;
  const top = $('#rc-top', el);
  if (top) {
    top.onclick = async () => {
      top.disabled = true;
      top.textContent = '載入中…';
      try {
        const {data: data, error: error} = await sb.rpc('top_ratio', {
          p_limit: 20,
          p_scope: 'fut',
          p_exclude_ind: EXCL(),
          p_dd_k: ddK()
        });
        if (error) throw error;
        if (!data || !data.length) {
          toast('目前沒有符合條件的標的', 2500);
          return;
        }
        setPicks([ 'TAIEX', ...data.map(r => String(r.symbol)) ]);
        await ensure(picks());
        renderAlloc(el);
      } catch (e) {
        fail(e);
      } finally {
        top.disabled = false;
      }
    };
  }
  const clr = $('#rc-clear', el);
  if (clr) clr.onclick = () => {
    setPicks([]);
    renderAlloc(el);
  };
  $$('select[data-view]', el).forEach(sel => sel.onchange = () => {
    setView(sel.dataset.view, sel.value);
  });
  const ai = $('#rc-assets', el);
  if (ai) {
    ai.onchange = () => {
      localStorage.setItem(ASSETS_KEY, String(num(ai.value) > 0 ? num(ai.value) : 1e6));
      renderAlloc(el);
    };
  }
  const dk = $('#rc-ddk', el);
  if (dk) {
    dk.onchange = () => {
      localStorage.setItem(DDK_KEY, dk.checked ? '1' : '0');
      renderAlloc(el);
    };
  }
  const nf = $('#rc-nofin', el);
  if (nf) {
    nf.onchange = () => {
      localStorage.setItem(NOFIN_KEY, nf.checked ? '1' : '0');
      if (nf.checked) setPicks(picks().filter(s => !/^28[0-9]{2}$/.test(s)));
      renderAlloc(el);
    };
  }
  $$('input[name=rcmode]', el).forEach(r => r.onchange = () => {
    localStorage.setItem(MODE_KEY, r.value);
    renderAlloc(el);
  });
  const tc = $('#rc-tgt-custom', el);
  if (tc) {
    const applyCustom = () => {
      const v = num(tc.value);
      if (tc.value === '' || !(v > 0)) return;
      state.allocTarget = Math.min(5, v);
      renderAlloc(el);
    };
    tc.onchange = applyCustom;
    tc.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyCustom();
      }
    };
  }
  $$('[data-rm]', el).forEach(b => b.onclick = () => {
    setPicks(picks().filter(s => s !== b.dataset.rm));
    refresh(el);
  });
  $$('input[name=rctgt]', el).forEach(r => r.onchange = () => {
    state.allocTarget = num(r.value);
    refresh(el);
  });
  const need = [ ...exposureRows().filter(r => !r.key.startsWith('IDX:')).map(r => r.key), ...picks(), 'TAIEX' ];
  ensure(need).then(changed => {
    if (changed) renderAlloc(el);
  });
}

function refresh(el) {
  const need = picks();
  ensure(need).then(() => renderAlloc(el));
  renderAlloc(el);
}
