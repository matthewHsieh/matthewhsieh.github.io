create or replace function public.drop_hits(
  p_z numeric default -2.0,
  p_min_ratio numeric default null,
  p_win integer default 63,
  p_scope text default 'fut',
  p_limit integer default 30,
  p_min_dd numeric default 0.12)
returns table (symbol text, name text, z numeric, dd numeric,
               vol1y numeric, ratio numeric, last numeric)
language sql stable security definer set search_path = public as $fn$
  with base as (
    select coalesce(p_min_ratio,
                    (select k.ratio from public.risk_stats k where k.symbol = 'TAIEX'),
                    1.0) as min_ratio
  ), s as (
    select k.symbol,
           coalesce(u.name, f.name, k.symbol) as nm,
           k.vol1y, k.ratio, k.last,
           (select array_agg(x order by ord)
              from (select x, ord
                      from unnest(k.rets) with ordinality t(x, ord)
                     order by ord desc
                     limit p_win) q) as r
      from public.risk_stats k
      left join public.stock_universe u on u.symbol = k.symbol and u.market = 'tw'
      left join public.fut_codes f on f.symbol = k.symbol
     cross join base b
     where k.rets is not null
       and array_length(k.rets, 1) >= p_win + 5
       and k.symbol <> 'TAIEX'
       and k.ratio >= b.min_ratio
       and (p_scope <> 'fut'
            or exists (select 1 from public.fut_codes c where c.symbol = k.symbol))
  ), m as (
    select symbol, nm, vol1y, ratio, last,
           (select stddev_pop(ln(1 + greatest(v, -0.99))) from unnest(r) v) as sd,
           (select min(c) from (
              select sum(ln(1 + greatest(v, -0.99))) over (order by ord desc
                                  rows between unbounded preceding and current row) as c
                from unnest(r) with ordinality t(v, ord)) q) as worst
      from s
  )
  select symbol, nm,
         round((least(worst, 0) / (sd * sqrt(p_win)))::numeric, 2) as z,
         round((exp(least(worst, 0)) - 1)::numeric, 4) as dd,
         vol1y, ratio, last
    from m
   where sd > 0
     and (least(worst, 0) / (sd * sqrt(p_win))) <= p_z
     and (exp(least(worst, 0)) - 1) <= -p_min_dd
   order by z
   limit greatest(1, least(p_limit, 50));
$fn$;

grant execute on function public.drop_hits(numeric, numeric, integer, text, integer, numeric)
  to authenticated;
revoke all on function public.drop_hits(numeric, numeric, integer, text, integer, numeric)
  from public, anon;
