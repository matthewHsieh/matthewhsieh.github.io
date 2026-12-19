import { $, $$, state } from './core.js';

import { liveMap } from './live.js';

import { renderFunds } from './views/funds.js';

import { renderHistory } from './views/history.js';

import { renderHoldings } from './views/holdings.js';

import { renderAlloc } from './views/riskcard.js';

import { renderJournal } from './views/journal.js';

import { renderOverview } from './views/overview.js';

import { renderSettings } from './views/settings.js';

import { renderThemes } from './views/themes.js';

export const TITLES = {
  overview: '總覽',
  holdings: '持倉',
  alloc: '推薦配置',
  funds: '資金',
  themes: '族群',
  journal: '心得',
  history: '紀錄',
  settings: '設定'
};

export const RENDERERS = {
  overview: renderOverview,
  holdings: renderHoldings,
  alloc: renderAlloc,
  funds: renderFunds,
  themes: renderThemes,
  journal: renderJournal,
  history: renderHistory,
  settings: renderSettings
};

export const GUEST_TABS = [ 'themes', 'alloc' ];

function renderChrome() {
  const allowed = t => !state.guest || GUEST_TABS.includes(t);
  if (!allowed(state.tab)) state.tab = GUEST_TABS[0];
  $$('.bottom-nav button').forEach(b => {
    b.hidden = !allowed(b.dataset.tab);
    b.classList.toggle('active', b.dataset.tab === state.tab);
  });
  $$('.tab-panel').forEach(p => p.hidden = p.dataset.tab !== state.tab);
  $('#topbar-title').textContent = TITLES[state.tab];
  $('#refresh-btn').hidden = !!state.guest;
  $('#login-btn').hidden = !state.guest;
  return $(`.tab-panel[data-tab="${state.tab}"]`);
}

export function render() {
  state._live = liveMap();
  if (!state.user && !state.guest) return;
  RENDERERS[state.tab](renderChrome());
}

const SKELETON = `\n  <div class="card"><div class="skel skel-line w60"></div><div class="skel skel-big"></div></div>\n  <div class="card"><div class="skel skel-line w40"></div><div class="skel skel-row"></div><div class="skel skel-row"></div><div class="skel skel-row w80"></div></div>\n  <div class="card"><div class="skel skel-line w40"></div><div class="skel skel-row"></div><div class="skel skel-row w80"></div></div>`;

export function switchTab(tab) {
  if (!state.user && !state.guest) return;
  state.tab = tab;
  state._live = liveMap();
  const el = renderChrome();
  const wasEmpty = !el.innerHTML.trim();
  if (wasEmpty) el.innerHTML = SKELETON;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (state.tab !== tab) return;
    RENDERERS[state.tab](el);
  }));
}
