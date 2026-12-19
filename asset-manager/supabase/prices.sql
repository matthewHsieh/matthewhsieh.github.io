
create extension if not exists http with schema extensions;
create extension if not exists pg_cron;

create table if not exists public.market_prices (
  market     text not null check (market in ('tw','us','fut','fx','opt','war')),
  symbol     text not null,
  name       text,
  price      numeric not null,
  as_of      date,
  src        text,
  updated_at timestamptz not null default now(),
  primary key (market, symbol)
);
alter table public.market_prices add column if not exists src text;
do $mp$ begin
  alter table public.market_prices drop constraint if exists market_prices_market_check;
  alter table public.market_prices add constraint market_prices_market_check
    check (market in ('tw','us','fut','fx','opt','war'));
end $mp$;

alter table public.market_prices enable row level security;
drop policy if exists "read prices" on public.market_prices;
create policy "read prices" on public.market_prices for select to authenticated using (true);

create table if not exists public.price_runs (
  id         bigint generated always as identity primary key,
  ran_at     timestamptz not null default now(),
  source     text not null,
  rows       integer,
  ok         boolean not null,
  message    text
);
alter table public.price_runs enable row level security;
drop policy if exists "read runs" on public.price_runs;
create policy "read runs" on public.price_runs for select to authenticated using (true);

create or replace function public.pm_num(t text)
returns numeric language plpgsql immutable as $$
begin
  return nullif(regexp_replace(coalesce(t, ''), '[^0-9.\-]', '', 'g'), '')::numeric;
exception when others then
  return null;
end $$;

create or replace function public.pm_roc_date(t text)
returns date language plpgsql immutable as $$
declare s text := regexp_replace(coalesce(t, ''), '[^0-9]', '', 'g');
begin
  if length(s) < 7 then return null; end if;
  return to_date(((substr(s, 1, length(s) - 4))::int + 1911)::text || right(s, 4), 'YYYYMMDD');
exception when others then
  return null;
end $$;

alter table public.market_prices add column if not exists exch text;

create or replace function public.pm_fetch(p_url text)
returns text language plpgsql security definer set search_path = public, extensions as $fn$
declare body text;
begin
  perform extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT', '20');
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT', '180');
  select content into body from extensions.http((
    'GET', p_url,
    array[extensions.http_header('User-Agent', 'Mozilla/5.0 (asset-manager)')],
    null, null)::extensions.http_request);
  return body;
end $fn$;

create or replace function public.pm_fetch_json(p_url text, p_tries integer default 3,
                                                p_min_items integer default 0,
                                                p_wait numeric default 3)
returns jsonb language plpgsql security definer set search_path = public, extensions as $fn$
declare i integer; payload jsonb; last_err text := '未知';
begin
  for i in 1 .. greatest(p_tries, 1) loop
    begin
      payload := public.pm_fetch(p_url)::jsonb;
      if p_min_items > 0 and coalesce(jsonb_array_length(payload), 0) < p_min_items then
        raise exception '只回了 % 筆，少於預期的 %',
          coalesce(jsonb_array_length(payload), 0), p_min_items;
      end if;
      return payload;
    exception when others then
      last_err := sqlerrm;
      if i < p_tries then perform pg_sleep(p_wait); end if;
    end;
  end loop;
  raise exception '連續 % 次抓不到 %：%', p_tries, p_url, last_err;
end $fn$;

create or replace function public.pm_log(p_source text, p_rows integer, p_ok boolean, p_msg text)
returns void language sql security definer set search_path = public as $$
  insert into public.price_runs(source, rows, ok, message) values (p_source, p_rows, p_ok, left(p_msg, 500));
$$;

alter table public.market_prices add column if not exists chg  numeric;
alter table public.market_prices add column if not exists open numeric;
alter table public.market_prices add column if not exists high numeric;
alter table public.market_prices add column if not exists low  numeric;

create or replace function public.refresh_tw_prices()
returns integer language plpgsql security definer set search_path = public, extensions as $$
declare
  n integer := 0; total integer := 0;
  payload jsonb; tbl jsonb;
  d date; i integer;
  have_twse date; have_tpex date;
  got boolean := false;
begin
  perform set_config('statement_timeout', '180s', true);
  d := (now() at time zone 'Asia/Taipei')::date;

  select max(as_of) into have_twse from public.market_prices where market = 'tw' and src = 'twse';
  select max(as_of) into have_tpex from public.market_prices where market = 'tw' and src = 'tpex';

  if have_twse is not null and have_twse >= d then
    perform public.pm_log('twse(略過，已有 ' || have_twse || ')', 0, true, null);
    got := true;
  else
    begin
      for i in 0..8 loop
        if have_twse is not null and have_twse >= (d - i) then
          perform public.pm_log('twse(略過，已有 ' || have_twse || ')', 0, true, null);
          got := true;
          exit;
        end if;

        begin
          payload := public.pm_fetch(
            'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date='
            || to_char(d - i, 'YYYYMMDD') || '&type=ALLBUT0999&response=json')::jsonb;
        exception when others then
          payload := null;
        end;

        if payload is not null and payload ->> 'stat' = 'OK' then
          select t into tbl from jsonb_array_elements(payload -> 'tables') t
          where t ->> 'title' like '%每日收盤行情%' limit 1;

          if tbl is not null and jsonb_array_length(coalesce(tbl -> 'data', '[]'::jsonb)) > 0 then
            insert into public.market_prices (market, symbol, name, price,
                                              chg, open, high, low, as_of, src, exch, updated_at)
            select 'tw', upper(btrim(r ->> 0)), btrim(r ->> 1), public.pm_num(r ->> 8),
                   case when position('-' in coalesce(r ->> 9, '')) > 0
                        then -public.pm_num(r ->> 10) else public.pm_num(r ->> 10) end,
                   public.pm_num(r ->> 5), public.pm_num(r ->> 6), public.pm_num(r ->> 7),
                   d - i, 'twse', 'twse', now()
            from jsonb_array_elements(tbl -> 'data') r
            where btrim(r ->> 0) ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_num(r ->> 8) > 0
            on conflict (market, symbol) do update
              set price = excluded.price, name = coalesce(excluded.name, market_prices.name),
                  chg = excluded.chg, open = excluded.open,
                  high = excluded.high, low = excluded.low,
                  as_of = excluded.as_of, src = excluded.src, exch = excluded.exch,
                  updated_at = now();
            get diagnostics n = row_count; total := total + n;
            perform public.pm_log('twse_mi_index ' || to_char(d - i, 'YYYY-MM-DD'), n, true, null);
            got := true;
            exit;
          end if;
        end if;
      end loop;

      if not got then
        perform public.pm_log('twse_mi_index', 0, false, 'no trading day found in last 9 days');
      end if;
    exception when others then
      perform public.pm_log('twse_mi_index', 0, false, sqlerrm);
    end;

    if not got then
      begin
        payload := public.pm_fetch('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL')::jsonb;
        insert into public.market_prices (market, symbol, name, price, as_of, src, exch, updated_at)
        select 'tw', upper(btrim(e ->> 'Code')), btrim(e ->> 'Name'),
               public.pm_num(e ->> 'ClosingPrice'), public.pm_roc_date(e ->> 'Date'),
               'twse', 'twse', now()
        from jsonb_array_elements(payload) e
        where btrim(e ->> 'Code') ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_num(e ->> 'ClosingPrice') > 0
        on conflict (market, symbol) do update
          set price = excluded.price, name = coalesce(excluded.name, market_prices.name),
              as_of = excluded.as_of, src = excluded.src, exch = excluded.exch,
              updated_at = now();
        get diagnostics n = row_count; total := total + n;
        perform public.pm_log('twse_stock_day_all(備援)', n, true, null);
      exception when others then
        perform public.pm_log('twse_stock_day_all(備援)', 0, false, sqlerrm);
      end;
    end if;
  end if;

  select max(as_of) into have_twse from public.market_prices where market = 'tw' and src = 'twse';
  if have_tpex is not null and have_twse is not null and have_tpex >= have_twse then
    perform public.pm_log('tpex(略過，已有 ' || have_tpex || ')', 0, true, null);
  else
    begin
      payload := public.pm_fetch_json(
        'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes', 3, 1000);
      insert into public.market_prices (market, symbol, name, price,
                                        chg, open, high, low, as_of, src, exch, updated_at)
      select 'tw', upper(btrim(e ->> 'SecuritiesCompanyCode')), btrim(e ->> 'CompanyName'),
             public.pm_num(e ->> 'Close'), public.pm_num(e ->> 'Change'),
             public.pm_num(e ->> 'Open'), public.pm_num(e ->> 'High'), public.pm_num(e ->> 'Low'),
             public.pm_roc_date(e ->> 'Date'), 'tpex', 'tpex', now()
      from jsonb_array_elements(payload) e
      where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_num(e ->> 'Close') > 0
      on conflict (market, symbol) do update
        set price = excluded.price, name = coalesce(excluded.name, market_prices.name),
            chg = excluded.chg, open = excluded.open,
            high = excluded.high, low = excluded.low,
            as_of = excluded.as_of, src = excluded.src, exch = excluded.exch,
            updated_at = now();
      get diagnostics n = row_count; total := total + n;
      perform public.pm_log('tpex', n, true, null);
    exception when others then
      perform public.pm_log('tpex', 0, false, sqlerrm);
    end;
  end if;

  return total;
