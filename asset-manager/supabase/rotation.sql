create table if not exists public.rotation_list (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  period     date not null,
  symbol     text not null,
  name       text,
  note       text,
  created_at timestamptz not null default now(),
  unique (user_id, period, symbol)
);

alter table public.rotation_list enable row level security;
drop policy if exists "own rows" on public.rotation_list;
create policy "own rows" on public.rotation_list for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
revoke all on public.rotation_list from anon;
create index if not exists rotation_list_user_idx on public.rotation_list(user_id, period desc);

alter table public.stocks add column if not exists sleeve boolean not null default false;
comment on column public.stocks.sleeve is
  '家人委託的獨立 1 倍部位：算進總資產，不算進槓桿與名單外上限';
