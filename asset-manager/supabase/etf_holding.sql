
create table if not exists public.stock_shares (
  market     text not null,
  symbol     text not null,
  shares     numeric,
  as_of      date,
  updated_at timestamptz not null default now(),
  primary key (market, symbol)
);
alter table public.stock_shares enable row level security;
drop policy if exists "read stock shares" on public.stock_shares;
create policy "read stock shares" on public.stock_shares for select to authenticated using (true);
drop policy if exists "public read stock shares" on public.stock_shares;
create policy "public read stock shares" on public.stock_shares for select to anon using (true);
grant select on public.stock_shares to anon, authenticated;

create or replace function public.refresh_stock_shares()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare payload jsonb; n integer := 0; m integer := 0;
begin

  begin
    payload := public.pm_fetch('https://openapi.twse.com.tw/v1/opendata/t187ap03_L')::jsonb;
    insert into public.stock_shares (market, symbol, shares, as_of, updated_at)
    select 'tw', btrim(r ->> '公司代號'),
           nullif(btrim(r ->> '已發行普通股數或TDR原股發行股數'), '')::numeric,
           current_date, now()
    from jsonb_array_elements(payload) r
    where btrim(r ->> '公司代號') ~ '^[0-9]{4}$'
      and nullif(btrim(r ->> '已發行普通股數或TDR原股發行股數'), '') is not null
    on conflict (market, symbol) do update
      set shares = excluded.shares, as_of = excluded.as_of, updated_at = now();
    get diagnostics n = row_count;
  exception when others then
    perform public.pm_log('stock_shares 上市', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O')::jsonb;
    insert into public.stock_shares (market, symbol, shares, as_of, updated_at)
    select 'tw', btrim(r ->> 'SecuritiesCompanyCode'),
           nullif(btrim(r ->> 'IssueShares'), '')::numeric,
           current_date, now()
    from jsonb_array_elements(payload) r
    where btrim(r ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4}$'
      and nullif(btrim(r ->> 'IssueShares'), '') ~ '^[0-9]+$'
    on conflict (market, symbol) do update
      set shares = excluded.shares, as_of = excluded.as_of, updated_at = now();
    get diagnostics m = row_count;
  exception when others then
    perform public.pm_log('stock_shares 上櫃', 0, false, sqlerrm);
  end;

  perform public.pm_log('stock_shares', n + m, true, null);
  return n + m;
end $fn$;

revoke all on function public.refresh_stock_shares() from public, anon;

create table if not exists public.etf_holding (
  etf         text not null,
  symbol      text not null,
  name        text,
  mkt         text,
  weight      numeric,
  shares_held numeric,
  as_of       date,
  updated_at  timestamptz not null default now(),
  primary key (etf, symbol)
);
create index if not exists etf_holding_symbol on public.etf_holding (symbol);
alter table public.etf_holding enable row level security;
drop policy if exists "read etf holding" on public.etf_holding;
create policy "read etf holding" on public.etf_holding for select to authenticated using (true);
drop policy if exists "public read etf holding" on public.etf_holding;
create policy "public read etf holding" on public.etf_holding for select to anon using (true);
grant select on public.etf_holding to anon, authenticated;

create or replace function public.pm_cm_holdings(p_body text)
returns table (symbol text, name text, mkt text, weight numeric,
               shares_held numeric, d date)
language sql immutable as $fn$
  select upper(split_part(btrim(e ->> 1), ' ', 1)),
         btrim(e ->> 2),
         case when btrim(e ->> 1) like '% %'
              then upper(split_part(btrim(e ->> 1), ' ', 2)) else 'TW' end,
         nullif(btrim(e ->> 3), '')::numeric,
         nullif(replace(btrim(e ->> 4), ',', ''), '')::numeric,
         to_date(btrim(e ->> 0), 'YYYYMMDD')
  from jsonb_array_elements((p_body::jsonb) -> 'Data') e
  where btrim(e ->> 5) = '股'
    and btrim(e ->> 0) ~ '^[0-9]{8}$'
    and nullif(replace(btrim(e ->> 4), ',', ''), '') ~ '^[0-9.]+$';
$fn$;

create or replace function public.refresh_etf_holdings()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; n integer := 0; got integer;
begin
  for r in select symbol from public.active_etf order by symbol loop
    begin
      body := public.pm_fetch(
        'https://www.cmoney.tw/MobileService/ashx/GetDtnoData.ashx'
        || '?action=getdtnodata&DtNo=59449513&ParamStr=AssignID%3D' || r.symbol
        || '%3BMTPeriod%3D0%3BDTMode%3D0%3BDTRange%3D1%3BDTOrder%3D1%3BMajorTable%3DM722%3B'
        || '&FilterNo=0');

      insert into public.etf_holding (etf, symbol, name, mkt, weight, shares_held, as_of, updated_at)
      select r.symbol, h.symbol, h.name, h.mkt, h.weight, h.shares_held, h.d, now()
      from public.pm_cm_holdings(body) h
      on conflict (etf, symbol) do update
        set name = excluded.name, mkt = excluded.mkt, weight = excluded.weight,
            shares_held = excluded.shares_held, as_of = excluded.as_of, updated_at = now();
      get diagnostics got = row_count;

      if got > 0 then
        delete from public.etf_holding h
        where h.etf = r.symbol
          and not exists (select 1 from public.pm_cm_holdings(body) x where x.symbol = h.symbol);
        n := n + 1;
      end if;
      perform pg_sleep(0.2);
    exception when others then
      perform public.pm_log('etf_holding ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('etf_holding', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_etf_holdings() from public, anon;

create or replace function public.theme_etf()
returns table (theme text, funds integer, names integer, val_yi numeric,
               top_symbol text, top_name text, top_own numeric, as_of date)
language sql stable security definer set search_path = public as $fn$
  with own as (
    select h.symbol, max(h.name) as name,
           sum(h.shares_held) / nullif(max(s.shares), 0) * 100 as own_pct,
           sum(h.shares_held) * max(m.price) as val
    from public.etf_holding h
    join public.stock_shares s on s.market = 'tw' and s.symbol = h.symbol
    left join public.market_prices m on m.market = 'tw' and m.symbol = h.symbol
    where h.mkt = 'TW'
    group by h.symbol
  ),
  per as (
    select t.theme, o.symbol, o.name, o.own_pct, o.val,
           row_number() over (partition by t.theme order by o.own_pct desc nulls last) as rk
    from public.themes t join own o on o.symbol = t.symbol
  )
  select p.theme,
         (select count(distinct h.etf)::int from public.etf_holding h
          join public.themes t2 on t2.symbol = h.symbol and t2.theme = p.theme),
         count(*)::int,
         round(sum(p.val) / 1e8, 1),
         max(p.symbol) filter (where p.rk = 1),
         max(p.name)   filter (where p.rk = 1),
         round(max(p.own_pct) filter (where p.rk = 1), 3),
         (select max(as_of) from public.etf_holding)
  from per p group by p.theme
  order by max(p.own_pct) desc nulls last;
$fn$;

grant execute on function public.theme_etf() to anon, authenticated;

create or replace function public.etf_board()
returns jsonb language sql stable security definer set search_path = public as $fn$
  select jsonb_build_object(
    'as_of', (select max(last_day) from public.etf_perf),
    'hold_as_of', (select max(as_of) from public.etf_holding),
    'funds', coalesce((
      select jsonb_agg(to_jsonb(f)
               || jsonb_build_object(
                    'holds_n', (select count(*) from public.etf_holding h where h.etf = f.symbol),
                    'holds', coalesce((
                      select jsonb_agg(jsonb_build_object('symbol', x.symbol, 'name', x.name,
                                                          'mkt', x.mkt, 'weight', x.weight)
                             order by x.weight desc)
                      from (select h.symbol, h.name, h.mkt, h.weight
                            from public.etf_holding h where h.etf = f.symbol
                            order by h.weight desc limit 12) x), '[]'::jsonb))
             order by f.excess desc nulls last)
      from public.active_etf_perf() f), '[]'::jsonb),
    'crowd', coalesce((
      select jsonb_agg(to_jsonb(c) order by c.top_own desc nulls last)
      from public.theme_etf() c), '[]'::jsonb)
  );
$fn$;

grant execute on function public.etf_board() to anon, authenticated;
