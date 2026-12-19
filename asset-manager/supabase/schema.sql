
create extension if not exists pgcrypto;

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create table if not exists public.settings (
  user_id       uuid primary key references auth.users(id) on delete cascade,
  target_amount numeric not null default 0,
  usd_twd       numeric not null default 32,
  updated_at    timestamptz not null default now()
);

alter table public.settings add column if not exists fee_stock_rate    numeric default 0.001425;
alter table public.settings add column if not exists fee_stock_disc    numeric default 1.0;
alter table public.settings add column if not exists fee_day_disc      numeric default 0.3;
alter table public.settings add column if not exists fee_min           numeric default 20;
alter table public.settings add column if not exists fee_warrant_disc  numeric default 1.0;
alter table public.settings add column if not exists fee_fut_per_lot   numeric default 30;
alter table public.settings add column if not exists fee_opt_per_lot   numeric default 25;
alter table public.settings add column if not exists fee_fut_day_round numeric;
alter table public.settings add column if not exists fee_opt_day_round numeric;
alter table public.settings add column if not exists fee_us_rate       numeric default 0;
alter table public.settings add column if not exists fee_us_min        numeric default 0;

create table if not exists public.stocks (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol     text not null,
  name       text,
  shares     numeric not null default 0,
  price      numeric not null default 0,
  cost       numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.futures (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  contract   text not null,
  side       text not null default 'long' check (side in ('long','short')),
  lots       numeric not null default 1,
  price      numeric not null default 0,
  cost       numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.futures add column if not exists kind   text;
alter table public.futures add column if not exists symbol text;
alter table public.futures add column if not exists size   numeric;
alter table public.futures add column if not exists cost   numeric;

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='futures' and column_name='multiplier') then
    update public.futures set size = coalesce(size, multiplier);
    alter table public.futures drop column multiplier;
  end if;

  update public.futures set kind = coalesce(kind, 'index');
  update public.futures set size = coalesce(size, 200);
  update public.futures set symbol = coalesce(symbol, 'TX') where symbol is null or btrim(symbol) = '';

  alter table public.futures alter column kind set default 'index';
  alter table public.futures alter column kind set not null;
  alter table public.futures alter column size set default 200;
  alter table public.futures alter column size set not null;
  alter table public.futures alter column symbol set not null;

  if not exists (select 1 from pg_constraint where conname = 'futures_kind_check') then
    alter table public.futures add constraint futures_kind_check check (kind in ('index','stock'));
  end if;
end $$;

create table if not exists public.us_stocks (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol     text not null,
  name       text,
  shares     numeric not null default 0,
  price_usd  numeric not null default 0,
  cost_usd   numeric,
  leverage   numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.us_stocks add column if not exists leverage numeric;

create table if not exists public.balances (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind       text not null,
  name       text not null,
  currency   text not null default 'TWD' check (currency in ('TWD','USD')),
  amount     numeric not null default 0,
  note       text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$
begin
  if exists (select 1 from pg_constraint where conname = 'balances_kind_check') then
    alter table public.balances drop constraint balances_kind_check;
  end if;
  alter table public.balances add constraint balances_kind_check
    check (kind in ('cash','liability','futures_equity'));
end $$;

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='futures' and column_name='margin') then
    insert into public.balances (user_id, kind, name, currency, amount, note)
    select user_id, 'futures_equity', '期貨帳戶權益數', 'TWD', sum(margin), '由舊版部位保證金自動轉入'
    from public.futures where coalesce(margin,0) <> 0 group by user_id;
    alter table public.futures drop column margin;
  end if;
end $$;

create table if not exists public.options (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  contract   text not null default 'TXO',
  expiry     text not null,
  strike     numeric not null,
  cp         text not null check (cp in ('call','put')),
  side       text not null default 'long' check (side in ('long','short')),
  lots       numeric not null default 1,
  price      numeric not null default 0,
  cost       numeric,
  size       numeric not null default 50,
  delta      numeric,
  forward    numeric,
  iv_sqrt_t  numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $tm$ begin
  alter table public.trades drop constraint if exists trades_market_check;
  alter table public.trades add constraint trades_market_check
    check (market in ('tw','futures','us','option','warrant'));
end $tm$;
alter table public.trades add column if not exists opt_expiry text;
alter table public.trades add column if not exists opt_strike numeric;
alter table public.trades add column if not exists opt_cp     text;

create table if not exists public.warrants (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  code             text not null,
  name             text,
  cp               text check (cp in ('call','put')),
  underlying       text,
  underlying_name  text,
  strike           numeric,
  ratio            numeric,
  last_trade_date  date,
  category         text,
  lots             numeric not null default 1,
  price            numeric not null default 0,
  cost             numeric,
  underlying_price numeric,
  iv               numeric,
  delta            numeric,
  theta_day        numeric,
  gearing          numeric,
  delta_override   numeric,
  iv_override      numeric,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists public.warrant_info (
  code            text primary key,
  name            text,
  cp              text,
  underlying      text,
  underlying_name text,
  strike          numeric,
  ratio           numeric,
  last_trade_date date,
  category        text,
  updated_at      timestamptz not null default now()
);
alter table public.warrant_info enable row level security;
drop policy if exists "read warrant info" on public.warrant_info;
create policy "read warrant info" on public.warrant_info for select to authenticated using (true);

create table if not exists public.warrant_iv_history (
  code             text not null,
  as_of            date not null,
  iv               numeric,
  price            numeric,
  underlying_price numeric,
  primary key (code, as_of)
);
alter table public.warrant_iv_history enable row level security;
drop policy if exists "read iv history" on public.warrant_iv_history;
create policy "read iv history" on public.warrant_iv_history for select to authenticated using (true);

alter table public.trades add column if not exists war_code text;
alter table public.trades add column if not exists is_day_trade boolean default false;

create table if not exists public.trades (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  trade_date  date not null default current_date,
  market      text not null check (market in ('tw','futures','us')),
  symbol      text not null,
  name        text,
  side        text not null check (side in ('buy','sell')),
  quantity    numeric not null,
  price       numeric not null,
  prev_shares numeric,
  prev_cost   numeric,
  note        text,
  created_at  timestamptz not null default now()
);
alter table public.trades add column if not exists fut_kind text;
alter table public.trades add column if not exists fut_size numeric;
alter table public.trades add column if not exists realized_pl  numeric;
alter table public.trades add column if not exists realized_ccy text;

create table if not exists public.snapshots (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users(id) on delete cascade,
  snap_date         date not null default current_date,
  price_as_of       date,
  option_value      numeric,
  option_exposure   numeric,
  warrant_value     numeric,
  warrant_exposure  numeric,
  total_assets      numeric,
  liabilities       numeric,
  net_assets        numeric,
  stock_value       numeric,
  us_value          numeric,
  futures_margin    numeric,
  futures_notional  numeric,
  cash              numeric,
  leverage_asset    numeric,
  leverage_exposure numeric,
  target_amount     numeric,
  note              text,
  created_at        timestamptz not null default now(),
  unique (user_id, snap_date)
);

do $$
declare t text;
begin
  foreach t in array array['settings','stocks','futures','us_stocks','balances','options','warrants'] loop
    execute format('drop trigger if exists set_updated_at on public.%I', t);
    execute format('create trigger set_updated_at before update on public.%I for each row execute function public.set_updated_at()', t);
  end loop;
end $$;

do $$
declare t text;
begin
  foreach t in array array['settings','stocks','futures','us_stocks','balances','snapshots','trades','options','warrants'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format(
      'create policy "own rows" on public.%I for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)', t);
  end loop;
end $$;

create index if not exists stocks_user_idx    on public.stocks(user_id);
create index if not exists futures_user_idx   on public.futures(user_id);
create index if not exists us_stocks_user_idx on public.us_stocks(user_id);
create index if not exists balances_user_idx  on public.balances(user_id);
alter table public.snapshots add column if not exists price_as_of date;
alter table public.snapshots add column if not exists option_value numeric;
alter table public.snapshots add column if not exists option_exposure numeric;
alter table public.snapshots add column if not exists warrant_value numeric;
alter table public.snapshots add column if not exists warrant_exposure numeric;
create index if not exists snapshots_user_idx on public.snapshots(user_id, snap_date desc);
create index if not exists trades_user_idx    on public.trades(user_id, trade_date desc, created_at desc);
create index if not exists options_user_idx   on public.options(user_id);
create index if not exists warrants_user_idx  on public.warrants(user_id);
create index if not exists warrant_info_ul_idx on public.warrant_info(underlying);
