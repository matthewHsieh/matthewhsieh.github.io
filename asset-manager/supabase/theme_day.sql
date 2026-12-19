create or replace function public.stock_day(p_symbols text[] default null)
returns table (symbol text, name text, price numeric, chg numeric, chg_pct numeric,
               open numeric, high numeric, low numeric,
               off_low numeric,
               off_high numeric,
               as_of date)
language sql stable security definer set search_path = public as $fn$
  select m.symbol, m.name, m.price, m.chg,
         case when m.price - coalesce(m.chg, 0) > 0
              then m.chg / (m.price - m.chg) end,
         m.open, m.high, m.low,
         case when m.low > 0 then m.price / m.low - 1 end,
         case when m.high > 0 then m.price / m.high - 1 end,
         m.as_of
  from public.market_prices m
  where m.market = 'tw'
    and (p_symbols is null or m.symbol = any (select upper(btrim(x)) from unnest(p_symbols) x));
$fn$;

create or replace function public.theme_day()
returns table (theme text, members integer, up integer, down integer,
               chg_med numeric, chg_avg numeric,
               off_low_med numeric,
               top_symbol text, top_name text, top_chg numeric,
               as_of date)
language sql stable security definer set search_path = public as $fn$
  with d as (
    select t.theme, m.symbol, coalesce(m.name, '') as name, m.as_of,
           case when m.price - coalesce(m.chg, 0) > 0 then m.chg / (m.price - m.chg) end as pct,
           case when m.low > 0 then m.price / m.low - 1 end as off_low
    from public.themes t
    join public.market_prices m on m.market = 'tw' and m.symbol = t.symbol
    where m.chg is not null
  ),
  agg as (
    select d.theme,
           count(*)::int as members,
           count(*) filter (where d.pct > 0)::int as up,
           count(*) filter (where d.pct < 0)::int as down,
           round(percentile_cont(0.5) within group (order by d.pct)::numeric, 4) as chg_med,
           round(avg(d.pct)::numeric, 4) as chg_avg,
           round(percentile_cont(0.5) within group (order by d.off_low)::numeric, 4) as off_low_med,
           max(d.as_of) as as_of
    from d group by d.theme
  ),
  top as (
    select distinct on (theme) theme, symbol, name, pct
    from d where pct is not null order by theme, pct desc
  )
  select a.theme, a.members, a.up, a.down, a.chg_med, a.chg_avg, a.off_low_med,
         t.symbol, t.name, t.pct, a.as_of
  from agg a left join top t on t.theme = a.theme
  order by a.chg_med desc nulls last;
$fn$;

grant execute on function public.stock_day(text[]) to authenticated;
grant execute on function public.theme_day()      to authenticated;
