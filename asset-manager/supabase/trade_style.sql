alter table public.trades add column if not exists style text;

comment on column public.trades.style is
  '交易風格標籤：overnight=隔日衝，day=當沖，null/swing=波段。'
  '**只用於分類統計**，稅率與損益計算仍看 is_day_trade。';
