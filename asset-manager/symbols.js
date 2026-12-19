import { esc, norm, num } from './core.js';

const INDEX_FUTURES = [ {
  symbol: 'TX',
  name: '臺股期貨（大台）',
  size: 200
}, {
  symbol: 'MTX',
  name: '小型臺指期貨（小台）',
  size: 50
}, {
  symbol: 'TMF',
  name: '微型臺指期貨（微台）',
  size: 10
}, {
  symbol: 'TE',
  name: '電子期貨',
  size: 4e3
}, {
  symbol: 'ZEF',
  name: '小型電子期貨',
  size: 500
}, {
  symbol: 'TF',
  name: '金融期貨',
  size: 1e3
}, {
  symbol: 'ZFF',
  name: '小型金融期貨',
  size: 250
} ];

export const indexProduct = sym => INDEX_FUTURES.find(p => p.symbol === norm(sym));

export let TW_STOCKS = {};

export let TW_ENTRIES = [];

export async function loadTwStocks() {
  try {
    const r = await fetch('./tw-stocks.json');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    TW_STOCKS = await r.json();
    TW_ENTRIES = Object.entries(TW_STOCKS);
  } catch (e) {
    console.warn('tw-stocks.json 載入失敗，代號將不會自動帶名稱', e);
  }
}

export function resolveTwSymbol(input) {
  const q = norm(input);
  if (!q) return q;
  if (TW_STOCKS[q]) return q;
  const exact = TW_ENTRIES.filter(([, n]) => n === String(input).trim());
  if (exact.length === 1) return exact[0][0];
  const partial = TW_ENTRIES.filter(([, n]) => n.includes(String(input).trim()));
  if (partial.length === 1) return partial[0][0];
  return q;
}

export const LOOKUPS = {
  tw: {
    exact: q => TW_STOCKS[q] ? {
      code: q,
      name: TW_STOCKS[q]
    } : null,
    search: q => TW_ENTRIES.filter(([c, n]) => c.startsWith(q) || n.includes(q)).slice(0, 8).map(([c, n]) => ({
      code: c,
      name: n
    }))
  },
  index: {
    exact: q => {
      const p = INDEX_FUTURES.find(x => x.symbol === q || x.name === q);
      return p ? {
        code: p.symbol,
        name: p.name,
        size: p.size
      } : null;
    },
    search: q => INDEX_FUTURES.filter(p => p.symbol.includes(q) || p.name.includes(q)).map(p => ({
      code: p.symbol,
      name: `${p.name}・每點 ${p.size}`,
      size: p.size
    }))
  }
};

LOOKUPS.stockfut = LOOKUPS.tw;

export function attachLookup(input, kind, onPick) {
  const kindOf = typeof kind === 'function' ? kind : () => kind;
  const box = document.createElement('div');
  box.className = 'suggest';
  box.hidden = true;
  (input.closest('label') || input).insertAdjacentElement('afterend', box);
  const run = () => {
    const lk = LOOKUPS[kindOf()];
    const q = norm(input.value);
    if (!lk || !q) {
      box.hidden = true;
      return;
    }
    const exact = lk.exact(q);
    if (exact) onPick(exact, false);
    const list = lk.search(q).filter(m => !exact || m.code !== exact.code);
    box.innerHTML = list.map(m => `<button type="button" data-code="${esc(m.code)}"><b>${esc(m.code)}</b>${esc(m.name)}</button>`).join('');
    box.hidden = list.length === 0;
  };
  input.addEventListener('input', run);
  input.addEventListener('focus', run);
  input.addEventListener('blur', () => setTimeout(() => box.hidden = true, 200));
  box.addEventListener('mousedown', e => e.preventDefault());
  box.addEventListener('click', e => {
    const b = e.target.closest('[data-code]');
    if (!b) return;
    const lk = LOOKUPS[kindOf()];
    input.value = b.dataset.code;
    onPick(lk?.exact(norm(b.dataset.code)) || {
      code: b.dataset.code,
      name: ''
    }, true);
    box.hidden = true;
  });
  return {
    refresh: run
  };
}

export const twKnown = sym => !!TW_STOCKS[norm(sym)];

export const autoPriceOk = f => f.kind === 'stock' ? twKnown(f.symbol) : !!indexProduct(f.symbol);

export const tradeKey = t => t.market === 'option' ? `${t.trade_date}|option|${String(t.opt_expiry ?? '').trim()}|${num(t.opt_strike)}|${t.opt_cp ?? ''}` : t.market === 'usopt' ? `${t.trade_date}|usopt|${norm(t.symbol)}|${String(t.opt_expiry ?? '').trim()}|${num(t.opt_strike)}|${t.opt_cp ?? ''}` : `${t.trade_date}|${t.market}|${t.market === 'tw' || t.fut_kind === 'stock' ? resolveTwSymbol(t.symbol) : norm(t.symbol)}|${t.fut_kind ?? ''}|${num(t.fut_size)}`;
