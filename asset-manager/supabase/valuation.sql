create table if not exists public.valuation (
  symbol     text primary key,
  name       text,
  pe         numeric,
  pb         numeric,
  dy         numeric,
  as_of      date,
  src        text,
  updated_at timestamptz not null default now()
);
alter table public.valuation enable row level security;
drop policy if exists "read valuation" on public.valuation;
create policy "read valuation" on public.valuation for select to authenticated using (true);

create or replace function public.refresh_valuation()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; total integer := 0; payload jsonb; d date;
begin
  perform set_config('statement_timeout', '120s', true);

  begin
    payload := public.pm_fetch(
      'https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_ALL?response=json')::jsonb;
    d := to_date(nullif(regexp_replace(coalesce(payload ->> 'date', ''), '[^0-9]', '', 'g'), ''),
                 'YYYYMMDD');
    insert into public.valuation (symbol, name, pe, dy, pb, as_of, src, updated_at)
    select upper(btrim(e ->> 0)), btrim(e ->> 1),
           public.pm_num(e ->> 2), public.pm_num(e ->> 3), public.pm_num(e ->> 4),
           d, 'twse', now()
    from jsonb_array_elements(payload -> 'data') e
    where btrim(e ->> 0) ~ '^[0-9]{4,6}[A-Z]?$'
    on conflict (symbol) do update
      set name = excluded.name, pe = excluded.pe, dy = excluded.dy, pb = excluded.pb,
          as_of = excluded.as_of, src = excluded.src, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('valuation twse', n, true, null);
  exception when others then
    perform public.pm_log('valuation twse', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch(
      'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis')::jsonb;
    insert into public.valuation (symbol, name, pe, dy, pb, as_of, src, updated_at)
    select upper(btrim(e ->> 'SecuritiesCompanyCode')), btrim(e ->> 'CompanyName'),
           public.pm_num(e ->> 'PriceEarningRatio'),
           public.pm_num(e ->> 'YieldRatio'),
           public.pm_num(e ->> 'PriceBookRatio'),
           public.pm_roc_date(e ->> 'Date'), 'tpex', now()
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$'
    on conflict (symbol) do update
      set name = excluded.name, pe = excluded.pe, dy = excluded.dy, pb = excluded.pb,
          as_of = excluded.as_of, src = excluded.src, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('valuation tpex', n, true, null);
  exception when others then
    perform public.pm_log('valuation tpex', 0, false, sqlerrm);
  end;

  return total;
end $fn$;

create table if not exists public.financials (
  symbol     text not null,
  fy         smallint not null,
  q          smallint not null,
  eps_cum    numeric,
  revenue    numeric,
  op_income  numeric,
  net_income numeric,
  updated_at timestamptz not null default now(),
  primary key (symbol, fy, q)
);
alter table public.financials enable row level security;
drop policy if exists "read financials" on public.financials;
create policy "read financials" on public.financials for select to authenticated using (true);

create or replace function public.refresh_financials()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; total integer := 0; payload jsonb;
begin
  perform set_config('statement_timeout', '120s', true);

  begin
    payload := public.pm_fetch('https://openapi.twse.com.tw/v1/opendata/t187ap14_L')::jsonb;
    insert into public.financials (symbol, fy, q, eps_cum, revenue, op_income, net_income, updated_at)
    select upper(btrim(e ->> '公司代號')),
           (public.pm_num(e ->> '年度') + 1911)::smallint,
           public.pm_num(e ->> '季別')::smallint,
           public.pm_num(e ->> '基本每股盈餘(元)'),
           public.pm_num(e ->> '營業收入'),
           public.pm_num(e ->> '營業利益'),
           public.pm_num(e ->> '稅後淨利'),
           now()
    from jsonb_array_elements(payload) e
    where btrim(e ->> '公司代號') ~ '^[0-9]{4,6}[A-Z]?$'
      and public.pm_num(e ->> '年度') is not null
      and public.pm_num(e ->> '季別') between 1 and 4
    on conflict (symbol, fy, q) do update
      set eps_cum = excluded.eps_cum, revenue = excluded.revenue,
          op_income = excluded.op_income, net_income = excluded.net_income, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('financials twse', n, true, null);
  exception when others then
    perform public.pm_log('financials twse', 0, false, sqlerrm);
  end;

  begin
    payload := public.pm_fetch('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O')::jsonb;
    insert into public.financials (symbol, fy, q, eps_cum, revenue, op_income, net_income, updated_at)
    select upper(btrim(e ->> 'SecuritiesCompanyCode')),
           (public.pm_num(e ->> 'Year') + 1911)::smallint,
           public.pm_num(e ->> '季別')::smallint,
           public.pm_num(e ->> '基本每股盈餘'),
           public.pm_num(e ->> '營業收入'),
           public.pm_num(e ->> '營業利益'),
           public.pm_num(e ->> '稅後淨利'),
           now()
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'SecuritiesCompanyCode') ~ '^[0-9]{4,6}[A-Z]?$'
      and public.pm_num(e ->> 'Year') is not null
      and public.pm_num(e ->> '季別') between 1 and 4
    on conflict (symbol, fy, q) do update
      set eps_cum = excluded.eps_cum, revenue = excluded.revenue,
          op_income = excluded.op_income, net_income = excluded.net_income, updated_at = now();
    get diagnostics n = row_count; total := total + n;
    perform public.pm_log('financials tpex', n, true, null);
  exception when others then
    perform public.pm_log('financials tpex', 0, false, sqlerrm);
  end;

  return total;
