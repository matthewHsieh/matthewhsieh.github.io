alter table public.risk_stats add column if not exists ret_days integer[];
alter table public.risk_stats add column if not exists rets     real[];
alter table public.us_stats   add column if not exists ret_days integer[];
alter table public.us_stats   add column if not exists rets     real[];

comment on column public.risk_stats.rets is
  '最近約 260 個交易日的日對數報酬，與 ret_days 等長。給前端算相關係數用。';

create or replace function public.pm_ret_series(p_body text, p_n integer default 260)
returns table (days integer[], rets real[])
language plpgsql immutable as $fn$
declare
  j jsonb; ts jsonb; cl jsonb;
  n integer; i integer; startk integer;
  c numeric; prev numeric := null;
  dd integer[] := '{}'; rr real[] := '{}';
begin
  begin
    j := (p_body::jsonb) -> 'chart' -> 'result' -> 0;
  exception when others then
    return;
  end;
  if j is null then return; end if;
  ts := j -> 'timestamp';
  cl := j -> 'indicators' -> 'quote' -> 0 -> 'close';
  if ts is null or cl is null then return; end if;

  n := jsonb_array_length(ts);
  startk := greatest(0, n - p_n - 1);

  for i in startk .. n - 1 loop
    if jsonb_typeof(cl -> i) = 'number' then
      c := (cl ->> i)::numeric;
      if c > 0 then
        if prev is not null and prev > 0 then
          dd := dd || ((ts ->> i)::bigint / 86400)::integer;
          rr := rr || ln(c / prev)::real;
        end if;
        prev := c;
      end if;
    end if;
  end loop;

  if array_length(rr, 1) is null then return; end if;
  days := dd;
  rets := rr;
  return next;
end $fn$;

create or replace function public.refresh_ret_series(p_limit integer default 60)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; suffix text; total integer := 0; got integer;
begin
  perform set_config('statement_timeout', '900s', true);

  for r in
    select s.symbol, coalesce(v.src, 'twse') as src
    from (
      select symbol from public.fut_codes
      union select upper(btrim(symbol)) from public.stocks
      union select upper(btrim(symbol)) from public.futures
             where kind = 'stock' and symbol is not null
    ) s
    left join public.valuation v on v.symbol = s.symbol
    left join public.risk_stats k on k.symbol = s.symbol
    where s.symbol ~ '^[0-9]{4,6}[A-Z]?$'
      and (k.rets is null or k.as_of is distinct from current_date
           or array_length(k.rets, 1) is null)
    order by k.updated_at nulls first
    limit p_limit
  loop
    suffix := case when r.src = 'tpex' then '.TWO' else '.TW' end;
    begin
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || r.symbol || suffix || '?interval=1d&range=2y');
      update public.risk_stats k
         set ret_days = c.days, rets = c.rets, updated_at = now()
        from public.pm_ret_series(body) c
       where k.symbol = r.symbol;
      get diagnostics got = row_count;
      total := total + got;
    exception when others then
      perform public.pm_log('rets ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  begin
    body := public.pm_fetch(
      'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=2y');
    update public.risk_stats k
       set ret_days = c.days, rets = c.rets, updated_at = now()
      from public.pm_ret_series(body) c
     where k.symbol = 'TAIEX';
  exception when others then
    perform public.pm_log('rets TAIEX', 0, false, sqlerrm);
  end;

  perform public.pm_log('ret_series', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_ret_series(integer) from public, anon;

create or replace function public.refresh_us_ret_series(p_limit integer default 40)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; total integer := 0; got integer;
begin
  perform set_config('statement_timeout', '900s', true);
  for r in
    select s.symbol from (
      select upper(btrim(symbol)) as symbol from public.us_stocks
      union select symbol from public.us_themes
    ) s
    left join public.us_stats k on k.symbol = s.symbol
    where s.symbol ~ '^[A-Z.]{1,6}$'
      and (k.rets is null or k.as_of is distinct from current_date
           or array_length(k.rets, 1) is null)
    order by k.updated_at nulls first
    limit p_limit
  loop
    begin
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || r.symbol || '?interval=1d&range=2y');
      insert into public.us_stats (symbol, as_of, updated_at)
      values (r.symbol, current_date, now())
      on conflict (symbol) do nothing;

      update public.us_stats k
         set ret_days = c.days, rets = c.rets, updated_at = now()
        from public.pm_ret_series(body) c
       where k.symbol = r.symbol;
      get diagnostics got = row_count;
      total := total + got;
    exception when others then
      perform public.pm_log('usrets ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;
  perform public.pm_log('us_ret_series', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_us_ret_series(integer) from public, anon;
create or replace function public.update_risk()
returns void language plpgsql security definer set search_path = public, extensions as $fn$
begin
  perform public.refresh_risk_stats(600);
  perform public.refresh_ret_series(120);
end $fn$;

create or replace function public.update_us_risk()
returns void language plpgsql security definer set search_path = public, extensions as $fn$
begin
  perform public.refresh_us_risk(600);
  perform public.refresh_us_ret_series(80);
end $fn$;
