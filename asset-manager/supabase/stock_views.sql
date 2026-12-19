create table if not exists public.stock_views (
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol     text not null,
  score      smallint not null default 0,
  note       text,
  updated_at timestamptz not null default now(),
  primary key (user_id, symbol),
  constraint stock_views_score_range check (score between -2 and 2)
);

alter table public.stock_views enable row level security;
drop policy if exists "own stock views" on public.stock_views;
create policy "own stock views" on public.stock_views for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

comment on table public.stock_views is
  '對個股的主觀看法，−2~+2。配置計算時換算成比值的 ±0.5/格。';
