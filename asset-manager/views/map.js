import { $, $$, esc, fmt, fmtMax, isNum, norm, num, plClass, signed, state } from '../core.js';

import { heldSymbols, idxRatio, usIdxRatio } from '../portfolio.js';

import { TW_STOCKS } from '../symbols.js';

import { bindStockOpen } from './stock.js';

import { line } from '../widgets.js';

const DESK_Q = typeof matchMedia === 'function' ? matchMedia('(min-width: 900px)') : null;

const isDesk = () => !!(DESK_Q && DESK_Q.matches);

function orderColumn(list, links) {
  const inCol = new Set(list.map(m => m.theme));
  const depth = new Map(list.map(m => [ m.theme, 0 ]));
  const edges = links.filter(l => inCol.has(l.src) && inCol.has(l.dst));
  for (let i = 0; i < list.length; i += 1) {
    let moved = false;
    for (const l of edges) {
      const want = depth.get(l.src) + 1;
      if (depth.get(l.dst) < want) {
        depth.set(l.dst, want);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return [ ...list ].sort((a, b) => depth.get(a.theme) - depth.get(b.theme) || a.parent.localeCompare(b.parent) || num(a.sort) - num(b.sort));
}

const STAGE_HUE = [ '#0d9488', '#6366f1', '#d97706' ];

function glyphOf(theme) {
  const t = String(theme || '').trim();
  const m = t.match(/^[A-Za-z0-9]+/);
  if (m) return m[0].slice(0, 3).toUpperCase();
  return t.slice(0, 1);
}

function computeFocus(mk, sel) {
  if (!sel) return {
    near: new Map,
    path: new Map,
    lit: null
  };
  const links = state.themeLinks.filter(l => l.market === mk);
  const walk = dir => {
    const seen = new Set;
    const queue = [ sel ];
    while (queue.length) {
      const cur = queue.shift();
      for (const l of links) {
        const [a, b] = dir === 'up' ? [ l.dst, l.src ] : [ l.src, l.dst ];
        if (a !== cur || seen.has(b) || b === sel) continue;
        seen.add(b);
        queue.push(b);
      }
    }
    return seen;
  };
  const near = new Map;
  const path = new Map;
  walk('up').forEach(t => path.set(t, 'up'));
  walk('down').forEach(t => path.set(t, 'down'));
  links.filter(l => l.dst === sel).forEach(l => near.set(l.src, 'up'));
  links.filter(l => l.src === sel).forEach(l => near.set(l.dst, 'down'));
  near.set(sel, 'self');
  return {
    near: near,
    path: path,
    lit: new Set([ sel, ...near.keys(), ...path.keys() ])
  };
}

function applyFocus(host, mk, sel) {
  const {near: near, path: path, lit: lit} = computeFocus(mk, sel);
  $$('.mnode', host).forEach(n => {
    const t = n.dataset.node;
    const rel = near.get(t) || '';
    const far = !rel && (path.get(t) || '');
    n.classList.toggle('rel-self', rel === 'self');
    n.classList.toggle('rel-up', rel === 'up');
    n.classList.toggle('rel-down', rel === 'down');
    n.classList.toggle('far', !!far);
    n.classList.toggle('far-up', far === 'up');
    n.classList.toggle('far-down', far === 'down');
    n.classList.toggle('dim', !!sel && !rel && !far);
  });
  $$('.medges path', host).forEach(p => {
    const a = p.dataset.src, b = p.dataset.dst;
    let cls = 'e';
    if (sel) {
      if (a === sel) cls = 'e down'; else if (b === sel) cls = 'e up'; else if (lit && lit.has(a) && lit.has(b)) cls = 'e path'; else cls = 'e off';
    }
    p.setAttribute('class', cls);
    const strong = cls === 'e up' || cls === 'e down';
    p.setAttribute('marker-end', `url(#ar${p.dataset.col}${strong ? 'h' : ''})`);
  });
}

function placePop(wrap, sel, target) {
  const pop = target || $('.mpop.anchored.pinned', wrap) || $('.mpop.anchored', wrap);
  if (!pop || !sel) return;
  const node = $$('.mnode', wrap).find(n => n.dataset.node === sel);
  if (!node) return;
  const box = wrap.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const GAP = 14;
  let y = r.top - box.top + r.height / 2 - ph / 2;
  y = Math.max(0, Math.min(y, Math.max(0, box.height - ph)));
  const lit = $$('.mnode', wrap).filter(n => !n.classList.contains('dim'));
  const covers = x => lit.filter(n => {
    const q = n.getBoundingClientRect();
    const nx = q.left - box.left, ny = q.top - box.top;
    return nx < x + pw && nx + q.width > x && ny < y + ph && ny + q.height > y;
  }).length;
  const right = Math.min(Math.max(0, r.right - box.left + GAP), Math.max(0, box.width - pw));
  const left = Math.min(Math.max(0, r.left - box.left - pw - GAP), Math.max(0, box.width - pw));
  const x = covers(left) <= covers(right) ? left : right;
  pop.style.left = `${Math.round(x)}px`;
  pop.style.top = `${Math.round(y)}px`;
  pop.classList.add('ready');
}

function edgeState(mk, sel, l) {
  if (!sel) return 'e';
  if (l.src === sel) return 'e down';
  if (l.dst === sel) return 'e up';
  const lit = state.mapLit;
  if (lit && lit.has(l.src) && lit.has(l.dst)) return 'e path';
  return 'e off';
}

const CH_PAD = 26;

function drawEdges(wrap, mk, sel) {
  const svg = $('.medges', wrap);
  if (!svg) return;
  const vert = wrap.classList.contains('vert');
  const box = wrap.getBoundingClientRect();
  const pos = new Map;
  $$('.mnode', wrap).forEach(n => {
    const r = ($('.mdisc', n) || n).getBoundingClientRect();
    pos.set(n.dataset.node, {
      l: r.left - box.left,
      r: r.right - box.left,
      t: r.top - box.top,
      b: r.top - box.top + r.height,
      cx: r.left - box.left + r.width / 2,
      cy: r.top - box.top + r.height / 2,
      col: Number(n.dataset.col)
    });
  });
  const W = Math.round(box.width), H = Math.round(box.height);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  const defs = [];
  const dim = [];
  const lit = [];
  let gi = 0;
  for (const l of state.themeLinks.filter(x => x.market === mk)) {
    const a = pos.get(l.src), b = pos.get(l.dst);
    if (!a || !b) continue;
    const on = sel && (l.src === sel || l.dst === sel);
    let x1, y1, x2, y2, d;
    if (vert) {
      const dy = b.t - a.b;
      const near = dy >= 0 && dy < 150;
      if (near && Math.abs(a.cx - b.cx) > 6) {
        x1 = a.cx;
        y1 = a.b;
        x2 = b.cx;
        y2 = b.t;
        const mid = (y1 + y2) / 2;
        d = `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
      } else {
        const leftSide = (a.cx + b.cx) / 2 < box.width / 2;
        const ch = leftSide ? CH_PAD * .45 : box.width - CH_PAD * .45;
        x1 = leftSide ? a.l : a.r;
        y1 = a.cy;
        x2 = leftSide ? b.l : b.r;
        y2 = b.cy;
        const k = Math.min(Math.abs(y2 - y1) * .35, 160);
        d = `M ${x1} ${y1} C ${ch} ${y1 + (y2 > y1 ? k : -k)}, ` + `${ch} ${y2 - (y2 > y1 ? k : -k)}, ${x2} ${y2}`;
      }
    } else if (a.r + 10 <= b.l) {
      x1 = a.r;
      y1 = a.cy;
      x2 = b.l;
      y2 = b.cy;
      const mid = (x1 + x2) / 2;
      d = `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
    } else {
      const left = b.col === 2;
      const x = left ? Math.min(a.l, b.l) - 26 : Math.max(a.r, b.r) + 26;
      x1 = left ? a.l : a.r;
      y1 = a.cy;
      x2 = left ? b.l : b.r;
      y2 = b.cy;
      d = `M ${x1} ${y1} C ${x} ${y1}, ${x} ${y2}, ${x2} ${y2}`;
    }
    const id = `eg${gi++}`;
    defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse"\n      x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">\n      <stop offset="0" stop-color="${STAGE_HUE[a.col]}"/>\n      <stop offset="1" stop-color="${STAGE_HUE[b.col]}"/></linearGradient>`);
    const cls = edgeState(mk, sel, l);
    const strong = cls === 'e up' || cls === 'e down';
    const path = `<path class="${cls}" d="${d}" stroke="url(#${id})"\n      data-src="${esc(l.src)}" data-dst="${esc(l.dst)}" data-col="${b.col}"\n      marker-end="url(#ar${b.col}${strong ? 'h' : ''})"/>`;
    (strong || cls === 'e path' ? lit : dim).push(path);
  }
  const marker = (i, hi) => `<marker id="ar${i}${hi ? 'h' : ''}" viewBox="0 0 8 8"\n    refX="7" refY="4" markerWidth="${hi ? 6 : 5}" markerHeight="${hi ? 6 : 5}"\n    orient="auto-start-reverse" markerUnits="userSpaceOnUse">\n    <path d="M 0 1 L 7 4 L 0 7 z" fill="${STAGE_HUE[i]}" opacity="${hi ? 1 : .55}"/></marker>`;
  svg.innerHTML = `<defs>${[ 0, 1, 2 ].map(i => marker(i) + marker(i, true)).join('')}\n    ${defs.join('')}</defs>${dim.join('')}${lit.join('')}`;
}

const STAGES = [ [ '上游', '原料與設備', '誰供貨給這條鏈' ], [ '中游', '製造與零組件', '把材料變成零件' ], [ '下游', '成品與服務', '賣給終端客戶' ] ];

function themeStats(mk, theme) {
  if (mk === 'tw') {
    const t = state.themeTrend.find(x => x.theme === theme);
    const v = state.themeVal.find(x => x.theme === theme);
    return {
      members: t ? num(t.members) : v ? num(v.total) : null,
      growth: t ? num(t.yoy) : null,
      ratio: v ? v.ratio_median : null,
      pe: v ? v.pe1_median : null
    };
  }
  const u = state.usThemeTrend.find(x => x.theme === theme);
  return {
    members: u ? num(u.members) : null,
    growth: u ? num(u.growth_next) : null,
    ratio: u ? u.ratio_median : null,
    pe: u ? u.pe_next_median : null
  };
}

const linksOf = (mk, theme) => ({
  up: state.themeLinks.filter(l => l.market === mk && l.dst === theme),
  down: state.themeLinks.filter(l => l.market === mk && l.src === theme)
});

export function renderThemeMap(host, mk) {
  const metas = state.themeMeta.filter(m => m.market === mk);
  if (!metas.length) {
    host.innerHTML = '<div class="card"><p class="muted">還沒有產業分類資料。</p></div>';
    return;
  }
  const sel = state.mapPick && metas.some(m => m.theme === state.mapPick) ? state.mapPick : null;
  if (!sel) state.mapScrolledFor = null;
  const desk = isDesk();
  const grp = state.mapGroup || '';
  const held = mk === 'tw' ? heldSymbols() : new Set(state.us.map(s => norm(s.symbol)));
  const memberRows = mk === 'tw' ? state.themeMembers : state.usThemeMembers;
  const mine = new Set(memberRows.filter(m => held.has(norm(m.symbol))).map(m => m.theme));
  const bench = mk === 'tw' ? idxRatio() : usIdxRatio();
  const parents = [ ...new Set(metas.map(m => m.parent)) ];
  const etfBy = new Map(mk === 'tw' ? (state.themeEtf || []).map(r => [ r.theme, r ]) : []);
  const etfMark = theme => {
    const e = etfBy.get(theme);
    const own = num(e && e.top_own);
    if (!e || own < .5) return '';
    return `<span class="metf${own >= 3 ? ' hot' : ''}">${fmt(own, 1)}%</span>`;
  };
  const tile = (m, col) => {
    const s = themeStats(mk, m.theme);
    const owned = mine.has(m.theme);
    return `<button type="button" class="mnode talent${owned ? ' mine' : ''}"\n      data-node="${esc(m.theme)}" data-col="${col}">\n      <span class="mdisc"><span class="mglyph">${esc(glyphOf(m.theme))}</span>\n        <span class="mcount">${fmt(s.members)}</span>${etfMark(m.theme)}</span>\n      <span class="mname">${esc(m.theme)}</span>\n      <span class="mstat ${plClass(num(s.growth))}">${isNum(s.growth) ? signed(num(s.growth) * 100, 0) + '%' : '–'}</span>\n    </button>`;
  };
  const bandInner = (st, title, sub, i) => {
    const list = orderColumn(byStage(st), state.themeLinks.filter(l => l.market === mk));
    if (!list.length) return '';
    const clus = [];
    for (const m of list) {
      let g = clus.find(x => x.name === m.parent);
      if (!g) {
        g = {
          name: m.parent,
          list: []
        };
        clus.push(g);
      }
      g.list.push(m);
    }
    return `<div class="mband-head"><b>${st}</b><span class="muted">${title}</span>\n        <span class="sub muted">${sub}</span></div>\n      ${clus.map(g => `<div class="mclus">\n        <div class="mclus-label">${esc(g.name)}</div>\n        <div class="mclus-nodes">${g.list.map(m => tile(m, i)).join('')}</div>\n      </div>`).join('')}`;
  };
  const byStage = st => metas.filter(m => (m.stage || '中游') === st && (!grp || m.parent === grp)).sort((a, b) => a.parent === b.parent ? num(a.sort) - num(b.sort) : a.parent.localeCompare(b.parent));
  const detailOf = (theme, pinned) => (() => {
    const sel = theme;
    const c = linksOf(mk, sel);
    const meta = metas.find(m => m.theme === sel);
    const s = themeStats(mk, sel);
    const rows = memberRows.filter(m => m.theme === sel);
    const line = (l, dir) => `<div class="mlink">\n      <span class="marrow">${dir === 'up' ? '↑' : '↓'}</span>\n      <button type="button" class="link" data-node="${esc(dir === 'up' ? l.src : l.dst)}">${esc(dir === 'up' ? l.src : l.dst)}</button>\n      ${l.note ? `<span class="sub muted">${esc(l.note)}</span>` : ''}</div>`;
    return `<div class="mpop${desk ? ' anchored' : ' sheet'}${pinned ? ' pinned' : ''}"\n      role="region" aria-label="${esc(sel)} 的說明">\n      ${desk || !pinned ? '' : '<button type="button" class="mpop-grip" data-pop-fold aria-label="收合或展開說明"></button>'}\n      <div class="row-between mpop-bar">\n        <span class="list-title" role="heading" aria-level="2">${esc(sel)}</span>\n        ${pinned ? '<button type="button" class="small" data-node-clear>關閉</button>' : '<span class="sub muted">點一下鎖定</span>'}\n      </div>\n      <p class="sub muted">${esc(meta?.parent || '')}・${esc(meta?.stage || '')}　${fmt(s.members)} 檔${isNum(s.ratio) ? `　報酬/波動 <b class="${num(s.ratio) > bench ? 'gain' : ''}">${fmtMax(s.ratio, 2)}</b>` : ''}${isNum(s.pe) ? `　本益比 ${fmtMax(s.pe, 1)}x` : ''}</p>\n      ${c.up.length ? `<div class="mgroup"><div class="mlabel">誰供貨給它</div>${c.up.map(l => line(l, 'up')).join('')}</div>` : ''}\n      ${c.down.length ? `<div class="mgroup"><div class="mlabel">它供貨給誰</div>${c.down.map(l => line(l, 'down')).join('')}</div>` : ''}\n      ${!c.up.length && !c.down.length ? '<p class="sub muted">這個族群沒有登記上下游關係。</p>' : ''}\n      ${rows.length ? `<div class="mgroup"><div class="mlabel">成分股</div>\n        <div class="chain-row members">${rows.map(m => `<button type="button" class="chip plain" data-stock="${mk}:${esc(norm(m.symbol))}">${esc(m.symbol)} ${esc(m.name || TW_STOCKS[norm(m.symbol)] || '')}${held.has(norm(m.symbol)) ? '<span class="badge day-badge">持有</span>' : ''}</button>`).join('')}</div>\n      </div>` : ''}\n    </div>`;
  })();
  const detail = sel ? detailOf(sel, true) : '';
  host.innerHTML = `\n    <div class="card mhead">\n      <div class="list-title" role="heading" aria-level="2">產業地圖</div>\n      <p class="sub muted">由上往下是供應鏈的流向。${mk === 'tw' ? '台股 39 個族群裡有 35 個互相連通，而且<b>全部匯流到伺服器組裝</b>——這不是很多條鏈，是一條大鏈。' : '美股這張圖同樣由上往下流，終點是雲端與 AI 應用。'}\n        ${desk ? '線就是供應關係，點一格會把它的線亮起來。' : '點任何一格，圖上只會留下它的上下游。'}</p>\n      <div class="mchips">\n        <button type="button" class="chip${grp ? '' : ' on'}" data-group="">全部</button>\n        ${parents.map(p => `<button type="button" class="chip${grp === p ? ' on' : ''}" data-group="${esc(p)}">${esc(p)}</button>`).join('')}\n      </div>\n    </div>\n    <div class="mapwrap${desk ? ' desk' : ' vert'}${sel && !desk ? ' has-sel' : ''}">\n      <svg class="medges" aria-hidden="true"></svg>\n      ${desk ? detail : ''}\n      ${desk ? `<div class="mcols">${STAGES.map(([st, title, sub], i) => {
    const inner = bandInner(st, title, sub, i);
    return inner ? `<div class="mcol band-${i}">${inner}</div>` : '';
  }).join('')}</div>` : `<div class="mbands">${STAGES.map(([st, title, sub], i) => {
    const inner = bandInner(st, title, sub, i);
    return inner ? `<div class="mband band-${i}">${inner}</div>` : '';
  }).join('')}</div>`}\n    </div>\n    ${desk ? '' : detail}\n    <p class="hint">格子的位置就是它在供應鏈的位置，不用再讀標籤。\n      數字是${mk === 'tw' ? '月營收年增（已發生）' : '明年營收預估（前瞻）'}。\n      左邊有藍線的是你有持股的族群。${mk === 'tw' ? `\n      圈上的小數字是<b>主動型 ETF 吃掉的股本比例</b>（族群裡被吃最兇的那一檔），\n      <span class="metf hot">3%</span> 以上轉紅——到那個量級浮額是真的變少了。` : ''}\n      <b>攤開來看最大的用處是檢查自己有沒有把同一條鏈買了很多次</b>——\n      玻纖布 → CCL → PCB → 伺服器組裝是同一條，分開看像四個標的，實際上是一個賭注。</p>`;
  const pick = t => {
    state.mapPick = state.mapPick === t ? null : t;
    renderThemeMap(host, mk);
  };
  $$('[data-node]', host).forEach(b => b.onclick = e => {
    e.stopPropagation();
    pick(b.dataset.node);
  });
  if (desk) {
    const wrap = $('.mapwrap', host);
    let hoverPop = null;
    const clearHover = () => {
      if (hoverPop) {
        hoverPop.remove();
        hoverPop = null;
      }
      applyFocus(host, mk, state.mapPick);
    };
    $$('.mnode', host).forEach(n => {
      n.onmouseenter = () => {
        const t = n.dataset.node;
        if (state.mapPick === t) return;
        applyFocus(host, mk, t);
        if (hoverPop) hoverPop.remove();
        wrap.insertAdjacentHTML('beforeend', detailOf(t, false));
        hoverPop = wrap.lastElementChild;
        hoverPop.classList.add('hover');
        placePop(wrap, t, hoverPop);
        bindStockOpen(hoverPop);
        $$('[data-node]', hoverPop).forEach(b => b.onclick = e => {
          e.stopPropagation();
          pick(b.dataset.node);
        });
      };
      n.onmouseleave = clearHover;
    });
  }
  $$('[data-node-clear]', host).forEach(b => b.onclick = () => {
    state.mapPick = null;
    renderThemeMap(host, mk);
  });
  $$('[data-pop-fold]', host).forEach(b => b.onclick = e => {
    e.stopPropagation();
    const pop = b.closest('.mpop');
    const folded = pop.classList.toggle('folded');
    b.setAttribute('aria-expanded', folded ? 'false' : 'true');
  });
  if (state.mapPick && !state.mapOutside) {
    const clear = () => {
      state.mapPick = null;
      state.mapScrolledFor = null;
      const h = $('[data-themebody]');
      if (h && $('.mapwrap', h)) renderThemeMap(h, state.themeMarket === 'us' ? 'us' : 'tw');
    };
    const inside = el => !!(el && el.closest && (el.closest('.mpop') || el.closest('[data-node]') || el.closest('#info-dialog') || el.closest('.mhead') || el.closest('.topbar')));
    const onClick = e => {
      if (!state.mapPick || inside(e.target)) return;
      clear();
    };
    const timer = setTimeout(() => addEventListener('click', onClick, true), 0);
    state.mapOutside = {
      onClick: onClick,
      timer: timer
    };
    state.mapEsc = e => {
      if (e.key !== 'Escape' || !state.mapPick) return;
      clear();
      e.stopPropagation();
    };
    addEventListener('keydown', state.mapEsc);
  }
  if (!state.mapPick && state.mapOutside) {
    clearTimeout(state.mapOutside.timer);
    removeEventListener('click', state.mapOutside.onClick, true);
    removeEventListener('keydown', state.mapEsc);
    state.mapOutside = null;
    state.mapEsc = null;
  }
  $$('[data-group]', host).forEach(b => b.onclick = () => {
    state.mapGroup = b.dataset.group === state.mapGroup ? '' : b.dataset.group;
    renderThemeMap(host, mk);
  });
  bindStockOpen(host);
  applyFocus(host, mk, sel);
  {
    const wrap = $('.mapwrap', host);
    requestAnimationFrame(() => {
      drawEdges(wrap, mk, sel);
      applyFocus(host, mk, sel);
      if (desk) placePop(wrap, sel);
    });
    clearTimeout(state.mapResizeT);
    state.mapW = innerWidth;
    if (!state.mapBound) {
      state.mapBound = true;
      addEventListener('resize', () => {
        if (innerWidth === state.mapW) return;
        clearTimeout(state.mapResizeT);
        state.mapResizeT = setTimeout(() => {
          const h = $('[data-themebody]');
          if (h && $('.mapwrap', h)) renderThemeMap(h, state.themeMarket === 'us' ? 'us' : 'tw');
        }, 150);
      });
    }
  }
  if (sel && !desk && state.mapScrolledFor !== sel) {
    state.mapScrolledFor = sel;
    const n = $$('.mnode', host).find(x => x.dataset.node === sel);
    if (n) {
      requestAnimationFrame(() => {
        const pop = $('.mpop.sheet');
        const top = $('.topbar')?.getBoundingClientRect().bottom || 0;
        const bottom = pop ? pop.getBoundingClientRect().top : innerHeight;
        const r = n.getBoundingClientRect();
        const want = (top + bottom) / 2;
        const dy = r.top + r.height / 2 - want;
        if (Math.abs(dy) > 4) scrollBy({
          top: dy,
          behavior: 'smooth'
        });
      });
    }
  }
}
