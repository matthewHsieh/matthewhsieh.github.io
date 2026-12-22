import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const configured = /^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL) && !SUPABASE_ANON_KEY.startsWith('YOUR-');

export const sb = configured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

export const $ = (sel, root = document) => root.querySelector(sel);

export const $$ = (sel, root = document) => [ ...root.querySelectorAll(sel) ];

export const DEFAULT_SETTINGS = {
  target_amount: 0,
  usd_twd: 32
};

export const BUILD = '2026-12-22.1';

export const state = {
  user: null,
  tab: 'overview',
  authMode: 'login',
  settings: {
    ...DEFAULT_SETTINGS
  },
  stocks: [],
  futures: [],
  us: [],
  balances: [],
  options: [],
  usOpts: [],
  optExpiries: [],
  warrants: [],
  ivHistory: [],
  themeTrend: [],
  themeMembers: [],
  themeInfo: [],
  valuation: [],
  themeVal: [],
  riskStats: [],
  stockViews: [],
  retSeries: null,
  allocTarget: undefined,
  usStats: [],
  usThemeTrend: [],
  usThemeMembers: [],
  themeMeta: [],
  themeLinks: [],
  themeDay: [],
  alerts: [],
  screen: null,
  screenRows: [],
  screenBusy: false,
  etfBoard: null,
  etfBusy: false,
  etfScope: 'tw',
  etfOpen: '',
  marketLive: [],
  idxDaily: [],
  _live: null,
  screenOpen: false,
  mapPick: null,
  mapGroup: '',
  mapBound: false,
  mapResizeT: null,
  mapW: 0,
  mapScrolledFor: null,
  mapLit: null,
  mapOutside: null,
  mapEsc: null,
  guest: false,
  themeMarket: 'tw',
  themeView: 'list',
  histFilter: 'all',
  histGroup: 'all',
  histRange: 'all',
  histFrom: null,
  histTo: null,
  rules: [],
  cashItems: [],
  cashMonths: [],
  rotationList: [],
  journalDays: [],
  openTheme: null,
  snapshots: [],
  ddPeak: [],
  trades: [],
  priceInfo: null,
  priceStatus: [],
  donutMode: (() => {
    try {
      return localStorage.getItem('donutMode') || 'assets';
    } catch {
      return 'assets';
    }
  })()
};

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

export const num = v => v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? 0 : Number(v);

export const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

const z = v => Object.is(Number(v), -0) ? 0 : Number(v);

export const fmt = (v, d = 0) => isNum(v) ? z(v).toLocaleString('zh-TW', {
  minimumFractionDigits: d,
  maximumFractionDigits: d
}) : '–';

export const fmtMax = (v, d = 2) => isNum(v) ? z(v).toLocaleString('zh-TW', {
  maximumFractionDigits: d
}) : '–';

export const fmtX = v => isNum(v) ? Number(v).toFixed(2) + 'x' : '–';

export const pct = v => isNum(v) ? (Number(v) * 100).toFixed(1) + '%' : '–';

export const signed = (v, d = 0) => isNum(v) ? (v > 0 ? '+' : '') + fmt(v, d) : '–';

export const plClass = v => v > 0 ? 'gain' : v < 0 ? 'loss' : '';

export const sum = (arr, f) => arr.reduce((acc, x) => acc + num(f(x)), 0);

export const round2 = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : null;

export const norm = s => String(s ?? '').trim().toUpperCase();

export const sameSymbol = (a, b) => norm(a) === norm(b);

export const btrimEq = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

export const todayISO = () => {
  const d = new Date;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const fmtCompact = v => {
  if (!isNum(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e8) return (v / 1e8).toFixed(1) + '億';
  if (a >= 1e4) return (v / 1e4).toFixed(a >= 1e6 ? 0 : 1) + '萬';
  return fmt(v);
};

let toastTimer;

export function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidden = true, ms);
}

export function fail(err) {
  console.error(err);
  toast('錯誤：' + (err?.message || err), 4e3);
}

export const shortName = v => {
  const t = String(v || '').replace(/（.*$/, '').replace(/\(.*$/, '').trim();
  return t.length > 6 ? t.slice(0, 6) : t;
};

export const rocYm = ym => {
  const y = Number(String(ym).slice(0, 3)) + 1911;
  return `${y}/${String(ym).slice(3)}`;
};

export const rocPrevYm = ym => {
  const y = Number(String(ym).slice(0, 3)), m = Number(String(ym).slice(3));
  return m > 1 ? `${y}${String(m - 1).padStart(2, '0')}` : `${y - 1}12`;
};

export const stripTags = v => String(v || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