end $$;

create or replace function public.refresh_futures_prices()
returns integer language plpgsql security definer set search_path = public, extensions as $$
declare n integer := 0; body text; payload jsonb;
begin
  perform set_config('statement_timeout', '120s', true);
  begin
    body := public.pm_fetch('https://openapi.taifex.com.tw/v1/DailyMarketReportFut');

    begin
      payload := body::jsonb;
    exception when others then
      payload := null;
    end;

    if payload is not null then
      with rows as (
        select upper(btrim(e ->> 'Contract')) as symbol,
               coalesce(public.pm_num(e ->> 'SettlementPrice'), public.pm_num(e ->> 'Last')) as price,
               coalesce(public.pm_num(e ->> 'Volume'), 0) as volume,
               public.pm_num(e ->> 'Open') as o,
               public.pm_num(e ->> 'High') as h,
               public.pm_num(e ->> 'Low')  as l,
               to_date(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g'), 'YYYYMMDD') as as_of
        from jsonb_array_elements(payload) e
        where btrim(e ->> 'TradingSession') = '一般'
      ), best as (
        select distinct on (symbol) symbol, price, as_of, o, h, l from rows where price > 0
        order by symbol, volume desc, price
      )
      insert into public.market_prices (market, symbol, name, price, as_of, open, high, low, updated_at)
      select 'fut', symbol, null, price, as_of, o, h, l, now() from best
      on conflict (market, symbol) do update
        set price = excluded.price, as_of = excluded.as_of,
            open = excluded.open, high = excluded.high, low = excluded.low, updated_at = now();
      get diagnostics n = row_count;
      perform public.pm_log('taifex_fut(json)', n, true, null);
    else
      with lines as (
        select l, row_number() over () as rn
        from regexp_split_to_table(replace(body, chr(65279), ''), E'
?
') l
      ), parsed as (
        select string_to_array(l, ',') as a from lines where rn > 1 and btrim(l) <> ''
      ), rows as (
        select upper(btrim(a[2])) as symbol,
               coalesce(public.pm_num(a[11]), public.pm_num(a[7])) as price,
               coalesce(public.pm_num(a[10]), 0) as volume,
               public.pm_num(a[4]) as o, public.pm_num(a[5]) as h, public.pm_num(a[6]) as l,
               to_date(regexp_replace(a[1], '[^0-9]', '', 'g'), 'YYYYMMDD') as as_of
        from parsed
        where array_length(a, 1) >= 18 and btrim(a[18]) = '一般'
      ), best as (
        select distinct on (symbol) symbol, price, as_of, o, h, l from rows where price > 0
        order by symbol, volume desc, price
      )
      insert into public.market_prices (market, symbol, name, price, as_of, open, high, low, updated_at)
      select 'fut', symbol, null, price, as_of, o, h, l, now() from best
      on conflict (market, symbol) do update
        set price = excluded.price, as_of = excluded.as_of,
            open = excluded.open, high = excluded.high, low = excluded.low, updated_at = now();
      get diagnostics n = row_count;
      perform public.pm_log('taifex_fut(csv)', n, true, null);
    end if;
  exception when others then
    perform public.pm_log('taifex_fut', 0, false, sqlerrm);
  end;
  return n;
end $$;

create or replace function public.refresh_fx()
returns numeric language plpgsql security definer set search_path = public, extensions as $$
declare rate numeric; d date; body text; payload jsonb;
begin
  begin
    body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/TWD=X?interval=1d&range=5d');
    rate := public.pm_num(body::jsonb #>> '{chart,result,0,meta,regularMarketPrice}');
    d := to_timestamp((body::jsonb #>> '{chart,result,0,meta,regularMarketTime}')::bigint)::date;
    if rate between 10 and 100 then
      insert into public.market_prices (market, symbol, name, price, as_of, updated_at)
      values ('fx', 'USDTWD', '美元兌新台幣', rate, coalesce(d, current_date), now())
      on conflict (market, symbol) do update
        set price = excluded.price, as_of = excluded.as_of, updated_at = now();
      perform public.pm_log('yahoo_fx', 1, true, null);
      return rate;
    end if;
  exception when others then
    perform public.pm_log('yahoo_fx', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch('https://openapi.taifex.com.tw/v1/DailyForeignExchangeRates')::jsonb;
    select public.pm_num(e ->> 'USD/NTD'),
           to_date(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g'), 'YYYYMMDD')
      into rate, d
    from jsonb_array_elements(payload) e
    where public.pm_num(e ->> 'USD/NTD') > 0
    order by 2 desc limit 1;

    if rate is not null then
      insert into public.market_prices (market, symbol, name, price, as_of, updated_at)
      values ('fx', 'USDTWD', '美元兌新台幣', rate, d, now())
      on conflict (market, symbol) do update
        set price = excluded.price, as_of = excluded.as_of, updated_at = now();
      perform public.pm_log('taifex_fx(備援)', 1, true, null);
    else
      perform public.pm_log('taifex_fx(備援)', 0, false, 'no USD/NTD row');
    end if;
  exception when others then
    perform public.pm_log('taifex_fx(備援)', 0, false, sqlerrm);
  end;
  return rate;
end $$;

create or replace function public.refresh_us_prices()
returns integer language plpgsql security definer set search_path = public, extensions as $$
declare sym text; body text; px numeric; nm text; n integer := 0;
begin
  perform set_config('statement_timeout', '120s', true);
  for sym in select distinct upper(btrim(symbol)) from public.us_stocks where btrim(coalesce(symbol,'')) <> '' loop
    begin
      body := public.pm_fetch(
        'https://query1.finance.yahoo.com/v8/finance/chart/' || sym || '?interval=1d&range=1d');
      px := public.pm_num(body::jsonb #>> '{chart,result,0,meta,regularMarketPrice}');
      nm := body::jsonb #>> '{chart,result,0,meta,shortName}';
      if px > 0 then
        insert into public.market_prices (market, symbol, name, price, as_of, updated_at)
        values ('us', sym, nm, px, current_date, now())
        on conflict (market, symbol) do update
          set price = excluded.price, name = coalesce(excluded.name, market_prices.name),
              as_of = excluded.as_of, updated_at = now();
        n := n + 1;
      end if;
    exception when others then
      perform public.pm_log('yahoo:' || sym, 0, false, sqlerrm);
    end;
  end loop;
  perform public.pm_log('yahoo', n, true, null);
  return n;
end $$;


create or replace function public.pm_optkey(p_expiry text, p_strike numeric, p_cp text)
returns text language sql immutable as $fn$
  select 'TXO|' || btrim(p_expiry) || '|' || rtrim(trim(to_char(p_strike, 'FM9999999990.999')), '.') || '|' || btrim(p_cp);
$fn$;

create or replace function public.pm_ncdf(x double precision)
returns double precision language plpgsql immutable as $fn$
declare ax double precision; t double precision; d double precision; pp double precision;
begin
  ax := abs(x);
  t  := 1.0 / (1.0 + 0.2316419 * ax);
  d  := 0.3989422804014327 * exp(-ax * ax / 2.0);
  pp := d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  if x >= 0 then return 1.0 - pp; else return pp; end if;
end $fn$;

create or replace function public.pm_bs76(f double precision, k double precision, x double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare d1 double precision; d2 double precision;
begin
  if f is null or k is null or f <= 0 or k <= 0 then return null; end if;
  if x is null or x <= 0 then
    return greatest(0, case when is_call then f - k else k - f end);
  end if;
  d1 := (ln(f / k) + x * x / 2.0) / x;
  d2 := d1 - x;
  if is_call then return f * public.pm_ncdf(d1) - k * public.pm_ncdf(d2);
  else            return k * public.pm_ncdf(-d2) - f * public.pm_ncdf(-d1); end if;
end $fn$;

create or replace function public.pm_solve_x(f double precision, k double precision,
                                             premium double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare lo double precision := 1e-6; hi double precision := 5.0; mid double precision;
        intrinsic double precision; i integer;
begin
  if f is null or k is null or premium is null or f <= 0 or k <= 0 then return null; end if;
  intrinsic := greatest(0, case when is_call then f - k else k - f end);
  if premium <= intrinsic + 1e-9 then return 0; end if;
  if public.pm_bs76(f, k, hi, is_call) < premium then return hi; end if;
  for i in 1..80 loop
    mid := (lo + hi) / 2.0;
    if public.pm_bs76(f, k, mid, is_call) < premium then lo := mid; else hi := mid; end if;
  end loop;
  return (lo + hi) / 2.0;
end $fn$;

create or replace function public.pm_delta(f double precision, k double precision,
                                           x double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare d1 double precision;
begin
  if f is null or k is null or f <= 0 or k <= 0 then return null; end if;
  if x is null or x <= 0 then
    if is_call then return case when f > k then 1 else 0 end;
    else            return case when f < k then -1 else 0 end; end if;
  end if;
  d1 := (ln(f / k) + x * x / 2.0) / x;
  if is_call then return public.pm_ncdf(d1); else return public.pm_ncdf(d1) - 1.0; end if;
end $fn$;

create or replace function public.refresh_option_prices()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; body text; payload jsonb;
begin
  perform set_config('statement_timeout', '180s', true);
  begin
    body := public.pm_fetch('https://openapi.taifex.com.tw/v1/DailyMarketReportOpt');
    begin payload := body::jsonb; exception when others then payload := null; end;

    create temp table if not exists _opt (expiry text, strike numeric, cp text, prem numeric, as_of date);
    delete from _opt where true;

    if payload is not null then
      insert into _opt
      select btrim(e ->> 'ContractMonth(Week)'), public.pm_num(e ->> 'StrikePrice'),
             case when (e ->> 'CallPut') like '%買%' then 'call' else 'put' end,
             public.pm_num(e ->> 'SettlementPrice'),
             to_date(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g'), 'YYYYMMDD')
      from jsonb_array_elements(payload) e
      where btrim(e ->> 'Contract') = 'TXO' and btrim(e ->> 'TradingSession') = '一般'
        and public.pm_num(e ->> 'SettlementPrice') is not null;
    else
      insert into _opt
      select btrim(a[3]), public.pm_num(a[4]),
             case when a[5] like '%買%' then 'call' else 'put' end,
             public.pm_num(a[11]),
             to_date(regexp_replace(a[1], '[^0-9]', '', 'g'), 'YYYYMMDD')
      from (
        select string_to_array(l, ',') as a
        from (select l, row_number() over () rn
              from regexp_split_to_table(replace(body, chr(65279), ''), E'\r?\n') l) x
        where rn > 1 and btrim(l) <> ''
      ) y
      where array_length(a, 1) >= 18 and btrim(a[2]) = 'TXO' and btrim(a[18]) = '一般'
        and public.pm_num(a[11]) is not null;
    end if;

    insert into public.market_prices (market, symbol, name, price, as_of, src, updated_at)
    select 'opt', public.pm_optkey(expiry, strike, cp),
           'TXO ' || expiry || ' ' || rtrim(trim(to_char(strike, 'FM9999999990.999')), '.') || ' ' || cp,
           prem, as_of, 'taifex_opt', now()
    from _opt where prem >= 0
    on conflict (market, symbol) do update
      set price = excluded.price, as_of = excluded.as_of, src = excluded.src, updated_at = now();
    get diagnostics n = row_count;

    insert into public.market_prices (market, symbol, name, price, as_of, src, updated_at)
    select 'opt', 'FWD|' || expiry, 'TXO ' || expiry || ' 隱含遠期', f, as_of, 'taifex_opt', now()
    from (
      select distinct on (c.expiry) c.expiry, c.strike + c.prem - p.prem as f, c.as_of
      from _opt c join _opt p on p.expiry = c.expiry and p.strike = c.strike and p.cp = 'put'
      where c.cp = 'call'
      order by c.expiry, abs(c.prem - p.prem)
    ) z
    where f > 0
    on conflict (market, symbol) do update
      set price = excluded.price, as_of = excluded.as_of, updated_at = now();

    drop table if exists _opt;
    perform public.pm_log('taifex_opt' || case when payload is null then '(csv)' else '(json)' end, n, true, null);
  exception when others then
    perform public.pm_log('taifex_opt', 0, false, sqlerrm);
  end;
  return n;
end $fn$;


create or replace function public.pm_npdf(x double precision)
returns double precision language sql immutable as $fn$
  select 0.3989422804014327 * exp(-x * x / 2.0);
$fn$;

create or replace function public.pm_bs(s double precision, k double precision, t double precision,
                                        r double precision, sig double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare d1 double precision; d2 double precision;
begin
  if s is null or k is null or s <= 0 or k <= 0 then return null; end if;
  if t is null or t <= 0 or sig is null or sig <= 0 then
    return greatest(0, case when is_call then s - k else k - s end);
  end if;
  d1 := (ln(s / k) + (r + sig * sig / 2.0) * t) / (sig * sqrt(t));
  d2 := d1 - sig * sqrt(t);
  if is_call then return s * public.pm_ncdf(d1) - k * exp(-r * t) * public.pm_ncdf(d2);
  else            return k * exp(-r * t) * public.pm_ncdf(-d2) - s * public.pm_ncdf(-d1); end if;
end $fn$;

create or replace function public.pm_bs_delta(s double precision, k double precision, t double precision,
                                              r double precision, sig double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare d1 double precision;
begin
  if s is null or k is null or s <= 0 or k <= 0 then return null; end if;
  if t is null or t <= 0 or sig is null or sig <= 0 then
    if is_call then return case when s > k then 1 else 0 end;
    else            return case when s < k then -1 else 0 end; end if;
  end if;
  d1 := (ln(s / k) + (r + sig * sig / 2.0) * t) / (sig * sqrt(t));
  if is_call then return public.pm_ncdf(d1); else return public.pm_ncdf(d1) - 1.0; end if;
end $fn$;

create or replace function public.pm_bs_theta_day(s double precision, k double precision, t double precision,
                                                  r double precision, sig double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare d1 double precision; d2 double precision; th double precision;
begin
  if s is null or k is null or s <= 0 or k <= 0 or t is null or t <= 0 or sig is null or sig <= 0 then
    return null;
  end if;
  d1 := (ln(s / k) + (r + sig * sig / 2.0) * t) / (sig * sqrt(t));
  d2 := d1 - sig * sqrt(t);
  if is_call then
    th := -s * public.pm_npdf(d1) * sig / (2.0 * sqrt(t)) - r * k * exp(-r * t) * public.pm_ncdf(d2);
  else
    th := -s * public.pm_npdf(d1) * sig / (2.0 * sqrt(t)) + r * k * exp(-r * t) * public.pm_ncdf(-d2);
  end if;
  return th / 365.0;
end $fn$;

create or replace function public.pm_solve_iv(s double precision, k double precision, t double precision,
                                              r double precision, px double precision, is_call boolean)
returns double precision language plpgsql immutable as $fn$
declare lo double precision := 0.001; hi double precision := 5.0; mid double precision;
        intrinsic double precision; i integer;
begin
  if s is null or k is null or px is null or t is null or s <= 0 or k <= 0 or t <= 0 or px <= 0 then
    return null;
  end if;
  intrinsic := greatest(0, case when is_call then s - k * exp(-r * t) else k * exp(-r * t) - s end);
  if px <= intrinsic + 1e-9 then return null; end if;
  if public.pm_bs(s, k, t, r, hi, is_call) < px then return null; end if;
  for i in 1..80 loop
    mid := (lo + hi) / 2.0;
    if public.pm_bs(s, k, t, r, mid, is_call) < px then lo := mid; else hi := mid; end if;
  end loop;
  return (lo + hi) / 2.0;
end $fn$;

create or replace function public.refresh_warrant_info()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; payload jsonb;
begin
  perform set_config('statement_timeout', '300s', true);
  begin
    payload := public.pm_fetch('https://openapi.twse.com.tw/v1/opendata/t187ap37_L')::jsonb;
    insert into public.warrant_info (code, name, cp, underlying, underlying_name,
                                     strike, ratio, last_trade_date, category, updated_at)
    select upper(btrim(e ->> '權證代號')),
           btrim(e ->> '權證簡稱'),
           case when (e ->> '權證類型') like '%購%' then 'call' else 'put' end,
           null,
           btrim(e ->> '標的證券/指數'),
           public.pm_num(e ->> '最新履約價格(元)/履約指數'),
           public.pm_num(e ->> '最新標的履約配發數量(每仟單位權證)') / 1000.0,
           public.pm_roc_date(e ->> '最後交易日'),
           btrim(e ->> '類別'),
           now()
    from jsonb_array_elements(payload) e
    where btrim(e ->> '權證代號') <> ''
      and public.pm_num(e ->> '最新履約價格(元)/履約指數') > 0
    on conflict (code) do update
      set name = excluded.name, cp = excluded.cp, underlying_name = excluded.underlying_name,
          strike = excluded.strike, ratio = excluded.ratio,
          last_trade_date = excluded.last_trade_date, category = excluded.category, updated_at = now();
    get diagnostics n = row_count;
    perform public.pm_log('twse_warrant_info', n, true, null);
  exception when others then
    perform public.pm_log('twse_warrant_info', 0, false, sqlerrm);
  end;
  return n;
end $fn$;

create or replace function public.refresh_warrant_prices(p_kind text default null)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; total integer := 0; payload jsonb; tbl jsonb;
        d date; i integer; kind text; have date; kinds text[]; did boolean := false;
begin
  perform set_config('statement_timeout', '300s', true);
  d := (now() at time zone 'Asia/Taipei')::date;
  kinds := case when p_kind is null then array['0999', '0999P'] else array[p_kind] end;

  foreach kind in array kinds loop
    select max(as_of) into have from public.market_prices
     where market = 'war' and src = 'twse_warrant_' || kind;
    begin
      for i in 0..8 loop
        exit when have is not null and have >= (d - i);
        begin
          payload := public.pm_fetch(
            'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date='
            || to_char(d - i, 'YYYYMMDD') || '&type=' || kind || '&response=json')::jsonb;
        exception when others then payload := null; end;

        if payload is not null and payload ->> 'stat' = 'OK' then
          select t into tbl from jsonb_array_elements(payload -> 'tables') t
          where jsonb_array_length(coalesce(t -> 'data', '[]'::jsonb)) > 0 limit 1;

          if tbl is not null then
            insert into public.market_prices (market, symbol, name, price, as_of, src, updated_at)
            select 'war', upper(btrim(r ->> 1)), btrim(r ->> 2),
                   coalesce(public.pm_num(r ->> 9),
                            (public.pm_num(r ->> 12) + public.pm_num(r ->> 14)) / 2.0,
                            public.pm_num(r ->> 12)),
                   d - i, 'twse_warrant_' || kind, now()
            from jsonb_array_elements(tbl -> 'data') r
            where btrim(r ->> 1) ~ '^[0-9A-Z]{6}$'
              and coalesce(public.pm_num(r ->> 9),
                           (public.pm_num(r ->> 12) + public.pm_num(r ->> 14)) / 2.0,
                           public.pm_num(r ->> 12)) > 0
            on conflict (market, symbol) do update
              set price = excluded.price, name = coalesce(excluded.name, market_prices.name),
                  as_of = excluded.as_of, src = excluded.src, updated_at = now();
            get diagnostics n = row_count; total := total + n;

            update public.warrant_info wi
               set underlying = z.ul
              from (select upper(btrim(r ->> 1)) as code, btrim(r ->> 17) as ul
                    from jsonb_array_elements(tbl -> 'data') r
                    where btrim(r ->> 17) ~ '^[0-9A-Z]{4,6}$') z
             where wi.code = z.code and wi.underlying is distinct from z.ul;

            perform public.pm_log('twse_warrant_' || kind || ' ' || to_char(d - i, 'YYYY-MM-DD'), n, true, null);
            did := true;
            exit;
          end if;
        end if;
      end loop;
    exception when others then
      perform public.pm_log('twse_warrant_' || kind, 0, false, sqlerrm);
    end;
  end loop;

  if did then
    delete from public.market_prices mp
     where mp.market = 'war'
       and mp.as_of < (now() at time zone 'Asia/Taipei')::date - 30
       and not exists (select 1 from public.warrants w
                        where upper(btrim(w.code)) = mp.symbol);
  end if;

  if not did then
    perform public.pm_log('twse_warrant(略過，已有 ' || coalesce(have::text, '無') || ')', 0, true, null);
  end if;
  return total;
end $fn$;

create table if not exists public.price_history (
  market  text not null,
  symbol  text not null,
  as_of   date not null,
  close   numeric not null,
  name    text,
  primary key (market, symbol, as_of)
);
alter table public.price_history enable row level security;
drop policy if exists "read history" on public.price_history;
create policy "read history" on public.price_history for select to authenticated using (true);
create index if not exists price_history_sym_idx on public.price_history(symbol, as_of);

create or replace function public.fetch_history_day(p_date date)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; total integer := 0; payload jsonb; tbl jsonb;
begin
  perform set_config('statement_timeout', '120s', true);

  begin
    payload := public.pm_fetch(
      'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date='
      || to_char(p_date, 'YYYYMMDD') || '&type=ALLBUT0999&response=json')::jsonb;
    if payload ->> 'stat' = 'OK' then
      select t into tbl from jsonb_array_elements(payload -> 'tables') t
      where t ->> 'title' like '%每日收盤行情%' limit 1;
      if tbl is not null then
        insert into public.price_history (market, symbol, as_of, close, name)
        select 'tw', upper(btrim(r ->> 0)), p_date, public.pm_num(r ->> 8), btrim(r ->> 1)
        from jsonb_array_elements(tbl -> 'data') r
        where btrim(r ->> 0) ~ '^[0-9]{4,6}[A-Z]?$' and public.pm_num(r ->> 8) > 0
        on conflict (market, symbol, as_of) do update set close = excluded.close;
        get diagnostics n = row_count; total := total + n;
      end if;
    end if;
  exception when others then
    perform public.pm_log('hist_twse ' || p_date, 0, false, sqlerrm);
  end;


  perform public.pm_log('hist ' || p_date, total, total > 0, null);
  return total;
end $fn$;

create or replace function public.snapshot_month_end()
returns integer language plpgsql security definer set search_path = public as $fn$
declare d date; n integer;
begin
  select max(as_of) into d from public.market_prices where market = 'tw';
  if d is null then return 0; end if;

  delete from public.price_history
   where as_of >= date_trunc('month', d)::date and as_of <= d
     and as_of <> d;

  insert into public.price_history (market, symbol, as_of, close, name)
  select 'tw', symbol, d, price, name
  from public.market_prices where market = 'tw' and price > 0
  on conflict (market, symbol, as_of) do update
    set close = excluded.close, name = coalesce(excluded.name, price_history.name);
  get diagnostics n = row_count;
  return n;
end $fn$;

create table if not exists public.themes (
  theme  text not null,
  symbol text not null,
  note   text,
  sort   integer default 0,
  primary key (theme, symbol)
);
alter table public.themes enable row level security;
drop policy if exists "read themes" on public.themes;
create policy "read themes" on public.themes for select to authenticated using (true);

create table if not exists public.revenue (
  symbol     text not null,
  ym         text not null,
  name       text,
  industry   text,
  amount     numeric not null,
  updated_at timestamptz not null default now(),
  primary key (symbol, ym)
);
alter table public.revenue enable row level security;
drop policy if exists "read revenue" on public.revenue;
create policy "read revenue" on public.revenue for select to authenticated using (true);
create index if not exists revenue_ym_idx on public.revenue(ym);

create or replace function public.pm_ym_add(p_ym text, p_months integer)
returns text language sql immutable as $fn$
  select to_char(
    (to_date(((substr(p_ym,1,3))::int + 1911)::text || right(p_ym,2) || '01','YYYYMMDD')
     + (p_months || ' months')::interval), 'YYYYMM')::text
$fn$;

create or replace function public.pm_ym_roc(p_ad text)
returns text language sql immutable as $fn$
  select ((substr(p_ad,1,4))::int - 1911)::text || substr(p_ad,5,2)
$fn$;

create or replace function public.refresh_revenue()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; total integer := 0; payload jsonb; src text;
begin
  perform set_config('statement_timeout', '180s', true);
  foreach src in array array[
    'https://openapi.twse.com.tw/v1/opendata/t187ap05_L',
    'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O'
  ] loop
    begin
      payload := public.pm_fetch(src)::jsonb;
      insert into public.revenue (symbol, ym, name, industry, amount, updated_at)
      select upper(btrim(e ->> '公司代號')), btrim(e ->> '資料年月'),
             btrim(e ->> '公司名稱'), btrim(e ->> '產業別'),
             public.pm_num(e ->> '營業收入-當月營收'), now()
      from jsonb_array_elements(payload) e
      where btrim(e ->> '公司代號') ~ '^[0-9]{4,6}[A-Z]?$'
        and public.pm_num(e ->> '營業收入-當月營收') is not null
      on conflict (symbol, ym) do update
        set amount = excluded.amount, name = excluded.name,
            industry = excluded.industry, updated_at = now();
      get diagnostics n = row_count; total := total + n;

      insert into public.revenue (symbol, ym, name, industry, amount, updated_at)
      select upper(btrim(e ->> '公司代號')),
             public.pm_ym_roc(public.pm_ym_add(btrim(e ->> '資料年月'), -1)),
             btrim(e ->> '公司名稱'), btrim(e ->> '產業別'),
             public.pm_num(e ->> '營業收入-上月營收'), now()
      from jsonb_array_elements(payload) e
      where btrim(e ->> '公司代號') ~ '^[0-9]{4,6}[A-Z]?$'
        and public.pm_num(e ->> '營業收入-上月營收') > 0
      on conflict (symbol, ym) do nothing;

      insert into public.revenue (symbol, ym, name, industry, amount, updated_at)
      select upper(btrim(e ->> '公司代號')),
             public.pm_ym_roc(public.pm_ym_add(btrim(e ->> '資料年月'), -12)),
             btrim(e ->> '公司名稱'), btrim(e ->> '產業別'),
             public.pm_num(e ->> '營業收入-去年當月營收'), now()
      from jsonb_array_elements(payload) e
      where btrim(e ->> '公司代號') ~ '^[0-9]{4,6}[A-Z]?$'
        and public.pm_num(e ->> '營業收入-去年當月營收') > 0
      on conflict (symbol, ym) do nothing;

      perform public.pm_log('revenue ' || right(src, 12), n, true, null);
    exception when others then
      perform public.pm_log('revenue ' || right(src, 12), 0, false, sqlerrm);
    end;
  end loop;
  return total;
end $fn$;

create or replace function public.theme_trend(p_months integer default 12)
returns table (theme text, ym text, amount numeric, yoy numeric, members integer)
language sql stable security definer set search_path = public as $fn$
  with agg as (
    select t.theme, r.ym,
           sum(r.amount) as amount,
           count(r.symbol)::int as members
    from public.themes t
    join public.revenue r on r.symbol = t.symbol
    group by t.theme, r.ym
  ),
  ranked as (
    select a.*, dense_rank() over (partition by a.theme order by a.ym desc) as rk
    from agg a
  )
  select a.theme, a.ym, a.amount,
         case when b.amount > 0 then a.amount / b.amount - 1 end as yoy,
         a.members
  from ranked a
  left join agg b on b.theme = a.theme
                 and b.ym = public.pm_ym_roc(public.pm_ym_add(a.ym, -12))
  where a.rk <= p_months
  order by a.theme, a.ym;
$fn$;

create or replace function public.theme_members(p_ym text default null)
returns table (theme text, symbol text, name text, ym text,
               amount numeric, last_year numeric, yoy numeric, pe numeric,
               fy1 smallint, eps1 numeric, pe1 numeric, an1 smallint,
               fy2 smallint, eps2 numeric, pe2 numeric,
               ratio numeric, vol numeric, cagr numeric)
language sql stable security definer set search_path = public as $fn$
  with target as (
    select coalesce(p_ym, (select max(ym) from public.revenue)) as ym
  ),
  er as (select * from public.eps_resolved()),
  yr as (
    select er.symbol, min(er.fy) as fy1 from er
    where er.fy >= extract(year from current_date)::int and er.eps is not null
    group by er.symbol
  ),
  ep as (
    select y.symbol, y.fy1,
           max(e1.eps) as eps1, max(e1.analysts) as an1,
           max(e2.eps) as eps2
    from yr y
    left join er e1 on e1.symbol = y.symbol and e1.fy = y.fy1
    left join er e2 on e2.symbol = y.symbol and e2.fy = y.fy1 + 1
    group by y.symbol, y.fy1
  )
  select t.theme, t.symbol, r.name, r.ym, r.amount, ly.amount,
         case when ly.amount > 0 then r.amount / ly.amount - 1 end,
         v.pe,
         ep.fy1::smallint, ep.eps1,
         case when ep.eps1 > 0 and mp.price > 0 then round(mp.price / ep.eps1, 1) end,
         ep.an1::smallint,
         (ep.fy1 + 1)::smallint, ep.eps2,
         case when ep.eps2 > 0 and mp.price > 0 then round(mp.price / ep.eps2, 1) end,
         k.ratio, k.vol, k.cagr
  from public.themes t
  cross join target g
  join public.revenue r on r.symbol = t.symbol and r.ym = g.ym
  left join public.revenue ly on ly.symbol = t.symbol
        and ly.ym = public.pm_ym_roc(public.pm_ym_add(g.ym, -12))
  left join public.valuation v on v.symbol = t.symbol
  left join public.market_prices mp on mp.market = 'tw' and mp.symbol = t.symbol
  left join ep on ep.symbol = t.symbol
  left join public.risk_stats k on k.symbol = t.symbol
  order by t.theme, t.sort, coalesce(r.amount, 0) desc;
$fn$;

grant execute on function public.theme_trend(integer) to authenticated;
grant execute on function public.theme_members(text) to authenticated;

create or replace function public.sync_positions(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public as $$
declare
  n integer := 0; c integer;
  v_spot       numeric;
  v_spot_as_of date;
begin
  select round(k.last::numeric, 2), k.as_of into v_spot, v_spot_as_of
    from public.risk_stats k where k.symbol = 'TAIEX';

  update public.stocks s
     set price = mp.price,
         name  = coalesce(nullif(btrim(s.name), ''), mp.name)
    from public.market_prices mp
   where mp.market = 'tw' and mp.symbol = upper(btrim(s.symbol))
     and (p_user is null or s.user_id = p_user)
     and mp.updated_at >= s.created_at
     and (s.price is distinct from mp.price
          or (nullif(btrim(s.name), '') is null and mp.name is not null));
  get diagnostics c = row_count; n := n + c;

  update public.us_stocks u
     set price_usd = mp.price,
         name      = coalesce(nullif(btrim(u.name), ''), mp.name)
    from public.market_prices mp
   where mp.market = 'us' and mp.symbol = upper(btrim(u.symbol))
     and (p_user is null or u.user_id = p_user)
     and mp.updated_at >= u.created_at
     and (u.price_usd is distinct from mp.price
          or (nullif(btrim(u.name), '') is null and mp.name is not null));
  get diagnostics c = row_count; n := n + c;

  update public.futures f
     set price = v.px, price_src = v.src
    from (
      select f2.id,
             case when v_fresh then fx.price else v_spot end as px,
             case when v_fresh then 'taifex'  else 'spot'  end as src
        from public.futures f2
        left join public.market_prices fx
               on fx.market = 'fut' and fx.symbol = upper(btrim(f2.symbol)),
             lateral (select fx.as_of is not null
                        and (v_spot_as_of is null or fx.as_of >= v_spot_as_of) as v_fresh) g
       where f2.kind = 'index'
         and (p_user is null or f2.user_id = p_user)
    ) v
   where f.id = v.id and v.px is not null
     and (f.price is distinct from v.px or f.price_src is distinct from v.src);
  get diagnostics c = row_count; n := n + c;

  update public.futures f
     set price = mp.price, price_src = 'tw'
    from public.market_prices mp
   where f.kind = 'stock' and mp.market = 'tw' and mp.symbol = upper(btrim(f.symbol))
     and (p_user is null or f.user_id = p_user)
     and mp.updated_at >= f.created_at
     and (f.price is distinct from mp.price or f.price_src is distinct from 'tw');
  get diagnostics c = row_count; n := n + c;

  with px as (
    select o.id,
           mp.price as prem,
           fw.price as fwd,
           public.pm_solve_x(fw.price::float8, o.strike::float8, mp.price::float8, o.cp = 'call') as x
    from public.options o
    join public.market_prices mp
      on mp.market = 'opt' and mp.symbol = public.pm_optkey(o.expiry, o.strike, o.cp)
    join public.market_prices fw
      on fw.market = 'opt' and fw.symbol = 'FWD|' || btrim(o.expiry)
    where (p_user is null or o.user_id = p_user)
  )
  update public.options o
     set price     = px.prem,
         forward   = px.fwd,
         iv_sqrt_t = px.x,
         delta     = public.pm_delta(px.fwd::float8, o.strike::float8, px.x, o.cp = 'call')
    from px
   where px.id = o.id
     and (o.price is distinct from px.prem
          or o.forward is distinct from px.fwd
          or o.delta is null);
  get diagnostics c = row_count; n := n + c;

  with w as (
    select wr.id,
           coalesce(wi.name, wr.name) as name,
           coalesce(wi.cp, wr.cp) as cp,
           coalesce(wi.underlying, wr.underlying) as underlying,
           coalesce(wi.underlying_name, wr.underlying_name) as underlying_name,
           coalesce(wi.strike, wr.strike) as strike,
           coalesce(wi.ratio, wr.ratio) as ratio,
           coalesce(wi.last_trade_date, wr.last_trade_date) as last_trade_date,
           coalesce(wi.category, wr.category) as category,
           mp.price as px, ul.price as ulpx,
           greatest((coalesce(wi.last_trade_date, wr.last_trade_date)
                     - (now() at time zone 'Asia/Taipei')::date)::double precision / 365.0, 0) as tt
    from public.warrants wr
    left join public.warrant_info wi on wi.code = upper(btrim(wr.code))
    left join public.market_prices mp on mp.market = 'war' and mp.symbol = upper(btrim(wr.code))
    left join public.market_prices ul on ul.market = 'tw'
      and ul.symbol = upper(btrim(coalesce(wi.underlying, wr.underlying)))
    where (p_user is null or wr.user_id = p_user)
  ), calc as (
    select w.*,
           public.pm_solve_iv(w.ulpx::double precision, w.strike::double precision, w.tt, 0.015,
                              (w.px / nullif(w.ratio, 0))::double precision, w.cp = 'call') as iv_calc
    from w
  ), greeks as (
    select c.*,
           public.pm_bs_delta(c.ulpx::double precision, c.strike::double precision, c.tt, 0.015,
                              c.iv_calc, c.cp = 'call') as delta_calc,
           public.pm_bs_theta_day(c.ulpx::double precision, c.strike::double precision, c.tt, 0.015,
                                  c.iv_calc, c.cp = 'call') as theta_calc
    from calc c
  )
  update public.warrants wr
     set name             = coalesce(f.name, wr.name),
         cp               = coalesce(f.cp, wr.cp),
         underlying       = coalesce(f.underlying, wr.underlying),
         underlying_name  = coalesce(f.underlying_name, wr.underlying_name),
         strike           = coalesce(f.strike, wr.strike),
         ratio            = coalesce(f.ratio, wr.ratio),
         last_trade_date  = coalesce(f.last_trade_date, wr.last_trade_date),
         category         = coalesce(f.category, wr.category),
         price            = coalesce(f.px, wr.price),
         underlying_price = f.ulpx,
         iv               = f.iv_calc,
         delta            = f.delta_calc,
         theta_day        = f.theta_calc * f.ratio,
         gearing          = case when f.px > 0 and f.delta_calc is not null
                                 then (f.ulpx * f.ratio / f.px) * f.delta_calc end
    from greeks f
   where f.id = wr.id
     and (wr.price is distinct from coalesce(f.px, wr.price)
          or wr.underlying_price is distinct from f.ulpx
          or wr.iv is distinct from f.iv_calc
          or wr.delta is null
          or wr.strike is distinct from f.strike);
  get diagnostics c = row_count; n := n + c;

  insert into public.warrant_iv_history (code, as_of, iv, price, underlying_price)
  select upper(btrim(wr.code)), mp.as_of, wr.iv, wr.price, wr.underlying_price
  from public.warrants wr
  join public.market_prices mp on mp.market = 'war' and mp.symbol = upper(btrim(wr.code))
  where wr.iv is not null and mp.as_of is not null
    and (p_user is null or wr.user_id = p_user)
  on conflict (code, as_of) do update
    set iv = excluded.iv, price = excluded.price, underlying_price = excluded.underlying_price;

  update public.settings st
     set usd_twd = mp.price
    from public.market_prices mp
   where mp.market = 'fx' and mp.symbol = 'USDTWD'
     and (p_user is null or st.user_id = p_user)
     and st.usd_twd is distinct from mp.price;
  get diagnostics c = row_count; n := n + c;

  return n;
end $$;

create or replace function public.pm_us_leverage(p_lev numeric, p_name text)
returns numeric language plpgsql immutable as $fn$
declare nm text := coalesce(p_name, ''); m text[]; x numeric;
begin
  if p_lev is not null then return p_lev; end if;
  if nm = '' then return 1; end if;
  if nm ~* 'ultra\s*pro\s*short' then return -3; end if;
  if nm ~* 'ultra\s*short' then return -2; end if;
  if nm ~* 'ultra\s*pro' then return 3; end if;
  m := regexp_match(nm, '(?:^|[\s(-])(\d(?:\.\d)?)\s*[xX]\y');
  if m is not null then
    x := m[1]::numeric;
    if x <= 0 then return 1; end if;
    return case when nm ~* '\y(bear|short|inverse)\y' then -x else x end;
  end if;
  if nm ~* '\yultra\y' then return 2; end if;
  return 1;
end $fn$;

create or replace function public.auto_snapshot()
returns integer language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  with u as (select id from auth.users),
  s as (
    select u.id as user_id,
           coalesce((select sum(x.shares * x.price) from public.stocks x where x.user_id = u.id), 0) as stock_value,
           coalesce((select sum(x.shares * x.price_usd) from public.us_stocks x where x.user_id = u.id), 0) as us_usd,
           coalesce((select sum(x.shares * x.price_usd * abs(public.pm_us_leverage(x.leverage, x.name)))
                     from public.us_stocks x where x.user_id = u.id), 0) as us_expo_usd,
           coalesce((select sum(x.lots * x.price * x.size) from public.futures x where x.user_id = u.id), 0) as fut_notional,
           coalesce((select sum(x.lots * x.price * x.size * case when x.side = 'short' then -1 else 1 end)
                     from public.options x where x.user_id = u.id), 0) as opt_value,
           coalesce((select sum(case when x.side = 'short'
                                     then abs(x.lots * coalesce(x.delta, 0) * coalesce(x.forward, 0) * x.size)
                                     else      x.lots * coalesce(x.delta, 0) * coalesce(x.forward, 0) * x.size
                                end)
                     from public.options x where x.user_id = u.id), 0) as opt_exposure,
           coalesce((select sum(x.lots * 1000 * x.price)
                     from public.warrants x where x.user_id = u.id), 0) as war_value,
           coalesce((select sum(abs(x.lots * 1000 * coalesce(x.ratio, 0)
                        * coalesce(x.delta_override, x.delta, 0) * coalesce(x.underlying_price, 0)))
                     from public.warrants x where x.user_id = u.id), 0) as war_exposure,
           coalesce((select st.usd_twd from public.settings st where st.user_id = u.id), 32) as rate,
           coalesce((select st.target_amount from public.settings st where st.user_id = u.id), 0) as target
    from u
  ),
  b as (
    select s.*,
      coalesce((select sum(x.amount * case when x.currency = 'USD' then s.rate else 1 end)
                from public.balances x where x.user_id = s.user_id and x.kind = 'cash'), 0) as cash,
      coalesce((select sum(x.amount * case when x.currency = 'USD' then s.rate else 1 end)
                from public.balances x where x.user_id = s.user_id and x.kind = 'futures_equity'), 0) as fut_equity,
      coalesce((select sum(x.amount * case when x.currency = 'USD' then s.rate else 1 end)
                from public.balances x where x.user_id = s.user_id and x.kind = 'liability'), 0) as liab
    from s
  ),
  f as (
    select b.*,
           b.us_usd * b.rate as us_value,
           b.us_expo_usd * b.rate as us_exposure,
           b.stock_value + b.us_usd * b.rate + b.fut_equity + b.cash + b.opt_value + b.war_value as total_assets
    from b
  ),
  g as (
    select f.*, f.total_assets - f.liab as net_assets,
           f.stock_value + f.us_exposure + f.fut_notional + f.opt_exposure + f.war_exposure as exposure
    from f
  )
  insert into public.snapshots (
    user_id, snap_date, price_as_of, total_assets, liabilities, net_assets, stock_value, us_value,
    futures_margin, futures_notional, cash, option_value, option_exposure,
    warrant_value, warrant_exposure, leverage_asset, leverage_exposure, target_amount, note)
  select user_id, (now() at time zone 'Asia/Taipei')::date,
         (select max(as_of) from public.market_prices where market = 'tw'),
         round(total_assets, 2), round(liab, 2), round(net_assets, 2), round(stock_value, 2), round(us_value, 2),
         round(fut_equity, 2), round(fut_notional, 2), round(cash, 2),
         round(opt_value, 2), round(opt_exposure, 2),
         round(war_value, 2), round(war_exposure, 2),
         case when net_assets > 0 then round(total_assets / net_assets, 4) end,
         case when total_assets > 0 then round(exposure / total_assets, 4) end,
         round(target, 2), 'auto'
  from g
  where total_assets <> 0 or liab <> 0
  on conflict (user_id, snap_date) do update
    set price_as_of = excluded.price_as_of,
        total_assets = excluded.total_assets, liabilities = excluded.liabilities,
        net_assets = excluded.net_assets, stock_value = excluded.stock_value,
        us_value = excluded.us_value, futures_margin = excluded.futures_margin,
        futures_notional = excluded.futures_notional, cash = excluded.cash,
        option_value = excluded.option_value, option_exposure = excluded.option_exposure,
        warrant_value = excluded.warrant_value, warrant_exposure = excluded.warrant_exposure,
        leverage_asset = excluded.leverage_asset, leverage_exposure = excluded.leverage_exposure,
        target_amount = excluded.target_amount
    where public.snapshots.note = 'auto';

  get diagnostics n = row_count;
  perform public.pm_log('auto_snapshot', n, true, null);
  return n;
end $$;

create or replace function public.update_all_prices(p_include_us boolean default true)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_tw_prices();
  perform public.refresh_futures_prices();
  perform public.refresh_option_prices();
  if (select coalesce(max(updated_at), '2000-01-01'::timestamptz) from public.warrant_info)
       < now() - interval '2 days'
     or exists (select 1 from public.warrants w
                left join public.warrant_info wi on wi.code = upper(btrim(w.code))
                where wi.code is null or w.ratio is null) then
    perform public.refresh_warrant_info();
  end if;
  perform public.refresh_warrant_prices();
  perform public.refresh_fx();
  if p_include_us then perform public.refresh_us_prices(); end if;
  perform public.refresh_valuation();
  perform public.refresh_alerts();
  perform public.refresh_revenue();
  perform public.refresh_financials();
  perform public.refresh_estimates(400);
  perform public.refresh_risk_stats(400);
  perform public.refresh_us_stats(200);
  perform public.sync_positions(null);
  perform public.snapshot_month_end();
  perform public.auto_snapshot();
  delete from public.price_runs where ran_at < now() - interval '60 days';
end $$;


create or replace function public.update_quotes()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_tw_prices();
  perform public.refresh_futures_prices();
  perform public.refresh_option_prices();
  perform public.refresh_warrant_prices();
  perform public.refresh_fx();
  perform public.sync_positions(null);
  perform public.refresh_trade_range();
  perform public.auto_snapshot();
end $$;

create or replace function public.update_fundamentals()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_valuation();
  perform public.refresh_revenue();
  perform public.refresh_financials();
  perform public.refresh_alerts();
end $$;

create or replace function public.update_estimates()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_estimates(120);
end $$;

create or replace function public.update_risk()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_risk_stats(600);
end $$;

create or replace function public.update_profiles()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_company_profiles(40);
end $$;

create or replace function public.update_us_extra()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_us_est(120);
  perform public.refresh_us_profiles(120);
end $$;

create or replace function public.update_us_risk()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_us_risk(600);
end $$;

create or replace function public.update_us()
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.refresh_us_prices();
  perform public.refresh_us_stats(60);
end $$;

create or replace function public.update_housekeeping()
returns void language plpgsql security definer set search_path = public as $$
begin
  if (select coalesce(max(updated_at), '2000-01-01'::timestamptz) from public.warrant_info)
       < now() - interval '2 days'
     or exists (select 1 from public.warrants w
                left join public.warrant_info wi on wi.code = upper(btrim(w.code))
                where wi.code is null or w.ratio is null) then
    perform public.refresh_warrant_info();
  end if;
  perform public.refresh_universe_tw();
  perform public.refresh_universe_us(20000000);
  perform public.snapshot_month_end();
  perform public.auto_snapshot();
  delete from public.price_runs where ran_at < now() - interval '60 days';
end $$;

create or replace function public.refresh_market(p_kind text)
returns json language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; t0 timestamptz := clock_timestamp();
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;

  case p_kind
    when 'tw'  then n := public.refresh_tw_prices();
    when 'fut' then n := public.refresh_futures_prices();
    when 'opt' then n := public.refresh_option_prices();
    when 'war'  then n := public.refresh_warrant_prices('0999');
    when 'warp' then n := public.refresh_warrant_prices('0999P');
    when 'fx'  then n := coalesce((public.refresh_fx() is not null)::int, 0);
    when 'us'  then n := public.refresh_us_prices();
    when 'val' then n := public.refresh_valuation();
    when 'alert' then n := public.refresh_alerts();
    when 'rev' then n := public.refresh_revenue();
    when 'fin' then n := public.refresh_financials();
    when 'est' then n := public.refresh_estimates(12);
    when 'risk' then n := public.refresh_risk_stats(120);
    when 'usrisk' then n := public.refresh_us_risk(120);
    when 'prof' then n := public.refresh_company_profiles(8);
    when 'usest' then n := public.refresh_us_est(30);
    when 'usprof' then n := public.refresh_us_profiles(30);
    when 'usx' then n := public.refresh_us_stats(8);
    when 'sync' then n := public.sync_positions(auth.uid());
    else raise exception 'unknown market %', p_kind;
  end case;

  return json_build_object(
    'kind', p_kind, 'rows', n,
    'ms', round(extract(epoch from clock_timestamp() - t0) * 1000),
    'as_of', (select max(as_of) from public.market_prices
              where market = case p_kind when 'tw' then 'tw' when 'fut' then 'fut'
                                         when 'opt' then 'opt'
                                         when 'war' then 'war' when 'warp' then 'war'
                                         when 'fx' then 'fx' when 'us' then 'us' else 'tw' end));
end $fn$;

revoke all on function public.refresh_market(text) from public, anon;
grant execute on function public.refresh_market(text) to authenticated;

create or replace function public.refresh_prices(p_force boolean default false)
returns json language plpgsql security definer set search_path = public as $fn$
declare changed integer;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  changed := public.sync_positions(auth.uid());
  return json_build_object(
    'fetched', false,
    'changed', changed,
    'as_of', (select max(as_of) from public.market_prices where market = 'tw'),
    'updated_at', (select max(updated_at) from public.market_prices));
end $fn$;

revoke all on function public.refresh_prices(boolean) from public, anon;
grant execute on function public.refresh_prices(boolean) to authenticated;
revoke all on function public.update_all_prices(boolean) from public, anon, authenticated;
revoke all on function public.sync_positions(uuid) from public, anon, authenticated;
revoke all on function public.auto_snapshot() from public, anon, authenticated;
revoke all on function public.pm_us_leverage(numeric, text) from public, anon, authenticated;

do $$
begin
  perform cron.unschedule(jobname) from cron.job
   where jobname in ('asset-prices-tw', 'asset-prices-tw2', 'asset-prices-tw3',
                     'asset-prices-tw4', 'asset-prices-us',
                     'am-quotes-1', 'am-quotes-2', 'am-quotes-3', 'am-quotes-4', 'am-quotes-5',
                     'am-quotes-1b', 'am-quotes-1c',
                     'am-fundamentals', 'am-estimates', 'am-risk', 'am-us', 'am-housekeeping',
                     'am-risk-2', 'am-risk-3', 'am-risk-4',
                     'am-usrisk', 'am-usrisk-2', 'am-usrisk-3', 'am-usrisk-4',
                     'am-profiles', 'am-profiles-2', 'am-profiles-3', 'am-profiles-4',
                     'am-usextra', 'am-usextra-2', 'am-usextra-3');

  perform cron.schedule('am-quotes-1', '35 6 * * 1-5',  $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-1b', '5 7 * * 1-5',  $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-1c', '35 7 * * 1-5', $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-2', '5 8 * * 1-5',   $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-3', '5 10 * * 1-5',  $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-4', '5 11 * * 1-5',  $c$select public.update_quotes()$c$);
  perform cron.schedule('am-quotes-5', '5 13 * * 1-5',  $c$select public.update_quotes()$c$);

  perform cron.schedule('am-fundamentals', '20 8 * * 1-5', $c$select public.update_fundamentals()$c$);
  perform cron.schedule('am-estimates',    '40 8 * * 1-5', $c$select public.update_estimates()$c$);
  perform cron.schedule('am-risk',    '0 9 * * *',  $c$select public.update_risk()$c$);
  perform cron.schedule('am-risk-2',  '0 15 * * *', $c$select public.update_risk()$c$);
  perform cron.schedule('am-risk-3',  '0 17 * * *', $c$select public.update_risk()$c$);
  perform cron.schedule('am-risk-4',  '0 19 * * *', $c$select public.update_risk()$c$);
  perform cron.schedule('am-usrisk',   '0 23 * * *', $c$select public.update_us_risk()$c$);
  perform cron.schedule('am-usrisk-2', '0 1 * * *',  $c$select public.update_us_risk()$c$);
  perform cron.schedule('am-usrisk-3', '0 3 * * *',  $c$select public.update_us_risk()$c$);
  perform cron.schedule('am-usrisk-4', '0 5 * * *',  $c$select public.update_us_risk()$c$);

  perform cron.schedule('am-usextra',   '30 23 * * *', $c$select public.update_us_extra()$c$);
  perform cron.schedule('am-usextra-2', '30 2 * * *',  $c$select public.update_us_extra()$c$);
  perform cron.schedule('am-usextra-3', '30 4 * * *',  $c$select public.update_us_extra()$c$);

  perform cron.schedule('am-profiles',   '30 9 * * *',  $c$select public.update_profiles()$c$);
  perform cron.schedule('am-profiles-2', '30 15 * * *', $c$select public.update_profiles()$c$);
  perform cron.schedule('am-profiles-3', '30 17 * * *', $c$select public.update_profiles()$c$);
  perform cron.schedule('am-profiles-4', '30 19 * * *', $c$select public.update_profiles()$c$);

  perform cron.schedule('am-us',           '5 22 * * 1-5', $c$select public.update_us()$c$);
  perform cron.schedule('am-housekeeping', '40 22 * * 1-5', $c$select public.update_housekeeping()$c$);
end $$;

create or replace function public.sync_my_positions()
returns integer language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  return public.sync_positions(auth.uid());
end $$;

revoke all on function public.sync_my_positions() from public, anon;
grant execute on function public.sync_my_positions() to authenticated;

create or replace view public.price_status
with (security_invoker = true) as
select market,
       max(as_of)      as as_of,
       max(updated_at) as updated_at,
       count(*)        as symbols
from public.market_prices
group by market;

grant select on public.price_status to authenticated;
