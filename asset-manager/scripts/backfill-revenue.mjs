import fs from 'fs';

import path from 'path';

import os from 'os';

const UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0'
};

const THROTTLE_MS = 1200;

const CHUNK_ROWS = 4e3;

const argFrom = process.argv[2] || '11209';

const argTo = process.argv[3] || '11508';

const toIdx = ym => {
  const y = Number(String(ym).slice(0, -2));
  const m = Number(String(ym).slice(-2));
  return y * 12 + (m - 1);
};

const toYm = idx => {
  const y = Math.floor(idx / 12);
  const m = idx % 12 + 1;
  return `${y}${String(m).padStart(2, '0')}`;
};

const months = [];

for (let i = toIdx(argFrom); i <= toIdx(argTo); i++) months.push(toYm(i));

const sleep = ms => new Promise(r => setTimeout(r, ms));

const cell = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

const sq = s => String(s).replace(/'/g, "''");

async function fetchMonth(market, ym) {
  const y = String(ym).slice(0, -2);
  const m = Number(String(ym).slice(-2));
  const url = `https://mopsov.twse.com.tw/nas/t21/${market}/t21sc03_${y}_${m}_0.html`;
  const r = await fetch(url, {
    headers: UA
  });
  if (!r.ok) return {
    url: url,
    status: r.status,
    rows: []
  };
  const buf = Buffer.from(await r.arrayBuffer());
  let html = buf.toString('utf8');
  if (!/公司代號/.test(html)) html = new TextDecoder('big5').decode(buf);
  const rows = [];
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const c = [ ...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g) ].map(x => cell(x[1]));
    if (c.length < 3) continue;
    if (!/^[0-9]{4,6}[A-Z]?$/.test(c[0])) continue;
    const amt = c[2].replace(/,/g, '');
    if (!/^-?\d+(\.\d+)?$/.test(amt)) continue;
    if (!c[1]) continue;
    rows.push({
      symbol: c[0].toUpperCase(),
      name: c[1],
      amount: Number(amt)
    });
  }
  return {
    url: url,
    status: r.status,
    rows: rows
  };
}

const all = [];

let fail = 0;

for (const ym of months) {
  for (const market of [ 'sii', 'otc' ]) {
    await sleep(THROTTLE_MS);
    try {
      const {status: status, rows: rows} = await fetchMonth(market, ym);
      if (!rows.length) {
        fail++;
        console.log(`  ${ym} ${market}  HTTP ${status}  0 列 ← 失敗或無資料`);
        continue;
      }
      for (const r of rows) all.push({
        ...r,
        ym: ym
      });
      console.log(`  ${ym} ${market}  ${rows.length} 列`);
    } catch (e) {
      fail++;
      console.log(`  ${ym} ${market}  例外 ${e.message}`);
    }
  }
}

console.log(`\n共 ${all.length} 列、${months.length} 個月份、失敗 ${fail} 次`);

if (!all.length) process.exit(1);

const seen = new Set;

const uniq = all.filter(r => {
  const k = `${r.symbol}|${r.ym}`;
  if (seen.has(k)) return false;
  seen.add(k);
  return true;
});

console.log(`去重後 ${uniq.length} 列`);

const outDir = os.tmpdir();

const files = [];

for (let i = 0, n = 0; i < uniq.length; i += CHUNK_ROWS, n++) {
  const chunk = uniq.slice(i, i + CHUNK_ROWS);
  const values = chunk.map(r => `('${sq(r.symbol)}','${r.ym}','${sq(r.name)}',${r.amount})`).join(',\n');
  const sql = `insert into public.revenue (symbol, ym, name, amount, updated_at)\nselect v.symbol, v.ym, v.name, v.amount, now()\nfrom (values\n${values}\n) as v(symbol, ym, name, amount)\non conflict (symbol, ym) do nothing;\n`;
  const f = path.join(outDir, `revenue-backfill-${String(n).padStart(2, '0')}.sql`);
  fs.writeFileSync(f, sql, 'utf8');
  files.push(f);
}

console.log(`\n寫出 ${files.length} 個檔案：`);

for (const f of files) console.log('  ' + f);

console.log('\n套用方式（supabase-sql.mjs 自己讀權杖，憑證不會出現在命令列）：');

console.log(`  for f in ${path.join(outDir, 'revenue-backfill-*.sql').replace(/\\/g, '/')}; do node scripts/supabase-sql.mjs "$f"; done`);
