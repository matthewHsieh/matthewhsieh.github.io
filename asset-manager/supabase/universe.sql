create table if not exists public.stock_universe (
  market     text not null,
  symbol     text not null,
  name       text,
  sector     text,
  industry   text,
  dollar_vol numeric,
  market_cap numeric,
  as_of      date,
  updated_at timestamptz not null default now(),
  primary key (market, symbol)
);
create index if not exists stock_universe_market_idx on public.stock_universe (market);
alter table public.stock_universe enable row level security;
drop policy if exists "read universe" on public.stock_universe;
create policy "read universe" on public.stock_universe for select to authenticated using (true);

create or replace function public.refresh_universe_tw()
returns integer language plpgsql security definer set search_path = public as $fn$
declare n integer;
begin
  insert into public.stock_universe (market, symbol, name, industry, as_of, updated_at)
  select 'tw', r.symbol,
         coalesce(mp.name, r.name),
         r.industry,
         current_date, now()
  from (
    select distinct on (symbol) symbol, name, industry
    from public.revenue
    where symbol ~ '^[1-9][0-9]{3}$'
    order by symbol, ym desc
  ) r
  left join public.market_prices mp on mp.market = 'tw' and mp.symbol = r.symbol
  on conflict (market, symbol) do update
    set name = coalesce(excluded.name, stock_universe.name),
        industry = coalesce(excluded.industry, stock_universe.industry),
        as_of = excluded.as_of, updated_at = now();
  get diagnostics n = row_count;
  perform public.pm_log('universe tw', n, true, null);
  return n;
end $fn$;

create or replace function public.refresh_universe_us(p_min_dollar_vol numeric default 20000000)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare payload jsonb; n integer := 0;
begin
  perform set_config('statement_timeout', '180s', true);
  payload := public.pm_fetch(
    'https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&offset=0&download=true')::jsonb;

  insert into public.stock_universe (market, symbol, name, sector, industry,
                                     dollar_vol, market_cap, as_of, updated_at)
  select 'us', upper(btrim(e ->> 'symbol')), btrim(e ->> 'name'),
         nullif(btrim(e ->> 'sector'), ''), nullif(btrim(e ->> 'industry'), ''),
         public.pm_num(e ->> 'lastsale') * public.pm_num(e ->> 'volume'),
         public.pm_num(e ->> 'marketCap'),
         current_date, now()
  from jsonb_array_elements(payload -> 'data' -> 'rows') e
  where btrim(e ->> 'symbol') ~ '^[A-Z]{1,5}$'
    and public.pm_num(e ->> 'lastsale') * public.pm_num(e ->> 'volume') >= p_min_dollar_vol
  on conflict (market, symbol) do update
    set name = coalesce(excluded.name, stock_universe.name),
        sector = coalesce(excluded.sector, stock_universe.sector),
        industry = coalesce(excluded.industry, stock_universe.industry),
        dollar_vol = greatest(coalesce(excluded.dollar_vol, 0),
                              coalesce(stock_universe.dollar_vol, 0)),
        market_cap = coalesce(excluded.market_cap, stock_universe.market_cap),
        as_of = excluded.as_of, updated_at = now();
  get diagnostics n = row_count;
  perform public.pm_log('universe us', n, true, null);
  return n;
exception when others then
  perform public.pm_log('universe us', 0, false, sqlerrm);
  return 0;
end $fn$;

revoke all on function public.refresh_universe_tw() from public, anon;
revoke all on function public.refresh_universe_us(numeric) from public, anon;

create or replace function public.refresh_us_risk(p_limit integer default 200)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; total integer := 0; got integer;
begin
  perform set_config('statement_timeout', '900s', true);

  for r in
    select u.symbol
    from (
      select symbol from public.stock_universe where market = 'us'
      union select symbol from public.us_themes
      union select upper(btrim(symbol)) from public.us_stocks
    ) u
    left join public.us_stats k on k.symbol = u.symbol
    order by k.updated_at nulls first
    limit p_limit
  loop
    begin
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || r.symbol || '?interval=1d&range=3y');
      insert into public.us_stats (symbol, price, vol, cagr, ratio, mdd, days,
                                   hi52, lo52, hi3y, lo3y, as_of, updated_at)
      select r.symbol, public.pm_yahoo_last(body),
             c.vol, c.cagr, c.ratio, c.mdd, c.days,
             c.hi52, c.lo52, c.hi3y, c.lo3y, current_date, now()
      from public.pm_risk_calc(body) c
      on conflict (symbol) do update
        set price = excluded.price, vol = excluded.vol, cagr = excluded.cagr,
            ratio = excluded.ratio, mdd = excluded.mdd, days = excluded.days,
            hi52 = excluded.hi52, lo52 = excluded.lo52,
            hi3y = excluded.hi3y, lo3y = excluded.lo3y,
            as_of = excluded.as_of, updated_at = now();
      get diagnostics got = row_count;
      total := total + got;
      if got = 0 then
        insert into public.us_stats (symbol, days, as_of, updated_at)
        values (r.symbol, 0, current_date, now())
        on conflict (symbol) do update set updated_at = now();
      end if;
    exception when others then
      perform public.pm_log('us_risk ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('us_risk', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_us_risk(integer) from public, anon;
