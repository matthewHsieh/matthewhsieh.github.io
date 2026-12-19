
create table if not exists public.trade_alerts (
  kind    text not null,
  symbol  text not null,
  as_of   date not null,
  name    text,
  src     text,
  start_d date,
  end_d   date,
  level   text,
  reason  text,
  detail  text,
  updated_at timestamptz not null default now(),
  primary key (kind, symbol, as_of)
);
alter table public.trade_alerts add column if not exists match_min   integer;
alter table public.trade_alerts add column if not exists prepay_lots integer;
create index if not exists trade_alerts_symbol_idx on public.trade_alerts (symbol);
alter table public.trade_alerts enable row level security;
drop policy if exists "read alerts" on public.trade_alerts;
create policy "read alerts" on public.trade_alerts for select to authenticated using (true);

create or replace function public.pm_roc_range(t text, p_end boolean default false)
returns date language sql immutable as $$
  select public.pm_roc_date(
    split_part(regexp_replace(coalesce(t, ''), '[～~至]|--', '|', 'g'), '|',
               case when p_end then 2 else 1 end));
$$;

create or replace function public.pm_disp_match(t text)
returns integer language plpgsql immutable as $$
declare m text;
begin
  m := (regexp_match(coalesce(t, ''), '約每([0-9]+|[一二三四五六七八九十]+)分鐘撮合'))[1];
  if m is null then return null; end if;
  if m ~ '^[0-9]+$' then return m::int; end if;
  return case m
    when '二' then 2 when '五' then 5 when '十' then 10
    when '十五' then 15 when '二十' then 20 when '三十' then 30
    when '四十五' then 45 end;
end $$;

create or replace function public.pm_disp_prepay(t text)
returns integer language sql immutable as $$
  select nullif((regexp_match(coalesce(t, ''), '單筆達([0-9]+)交易單位'))[1], '')::int;
$$;

create or replace function public.refresh_alerts()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare
  payload jsonb; n integer; total integer := 0;
  d0 date; d1 date;
