create or replace function public.refresh_live_extra()
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $fn$
declare ch text; body text; got integer; total integer := 0;
begin
  for ch in
    select string_agg(c, '|')
    from (
      select c, (row_number() over (order by c) - 1) / 50 as batch
      from (
        select 'tse_t00.tw' as c
        union all
        select unnest(array['tse_' || code || '.tw', 'otc_' || code || '.tw'])
        from (select distinct upper(btrim(w.code)) as code
              from public.warrants w
              where w.code is not null and btrim(w.code) <> '') k
      ) y
    ) x
    group by x.batch
    order by x.batch
  loop
    begin
      body := public.pm_fetch('https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch='
                              || replace(ch, '|', '%7C') || '&json=1&delay=0');
      insert into public.market_live (market, symbol, price, chg, open, high, low, at)
      select case when q.code = 'T00' then 'idx' else 'war' end,
             case when q.code = 'T00' then 'TAIEX' else q.code end,
             q.px,
             case when q.prev > 0 then q.px - q.prev end,
             q.o, q.h, q.l, now()
      from (
        select upper(btrim(e ->> 'c')) as code,
               coalesce(
                 nullif(public.pm_num(e ->> 'z'), 0),
                 case when public.pm_num(split_part(e ->> 'b', '_', 1)) > 0
                       and public.pm_num(split_part(e ->> 'a', '_', 1)) > 0
                      then (public.pm_num(split_part(e ->> 'b', '_', 1))
                          + public.pm_num(split_part(e ->> 'a', '_', 1))) / 2.0 end,
                 nullif(public.pm_num(split_part(e ->> 'b', '_', 1)), 0)
               ) as px,
               public.pm_num(e ->> 'y') as prev,
               public.pm_num(e ->> 'o') as o,
               public.pm_num(e ->> 'h') as h,
               public.pm_num(e ->> 'l') as l,
               to_date(nullif(btrim(e ->> 'd'), ''), 'YYYYMMDD') as dd
        from jsonb_array_elements((body::jsonb) -> 'msgArray') e
        where btrim(e ->> 'd') ~ '^[0-9]{8}$'
      ) q
      where q.px > 0 and q.dd = (now() at time zone 'Asia/Taipei')::date
      on conflict (market, symbol) do update
        set price = excluded.price, chg = excluded.chg, open = excluded.open,
            high = excluded.high, low = excluded.low, at = now();
      get diagnostics got = row_count;
      total := total + got;
    exception when others then
      perform public.pm_log('live_extra', 0, false, sqlerrm);
    end;
  end loop;
  return total;
end $fn$;

revoke all on function public.refresh_live_extra() from public, anon, authenticated;
comment on function public.refresh_live_extra() is
  '盤中把持有的權證與加權指數寫進 market_live。refresh_live() 每 5 分鐘呼叫。';

create or replace function public.update_us()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  perform public.refresh_us_prices();
  begin
    perform public.sync_positions(null);
  exception when others then
    perform public.pm_log('us_sync', 0, false, sqlerrm);
  end;
  perform public.refresh_us_stats(60);
end $function$;

CREATE OR REPLACE FUNCTION public.refresh_live()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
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
  begin
    n := n + public.refresh_live_extra();
  exception when others then
    perform public.pm_log('live_extra', 0, false, sqlerrm);
  end;
  return n;
end $function$
;

CREATE OR REPLACE FUNCTION public.update_quotes()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public.refresh_tw_prices();
  perform public.refresh_futures_prices();
  perform public.refresh_option_prices();
  perform public.refresh_warrant_prices();
  begin
    perform public.refresh_warrant_held();
  exception when others then
    perform public.pm_log('mis_war', 0, false, sqlerrm);
  end;
  perform public.refresh_fx();
  perform public.sync_positions(null);
  perform public.refresh_trade_range();
  perform public.auto_snapshot();
end $function$
;