end $fn$;

revoke all on function public.refresh_financials() from public, anon;

create table if not exists public.eps_forecast (
  symbol     text not null,
  fy         smallint not null,
  eps        numeric,
  low        numeric,
  high       numeric,
  source     text,
  note       text,
  checked_on date,
  updated_at timestamptz not null default now(),
  primary key (symbol, fy)
);
alter table public.eps_forecast add column if not exists confidence text;
alter table public.eps_forecast add column if not exists analysts  smallint;

alter table public.eps_forecast enable row level security;
drop policy if exists "read eps forecast" on public.eps_forecast;
create policy "read eps forecast" on public.eps_forecast for select to authenticated using (true);

create table if not exists public.eps_override (
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol     text not null,
  fy         smallint not null,
  eps        numeric,
  note       text,
  updated_at timestamptz not null default now(),
  primary key (user_id, symbol, fy)
);
alter table public.eps_override enable row level security;
drop policy if exists "own eps override" on public.eps_override;
create policy "own eps override" on public.eps_override for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create or replace function public.eps_resolved()
returns table (symbol text, fy smallint, eps numeric, analysts smallint,
               src text, note text, confidence text, lo numeric, hi numeric)
language sql stable security definer set search_path = public as $fn$
  with keys as (
    select o.symbol, o.fy from public.eps_override o
      where o.user_id = auth.uid() and o.eps is not null
    union select e.symbol, e.fy from public.eps_estimate e
    union select f.symbol, f.fy from public.eps_forecast f
  ),
  fin as (
    select distinct on (symbol) symbol, fy, q, eps_cum
    from public.financials where eps_cum is not null
    order by symbol, fy desc, q desc
  ),
  bad as (
    select distinct e.symbol
    from public.eps_estimate e
    join fin f on f.symbol = e.symbol and f.fy = e.fy
    where f.q <= 3 and e.eps > 0 and f.eps_cum > e.eps
  ),
  auto as (
    select e.symbol, e.fy,
           case when b.symbol is null then e.eps end      as eps,
           case when b.symbol is null then e.analysts end as analysts,
           e.src
    from public.eps_estimate e
    left join bad b on b.symbol = e.symbol
  )
  select k.symbol, k.fy,
         coalesce(u.eps, a.eps, c.eps),
         coalesce(a.analysts, c.analysts),
         case when u.eps is not null then '自填'
              when a.eps is not null then coalesce(a.src, 'stockanalysis.com')
              else c.source end,
         c.note,
         case when u.eps is not null then null
              when a.eps is not null then
                case when a.analysts is null then 'low'
                     when a.analysts <= 2 then 'low'
                     when a.analysts <= 5 then 'medium'
                     else 'high' end
              else c.confidence end,
         c.low, c.high
  from keys k
  left join public.eps_override u on u.symbol = k.symbol and u.fy = k.fy and u.user_id = auth.uid()
  left join auto a on a.symbol = k.symbol and a.fy = k.fy
  left join public.eps_forecast c on c.symbol = k.symbol and c.fy = k.fy
