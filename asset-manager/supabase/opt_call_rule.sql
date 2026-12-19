alter table public.trades add column if not exists opt_fwd numeric;

comment on column public.trades.opt_fwd is
  '記這筆選擇權交易時的指數（遠期或現貨皆可），用來判斷價內程度。'
  'null 代表沒填，改用 market_prices 裡最新的 FWD| 報價。';
