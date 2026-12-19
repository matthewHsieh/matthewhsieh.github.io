import { esc, isNum, norm, num, state } from './core.js';

const LIVE_FRESH_MS = 15 * 60 * 1e3;

export function liveMap() {
  const m = new Map;
  const now = Date.now();
  for (const r of state.marketLive || []) {
    const t = Date.parse(r.at);
    if (!Number.isFinite(t) || now - t > LIVE_FRESH_MS) continue;
    if (!(num(r.price) > 0)) continue;
    m.set(norm(r.symbol), {
      price: num(r.price),
      chg: num(r.chg),
      at: t
    });
  }
  return m;
}

export const livePx = sym => (state._live || new Map).get(norm(sym)) || null;

export const liveTag = sym => {
  const l = livePx(sym);
  if (!l) return '';
  const hm = new Date(l.at).toLocaleTimeString('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  return `<span class="badge live-badge">盤中 ${esc(hm)}</span>`;
};

export const pxOf = (row, sym) => {
  const l = livePx(sym === undefined ? row.symbol : sym);
  return l ? l.price : num(row.price);
};

export function futNotional(f) {
  return num(f.lots) * futPx(f) * num(f.size);
}

export const futPx = f => f.kind === 'stock' && f.symbol ? pxOf(f, f.symbol) : num(f.price);

export function futPl(f) {
  if (!isNum(f.cost)) return null;
  const px = futPx(f);
  const diff = f.side === 'short' ? num(f.cost) - px : px - num(f.cost);
  return diff * num(f.lots) * num(f.size);
}