$fn$;
grant execute on function public.eps_resolved() to authenticated;

create or replace function public.my_valuation()
returns table (
  symbol text, name text, price numeric, held text, ccy text,
  pe numeric, pb numeric, dy numeric, as_of date,
  fy2026 numeric, fy2027 numeric, fy2028 numeric,
  eps2026 numeric, eps2027 numeric, eps2028 numeric,
  eps_src text, eps_checked date, mine boolean,
  ytd_eps numeric, ytd_fy smallint, ytd_q smallint, ytd_pct numeric,
  confidence text,
  conf2026 text, conf2027 text, conf2028 text,
  an2026 smallint, an2027 smallint, an2028 smallint
) language sql stable security definer set search_path = public as $fn$
  with held as (
    select upper(btrim(s.symbol)) as symbol, '現股' as how, 'TWD' as ccy from public.stocks s
     where s.user_id = auth.uid()
    union
    select upper(btrim(f.symbol)), '個股期', 'TWD' from public.futures f
     where f.user_id = auth.uid() and f.kind = 'stock' and f.symbol is not null
    union
    select upper(btrim(w.underlying)), '權證標的', 'TWD' from public.warrants w
     where w.user_id = auth.uid() and w.underlying is not null
    union
    select upper(btrim(u.symbol)), '複委託', 'USD' from public.us_stocks u
     where u.user_id = auth.uid()
  ),
  agg as (
    select symbol, string_agg(distinct how, '・' order by how) as how, min(ccy) as ccy
    from held group by symbol
  ),
  fin as (
    select distinct on (symbol) symbol, fy, q, eps_cum
    from public.financials where eps_cum is not null
    order by symbol, fy desc, q desc
  ),
  e as (
    select r.symbol,
           max(r.eps) filter (where r.fy = 2026) as e26,
           max(r.eps) filter (where r.fy = 2027) as e27,
           max(r.eps) filter (where r.fy = 2028) as e28,
           bool_or(r.src = '自填')               as overridden,
           coalesce(max(r.src)  filter (where r.fy = 2026),
                    max(r.src)  filter (where r.fy = 2027),
                    max(r.src)) as source,
           max(c.checked_on) as checked_on,
           max(r.confidence) filter (where r.fy = 2026) as c26,
           max(r.confidence) filter (where r.fy = 2027) as c27,
           max(r.confidence) filter (where r.fy = 2028) as c28,
           max(r.analysts)   filter (where r.fy = 2026) as a26,
           max(r.analysts)   filter (where r.fy = 2027) as a27,
           max(r.analysts)   filter (where r.fy = 2028) as a28,
           case when bool_or(r.confidence = 'high') then 'high'
                when bool_or(r.confidence = 'medium') then 'medium'
                when bool_or(r.confidence = 'low') then 'low' end as confidence
    from public.eps_resolved() r
    left join public.eps_forecast c on c.symbol = r.symbol and c.fy = r.fy
    group by r.symbol
  )
  select a.symbol,
         coalesce(v.name, mp.name, us.name),
         coalesce(mp.price, us.price_usd),
         a.how, a.ccy,
         v.pe, v.pb, v.dy, v.as_of,
         case when e.e26 > 0 then round(coalesce(mp.price, us.price_usd) / e.e26, 1) end,
         case when e.e27 > 0 then round(coalesce(mp.price, us.price_usd) / e.e27, 1) end,
         case when e.e28 > 0 then round(coalesce(mp.price, us.price_usd) / e.e28, 1) end,
         e.e26, e.e27, e.e28,
         e.source, e.checked_on, coalesce(e.overridden, false),
         f.eps_cum, f.fy, f.q,
         case when f.fy = 2026 and e.e26 > 0 then round(f.eps_cum / e.e26 * 100, 0)
              when f.fy = 2027 and e.e27 > 0 then round(f.eps_cum / e.e27 * 100, 0) end,
         case when e.overridden then null else e.confidence end,
         e.c26, e.c27, e.c28, e.a26, e.a27, e.a28
  from agg a
  left join public.valuation v on v.symbol = a.symbol
  left join public.market_prices mp on mp.market = 'tw' and mp.symbol = a.symbol
  left join (select distinct on (upper(btrim(symbol))) upper(btrim(symbol)) as symbol, name, price_usd
             from public.us_stocks where user_id = auth.uid()) us on us.symbol = a.symbol
  left join e on e.symbol = a.symbol
  left join fin f on f.symbol = a.symbol
  order by a.ccy desc, a.symbol;
