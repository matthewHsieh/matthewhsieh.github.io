create or replace function public.refresh_warrant_held()
returns integer
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare ch text; body text; got integer; total integer := 0;
begin
  for ch in
    select string_agg(c, '|')
    from (
      select c, (row_number() over (order by c) - 1) / 50 as batch
      from (
        select unnest(array['tse_' || code || '.tw', 'otc_' || code || '.tw']) as c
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

      insert into public.market_prices (market, symbol, name, price, as_of, src, updated_at)
      select 'war', q.code, q.nm, q.px, q.dd, 'mis_war', now()
      from (
        select upper(btrim(e ->> 'c')) as code,
               nullif(btrim(e ->> 'n'), '') as nm,
               coalesce(
                 nullif(public.pm_num(e ->> 'z'), 0),
                 case when public.pm_num(split_part(e ->> 'b', '_', 1)) > 0
                       and public.pm_num(split_part(e ->> 'a', '_', 1)) > 0
                      then (public.pm_num(split_part(e ->> 'b', '_', 1))
                          + public.pm_num(split_part(e ->> 'a', '_', 1))) / 2.0 end,
                 nullif(public.pm_num(split_part(e ->> 'b', '_', 1)), 0)
               ) as px,
               to_date(nullif(btrim(e ->> 'd'), ''), 'YYYYMMDD') as dd
        from jsonb_array_elements((body::jsonb) -> 'msgArray') e
        where btrim(e ->> 'd') ~ '^[0-9]{8}$'
      ) q
      where q.px > 0 and q.dd is not null
      on conflict (market, symbol) do update
        set price = excluded.price,
            name = coalesce(excluded.name, market_prices.name),
            as_of = excluded.as_of, src = excluded.src, updated_at = now();
      get diagnostics got = row_count;
      total := total + got;
    exception when others then
      perform public.pm_log('mis_war', 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('mis_war', total, true, null);
  return total;
end $function$;

revoke all on function public.refresh_warrant_held() from public, anon, authenticated;
comment on function public.refresh_warrant_held() is
  '只更新有人持有的權證報價，走 MIS。給前端 ↻ 用，避開 5.2MB 全檔與 8 秒上限。';