begin
  perform set_config('statement_timeout', '180s', true);
  d1 := (now() at time zone 'Asia/Taipei')::date;
  d0 := d1 - 14;

  begin
    payload := public.pm_fetch_json(
      'https://www.twse.com.tw/rwd/zh/announcement/punish?response=json', 3);
    if payload ->> 'stat' = 'OK' then
      insert into public.trade_alerts (kind, symbol, as_of, name, src, start_d, end_d, level,
                                       reason, detail, match_min, prepay_lots)
      select 'punish', upper(btrim(r ->> 2)), public.pm_roc_date(r ->> 1), btrim(r ->> 3), 'twse',
             public.pm_roc_range(r ->> 6, false), public.pm_roc_range(r ->> 6, true),
             btrim(r ->> 7), btrim(r ->> 5), left(btrim(r ->> 8), 1500),
             public.pm_disp_match(r ->> 8), public.pm_disp_prepay(r ->> 8)
      from jsonb_array_elements(payload -> 'data') r
      where btrim(r ->> 2) ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_roc_date(r ->> 1) is not null
      on conflict (kind, symbol, as_of) do update
        set name = excluded.name, start_d = excluded.start_d, end_d = excluded.end_d,
            level = excluded.level, reason = excluded.reason, detail = excluded.detail,
            match_min = excluded.match_min, prepay_lots = excluded.prepay_lots,
            updated_at = now();
      get diagnostics n = row_count; total := total + n;
      perform public.pm_log('alerts twse punish', n, true, null);
    end if;
  exception when others then
    perform public.pm_log('alerts twse punish', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch_json(
      'https://www.twse.com.tw/rwd/zh/announcement/notice?startDate='
      || to_char(d0, 'YYYYMMDD') || '&endDate=' || to_char(d1, 'YYYYMMDD')
      || '&response=json', 3);
    if payload ->> 'stat' = 'OK' then
      insert into public.trade_alerts (kind, symbol, as_of, name, src, reason)
      select 'notice', upper(btrim(r ->> 1)), public.pm_roc_date(r ->> 5), btrim(r ->> 2), 'twse',
             btrim(r ->> 4)
      from jsonb_array_elements(payload -> 'data') r
      where btrim(r ->> 1) ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_roc_date(r ->> 5) is not null
      on conflict (kind, symbol, as_of) do update
        set name = excluded.name, reason = excluded.reason, updated_at = now();
      get diagnostics n = row_count; total := total + n;
      perform public.pm_log('alerts twse notice', n, true, null);
    end if;
  exception when others then
    perform public.pm_log('alerts twse notice', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch_json(
      'https://www.twse.com.tw/rwd/zh/announcement/notetrans?response=json', 3);
    if payload ->> 'stat' = 'OK' then
      insert into public.trade_alerts (kind, symbol, as_of, name, src, reason)
      select 'near', upper(btrim(r ->> 1)), d1, btrim(r ->> 2), 'twse', btrim(r ->> 3)
      from jsonb_array_elements(payload -> 'data') r
      where btrim(r ->> 1) ~ '^[0-9]{4,6}[A-Z]?$'
      on conflict (kind, symbol, as_of) do update
        set name = excluded.name, reason = excluded.reason, updated_at = now();
      get diagnostics n = row_count; total := total + n;
      perform public.pm_log('alerts twse near', n, true, null);
    end if;
  exception when others then
    perform public.pm_log('alerts twse near', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch_json('https://www.tpex.org.tw/openapi/v1/tpex_disposal_information', 3);
    insert into public.trade_alerts (kind, symbol, as_of, name, src, start_d, end_d,
                                     reason, detail, match_min, prepay_lots)
    select 'punish', upper(btrim(e ->> 'SecuritiesCompanyCode')),
           public.pm_roc_date(e ->> 'Date'), btrim(e ->> 'CompanyName'), 'tpex',
           public.pm_roc_range(e ->> 'DispositionPeriod', false),
           public.pm_roc_range(e ->> 'DispositionPeriod', true),
           btrim(e ->> 'DispositionReasons'), left(btrim(e ->> 'DisposalCondition'), 1500),
           public.pm_disp_match(e ->> 'DisposalCondition'),
           public.pm_disp_prepay(e ->> 'DisposalCondition')
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$'
      and public.pm_roc_date(e ->> 'Date') is not null
    on conflict (kind, symbol, as_of) do update
      set name = excluded.name, start_d = excluded.start_d, end_d = excluded.end_d,
          reason = excluded.reason, detail = excluded.detail,
          match_min = excluded.match_min, prepay_lots = excluded.prepay_lots,
          updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('alerts tpex punish', n, true, null);
  exception when others then
    perform public.pm_log('alerts tpex punish', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch_json('https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_information', 3);
    insert into public.trade_alerts (kind, symbol, as_of, name, src, reason)
    select 'notice', upper(btrim(e ->> 'SecuritiesCompanyCode')),
           public.pm_roc_date(e ->> 'Date'), btrim(e ->> 'CompanyName'), 'tpex',
           btrim(e ->> 'TradingInformation')
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$'
      and public.pm_roc_date(e ->> 'Date') is not null
    on conflict (kind, symbol, as_of) do update
      set name = excluded.name, reason = excluded.reason, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('alerts tpex notice', n, true, null);
  exception when others then
    perform public.pm_log('alerts tpex notice', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch_json('https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_note', 3);
    insert into public.trade_alerts (kind, symbol, as_of, name, src, reason)
    select 'near', upper(btrim(e ->> 'SecuritiesCompanyCode')),
           coalesce(
             (case when length(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g')) = 8
                   then to_date(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g'), 'YYYYMMDD') end),
             public.pm_roc_date(e ->> 'Date'), d1),
           btrim(e ->> 'CompanyName'), 'tpex', btrim(e ->> 'AccumulationSituation')
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$'
    on conflict (kind, symbol, as_of) do update
      set name = excluded.name, reason = excluded.reason, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('alerts tpex near', n, true, null);
  exception when others then
    perform public.pm_log('alerts tpex near', 0, false, sqlerrm);
  end;

  delete from public.trade_alerts where as_of < current_date - 90;

  perform public.pm_log('alerts', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_alerts() from public, anon;

drop function if exists public.active_alerts(integer);

create or replace function public.active_alerts(p_days integer default 10)
returns table (symbol text, name text, kind text, level text,
               start_d date, end_d date, as_of date, reason text, detail text,
               match_min integer, prepay_lots integer, notices integer,
               streak integer, win10 integer, last_rn integer, src text)
language sql stable security definer set search_path = public as $fn$
  with cal as (
    select d, row_number() over (order by d desc) as rn
    from (select distinct (date '1970-01-01' + u.v)::date as d
          from public.risk_stats r, unnest(r.ret_days) as u(v)
          where r.symbol = 'TAIEX') z
    where d <= current_date
  ),
  nd as (
    select a.symbol, c.rn
    from public.trade_alerts a join cal c on c.d = a.as_of
    where a.kind = 'notice' and c.rn <= 20
  ),
  isl as (
    select symbol, rn,
           rn - row_number() over (partition by symbol order by rn) as grp,
           min(rn) over (partition by symbol) as m
    from nd
  ),
  cd as (
    select i.symbol,
           count(*) filter (where i.grp = i.m - 1)::int as streak,
           count(*) filter (where i.rn <= 10)::int      as win10,
           min(i.m)::int                                as last_rn
    from isl i group by i.symbol
  ),
  live as (
    select a.*, case a.kind when 'punish' then 3 when 'near' then 2 else 1 end as sev
    from public.trade_alerts a
    where (a.kind = 'punish' and a.end_d >= current_date)
       or (a.kind <> 'punish' and a.as_of >= current_date - p_days)
  ),
  cnt as (
    select symbol, count(*)::int as notices
    from public.trade_alerts
    where kind = 'notice' and as_of >= current_date - 30
    group by symbol
  )
  select distinct on (l.symbol)
         l.symbol, l.name, l.kind, l.level, l.start_d, l.end_d, l.as_of,
         l.reason, l.detail, l.match_min, l.prepay_lots, coalesce(c.notices, 0),
         coalesce(d.streak, 0), coalesce(d.win10, 0), d.last_rn, l.src
  from live l
  left join cnt c on c.symbol = l.symbol
  left join cd  d on d.symbol = l.symbol
  order by l.symbol, l.sev desc, l.as_of desc;
$fn$;

grant execute on function public.active_alerts(integer) to authenticated;
revoke all on function public.active_alerts(integer) from public, anon;
