create or replace function public.screen_stocks(
  p_market   text    default 'tw',
  p_beat     boolean default true,
  p_covered  boolean default false,
  p_clean    boolean default true,
  p_drop     numeric default 20,
  p_pe_max   numeric default 0,
  p_growth   numeric default null,
  p_q        text    default null,
  p_sort     text    default 'drop',
  p_limit    integer default 60
)
returns table (
  symbol text, name text, industry text,
  price numeric, drop_pct numeric, lo3y numeric, hi3y numeric,
  ratio numeric, vol numeric, cagr numeric, days integer,
  pe numeric, pe_src text, fy smallint, analysts smallint,
  growth numeric, themes text, business text, story text, alert_kind text, total integer
)
language sql stable security definer set search_path = public as $fn$
  with mk as (select case when lower(coalesce(p_market, '')) = 'us' then 'us' else 'tw' end as m),
  bench as (
    select case when (select m from mk) = 'us'
                then (select k.ratio from public.us_stats k where k.symbol = 'NDX')
                else (select k.ratio from public.risk_stats k where k.symbol = 'TAIEX') end as r
  ),
  eps as (
    select symbol, fy1, eps1, an1 from (
      select er.symbol, er.fy as fy1, er.eps as eps1, er.analysts as an1,
             row_number() over (partition by er.symbol order by er.fy) as rn
      from public.eps_resolved() er
      where er.eps is not null
        and er.fy >= extract(year from current_date)::int
    ) z where z.rn = 1
  ),
  base as (
    select u.symbol, u.name, u.industry,
           coalesce(mp.price, k.last)                    as price,
           k.lo3y, k.hi3y, k.ratio, k.vol, k.cagr, k.days,
           coalesce(case when e.eps1 > 0 and coalesce(mp.price, k.last) > 0
                         then round(coalesce(mp.price, k.last) / e.eps1, 1) end, v.pe) as pe,
           case when e.eps1 > 0 and coalesce(mp.price, k.last) > 0 then '預估'
                when v.pe is not null then '近四季' end   as pe_src,
           e.fy1::smallint                               as fy,
           e.an1::smallint                               as analysts,
           r.yoy                                         as growth,
           (select string_agg(t.theme, '・' order by t.theme)
              from public.themes t where t.symbol = u.symbol) as themes,
           cp.business,
           case when st.symbol is null then null
                else st.stage || ' ' || st.title || ' ' || coalesce(st.relates, '')
                     || ' ' || coalesce(st.detail, '') end as story,
           (select a.kind from public.trade_alerts a
             where a.symbol = u.symbol
               and ((a.kind = 'punish' and a.end_d >= current_date)
                    or (a.kind <> 'punish' and a.as_of >= current_date - 10))
             order by case a.kind when 'punish' then 3 when 'near' then 2 else 1 end desc
             limit 1)                                    as alert_kind
    from public.stock_universe u
    left join public.market_prices mp on mp.market = 'tw' and mp.symbol = u.symbol
    left join public.risk_stats k on k.symbol = u.symbol
    left join public.valuation v on v.symbol = u.symbol
    left join public.company_profile cp on cp.symbol = u.symbol
    left join public.stock_story st on st.symbol = u.symbol
    left join eps e on e.symbol = u.symbol
    left join lateral (
      select case when ly.amount > 0 then cur.amount / ly.amount - 1 end as yoy
      from public.revenue cur
      left join public.revenue ly on ly.symbol = cur.symbol
             and ly.ym = public.pm_ym_roc(public.pm_ym_add(cur.ym, -12))
      where cur.symbol = u.symbol
      order by cur.ym desc limit 1
    ) r on true
    where (select m from mk) = 'tw' and u.market = 'tw'

    union all

    select u.symbol, u.name, u.industry,
           s.price, s.lo3y, s.hi3y, s.ratio, s.vol, s.cagr, s.days,
           s.pe_next, case when s.pe_next is not null then '明年預估' end,
           s.fy, s.analysts,
           s.rev_g_next,
           (select string_agg(t.theme, '・' order by t.theme)
              from public.us_themes t where t.symbol = u.symbol),
           coalesce(cp.business, u.sector),
           null,
           null
    from public.stock_universe u
    left join public.us_stats s on s.symbol = u.symbol
    left join public.company_profile cp on cp.symbol = u.symbol and cp.market = 'us'
    where (select m from mk) = 'us' and u.market = 'us'
  ),
  scored as (
    select b.*,
           case when b.hi3y > 0 and b.price > 0 then b.price / b.hi3y - 1 end as dp
    from base b
  ),
  hit as (
    select * from scored
    where (not p_beat    or (ratio is not null and ratio > (select r from bench)))
      and (not p_covered or coalesce(analysts, 0) >= 3)
      and (not p_clean   or alert_kind is null)
      and (coalesce(p_drop, 0) <= 0 or (dp is not null and dp <= -p_drop / 100))
      and (coalesce(p_pe_max, 0) <= 0 or (pe is not null and pe > 0 and pe <= p_pe_max))
      and (p_growth is null or (growth is not null and growth >= p_growth / 100))
      and (p_q is null or btrim(p_q) = '' or
           symbol ilike '%' || btrim(p_q) || '%' or
           coalesce(name, '') ilike '%' || btrim(p_q) || '%' or
           coalesce(themes, '') ilike '%' || btrim(p_q) || '%' or
           coalesce(industry, '') ilike '%' || btrim(p_q) || '%' or
           coalesce(business, '') ilike '%' || btrim(p_q) || '%' or
           coalesce(story, '') ilike '%' || btrim(p_q) || '%')
  )
  select h.symbol, h.name, h.industry, h.price,
         round(h.dp, 4), h.lo3y, h.hi3y,
         h.ratio, h.vol, h.cagr, h.days,
         h.pe, h.pe_src, h.fy, h.analysts,
         h.growth, h.themes, h.business, h.story, h.alert_kind,
         (select count(*)::int from hit)
  from hit h
  order by
    case when p_sort = 'drop'   then h.dp end asc nulls last,
    case when p_sort = 'ratio'  then h.ratio end desc nulls last,
    case when p_sort = 'pe'     then h.pe end asc nulls last,
    case when p_sort = 'growth' then h.growth end desc nulls last,
    h.symbol
  limit greatest(1, least(coalesce(p_limit, 60), 200));
$fn$;

grant execute on function public.screen_stocks(text, boolean, boolean, boolean,
                                               numeric, numeric, numeric, text, text, integer)
  to authenticated, anon;
