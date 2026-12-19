#!/usr/bin/env node
import fs from 'node:fs';

import os from 'node:os';

import path from 'node:path';

const PROJECT_REF = 'ovyftgvprwzhlgnqkfvh';

const TOKEN_FILE = path.join(os.homedir(), '.claude', 'secrets', 'supabase-token');

const arg = process.argv[2];

if (!arg) {
  console.error('用法：node scripts/supabase-sql.mjs <檔案.sql>');
  console.error('　　　node scripts/supabase-sql.mjs --query "select 1"');
  process.exit(2);
}

let sql;

try {
  sql = arg === '--query' ? String(process.argv[3] ?? '') : fs.readFileSync(arg, 'utf8');
} catch (e) {
  console.error('讀不到 SQL：' + e.message);
  process.exit(2);
}

if (!sql.trim()) {
  console.error('SQL 是空的');
  process.exit(2);
}

let token;

try {
  token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
} catch {
  console.error('找不到權杖檔：' + TOKEN_FILE);
  process.exit(2);
}

const res = await fetch(`https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    query: sql
  })
});

const body = await res.text();

console.log('HTTP ' + res.status);

console.log(body.split(token).join('[REDACTED]').slice(0, process.argv.includes('--full') ? undefined : 4e3));

process.exit(res.ok ? 0 : 1);
