
create or replace function public.pm_mis_quotes(p_body text)
returns table (symbol text, price numeric, prev numeric,
               open numeric, high numeric, low numeric, d date)
language sql immutable set search_path = public as $fn$
  select upper(btrim(e ->> 'c')),
         public.pm_num(e ->> 'z'), public.pm_num(e ->> 'y'),
         public.pm_num(e ->> 'o'), public.pm_num(e ->> 'h'), public.pm_num(e ->> 'l'),
         to_date(nullif(btrim(e ->> 'd'), ''), 'YYYYMMDD')
  from jsonb_array_elements((p_body::jsonb) -> 'msgArray') e
  where public.pm_num(e ->> 'z') > 0
    and btrim(e ->> 'd') ~ '^[0-9]{8}$';
$fn$;

create or replace function public.update_quotes_live()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare ch text; body text; n integer := 0; got integer; today date; nowt time;
begin
  today := (now() at time zone 'Asia/Taipei')::date;
  nowt  := (now() at time zone 'Asia/Taipei')::time;
  if nowt < time '13:31' then return 0; end if;

  for ch in
    select string_agg(c, '|')
    from (
      select case when s.exch = 'tpex' then 'otc_' else 'tse_' end || s.symbol || '.tw' as c,
             (row_number() over (order by s.symbol) - 1) / 50 as batch
      from (
        select distinct m.symbol, coalesce(m.exch, m.src) as exch
        from public.market_prices m
        where m.market = 'tw' and m.as_of < today
          and m.symbol in (
            select st.symbol from public.stocks st
            union select f.symbol from public.futures f where f.symbol is not null
            union select w.underlying from public.warrants w where w.underlying is not null)
      ) s
    ) x
    group by x.batch order by x.batch
  loop
    begin
      body := public.pm_fetch('https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch='
                              || replace(ch, '|', '%7C') || '&json=1&delay=0');
      insert into public.market_prices (market, symbol, price, chg, open, high, low,
                                        as_of, src, updated_at)
      select 'tw', q.symbol, q.price,
             case when q.prev > 0 then q.price - q.prev end,
             q.open, q.high, q.low, q.d, 'mis', now()
      from public.pm_mis_quotes(body) q
      where q.d = today
      on conflict (market, symbol) do update
        set price = excluded.price, chg = excluded.chg,
            open = excluded.open, high = excluded.high, low = excluded.low,
            as_of = excluded.as_of, src = excluded.src, updated_at = now();
      get diagnostics got = row_count;
      n := n + got;
    exception when others then
      perform public.pm_log('mis', 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log(case when n > 0 then 'mis' else 'mis(不用補)' end, n, true, null);
  return n;
end $fn$;

revoke all on function public.update_quotes_live() from public, anon;
revoke all on function public.pm_mis_quotes(text) from public, anon;

do $do$
begin
  perform cron.unschedule(j) from unnest(array[
    'am-live-1', 'am-live-2', 'am-live-3', 'am-live-4']) j
  where exists (select 1 from cron.job where jobname = j);

  perform cron.schedule('am-live-1', '33 5 * * 1-5', $c$select public.update_quotes_live()$c$);
  perform cron.schedule('am-live-2', '45 5 * * 1-5', $c$select public.update_quotes_live()$c$);
  perform cron.schedule('am-live-3', '0 6 * * 1-5',  $c$select public.update_quotes_live()$c$);
  perform cron.schedule('am-live-4', '20 6 * * 1-5', $c$select public.update_quotes_live()$c$);
end $do$;

create table if not exists public.market_live (
  market text not null,
  symbol text not null,
  price  numeric,
  chg    numeric,
  open   numeric,
  high   numeric,
  low    numeric,
  at     timestamptz not null default now(),
  primary key (market, symbol)
);
alter table public.market_live enable row level security;
drop policy if exists "read market live" on public.market_live;
create policy "read market live" on public.market_live for select to authenticated using (true);
drop policy if exists "public read market live" on public.market_live;
create policy "public read market live" on public.market_live for select to anon using (true);
grant select on public.market_live to anon, authenticated;

drop function if exists public.pm_live_channels();
create or replace function public.pm_live_channels()
returns setof text language sql stable security definer set search_path = public as $fn$
  select string_agg(ch, '|')
  from (
    select case when s.exch = 'tpex' then 'otc_' else 'tse_' end || s.symbol || '.tw' as ch,
           (row_number() over (order by s.symbol) - 1) / 50 as batch
    from (
      select distinct m.symbol, coalesce(m.exch, m.src) as exch
      from public.market_prices m
      where m.market = 'tw'
        and m.symbol in (
          select st.symbol from public.stocks st
          union select f.symbol from public.futures f where f.symbol is not null
          union select w.underlying from public.warrants w where w.underlying is not null)
    ) s
  ) x
  group by x.batch order by x.batch;
$fn$;

create or replace function public.refresh_live()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare ch text; body text; n integer := 0; got integer; nowt time; dow integer;
begin
  nowt := (now() at time zone 'Asia/Taipei')::time;
  dow  := extract(isodow from (now() at time zone 'Asia/Taipei'));
  if dow > 5 or nowt < time '09:00' or nowt > time '13:35' then return 0; end if;

  for ch in select * from public.pm_live_channels() loop
    begin
      body := public.pm_fetch('https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch='
                              || replace(ch, '|', '%7C') || '&json=1&delay=0');
      insert into public.market_live (market, symbol, price, chg, open, high, low, at)
      select 'tw', q.symbol, q.price,
             case when q.prev > 0 then q.price - q.prev end,
             q.open, q.high, q.low, now()
      from public.pm_mis_quotes(body) q
      where q.d = (now() at time zone 'Asia/Taipei')::date
      on conflict (market, symbol) do update
        set price = excluded.price, chg = excluded.chg, open = excluded.open,
            high = excluded.high, low = excluded.low, at = now();
      get diagnostics got = row_count;
      n := n + got;
    exception when others then
      perform public.pm_log('live', 0, false, sqlerrm);
    end;
  end loop;
  return n;
end $fn$;

revoke all on function public.refresh_live() from public, anon;
revoke all on function public.pm_live_channels() from public, anon;

do $do$
begin
  perform cron.unschedule('am-live-tick')
  where exists (select 1 from cron.job where jobname = 'am-live-tick');
  perform cron.schedule('am-live-tick', '*/5 1-5 * * 1-5',
    $c$select public.refresh_live()$c$);
end $do$;
