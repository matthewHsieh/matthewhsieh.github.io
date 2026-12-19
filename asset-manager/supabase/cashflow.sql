create table if not exists public.cash_items (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind       text not null check (kind in ('income','expense','debt','invest','bonus','goal')),
  name       text not null,
  amount     numeric not null default 0,
  currency   text not null default 'TWD',
  per        text not null default 'month' check (per in ('month','year')),
  month      smallint check (month between 1 and 12),
  due_date   date,
  saved      numeric,
  rate       numeric,
  note       text,
  sort       smallint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.cash_months (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  month      date not null,
  overspend  numeric,
  net_assets numeric,
  note       text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, month)
);

do $$
declare t text;
begin
  foreach t in array array['cash_items','cash_months'] loop
    execute format('drop trigger if exists set_updated_at on public.%I', t);
    execute format('create trigger set_updated_at before update on public.%I for each row execute function public.set_updated_at()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format(
      'create policy "own rows" on public.%I for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

create index if not exists cash_items_user_idx  on public.cash_items(user_id);
create index if not exists cash_months_user_idx on public.cash_months(user_id);