$fn$;

create or replace function public.theme_valuation()
returns table (theme text, pe_median numeric, pb_median numeric, dy_median numeric,
               rated integer, loss integer,
               fy1 smallint, pe1_median numeric, fy2 smallint, pe2_median numeric,
               covered integer, total integer,
               ratio_median numeric, vol_median numeric, beat_idx integer)
language sql stable security definer set search_path = public as $fn$
  with er as (select * from public.eps_resolved() where eps > 0),
  yr as (
    select min(fy) as fy1 from er where fy >= extract(year from current_date)::int
  ),
  fwd as (
    select t.theme, t.symbol,
           case when e1.eps > 0 and mp.price > 0 then mp.price / e1.eps end as pe1,
           case when e2.eps > 0 and mp.price > 0 then mp.price / e2.eps end as pe2
    from public.themes t
    cross join yr
    left join public.market_prices mp on mp.market = 'tw' and mp.symbol = t.symbol
    left join er e1 on e1.symbol = t.symbol and e1.fy = yr.fy1
    left join er e2 on e2.symbol = t.symbol and e2.fy = yr.fy1 + 1
  )
  select t.theme,
         round(percentile_cont(0.5) within group (order by v.pe)::numeric, 1),
         round(percentile_cont(0.5) within group (order by v.pb)::numeric, 2),
         round(percentile_cont(0.5) within group (order by v.dy)::numeric, 2),
         count(v.pe)::int,
         count(*) filter (where v.symbol is not null and v.pe is null)::int,
         (select fy1 from yr)::smallint,
         round(percentile_cont(0.5) within group (order by f.pe1)::numeric, 1),
         ((select fy1 from yr) + 1)::smallint,
         round(percentile_cont(0.5) within group (order by f.pe2)::numeric, 1),
         count(f.pe1)::int,
         count(*)::int,
         round(percentile_cont(0.5) within group (order by k.ratio)::numeric, 2),
         round(percentile_cont(0.5) within group (order by k.vol)::numeric, 3),
         count(*) filter (where k.ratio > (select ratio from public.risk_stats
                                           where symbol = 'TAIEX'))::int
  from public.themes t
  left join public.valuation v on v.symbol = t.symbol
  left join fwd f on f.theme = t.theme and f.symbol = t.symbol
  left join public.risk_stats k on k.symbol = t.symbol
  group by t.theme
  order by t.theme;
$fn$;

grant execute on function public.my_valuation()    to authenticated;
grant execute on function public.theme_valuation() to authenticated;
revoke all on function public.refresh_valuation() from public, anon;
