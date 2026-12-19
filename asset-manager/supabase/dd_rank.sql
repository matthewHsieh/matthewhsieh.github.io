drop function if exists public.top_ratio(integer, text, integer, numeric);
drop function if exists public.top_ratio(integer, text, integer, numeric, text[]);

create or replace function public.top_ratio(
  p_limit integer default 20,
  p_scope text default 'fut',
  p_min_days integer default 500,
  p_min_price numeric default 10,
  p_exclude_ind text[] default null,
  p_dd_k numeric default 0,
  p_dd_win integer default 63,
  p_min_ratio numeric default null)
returns table (symbol text, name text, ratio numeric, ratio_adj numeric, dd numeric,
               vol numeric, vol1y numeric, cagr numeric, last numeric,
               hi52 numeric, mdd numeric, industry text)
language sql stable security definer set search_path = public as $fn$
  with s as (
    select k.symbol,
           coalesce(u.name, f.name, k.symbol) as nm,
           k.ratio, k.vol, k.vol1y, k.cagr, k.last, k.hi52, k.mdd,
           public.pm_industry_of(k.symbol, u.industry) as ind,
           (select max(c) from (
                select sum(v) over (order by ord desc
                                    rows between unbounded preceding and current row) as c
                  from (select x as v, ord
                          from unnest(k.rets) with ordinality t(x, ord)
                         order by ord desc limit p_dd_win) w) q) as best
      from public.risk_stats k
      left join public.stock_universe u on u.symbol = k.symbol and u.market = 'tw'
      left join public.fut_codes f on f.symbol = k.symbol
     where k.symbol <> 'TAIEX'
       and k.ratio is not null
       and k.days >= p_min_days
       and k.last >= p_min_price
       and k.rets is not null
       and array_length(k.rets, 1) >= greatest(120, p_dd_win + 5)
       and (p_scope <> 'fut' or exists (select 1 from public.fut_codes c where c.symbol = k.symbol))
       and (p_exclude_ind is null
            or coalesce(public.pm_industry_of(k.symbol, u.industry), '') <> all (p_exclude_ind))
       and (p_dd_k = 0
            or k.ratio >= coalesce(p_min_ratio,
                 (select x.ratio from public.risk_stats x where x.symbol = 'TAIEX'), 1.0))
  )
  select symbol, nm, ratio,
         round((case when p_dd_k <> 0 and vol > 0
                     then (cagr + p_dd_k * (1 - exp(-greatest(coalesce(best, 0), 0)))) / vol
                     else ratio end)::numeric, 2) as ratio_adj,
         round((exp(-greatest(coalesce(best, 0), 0)) - 1)::numeric, 4) as dd,
         vol, vol1y, cagr, last, hi52, mdd, ind
    from s
   where p_dd_k = 0 or cagr > -0.99
   order by 4 desc, ratio desc
   limit greatest(1, least(p_limit, 60));
$fn$;

grant execute on function
  public.top_ratio(integer, text, integer, numeric, text[], numeric, integer, numeric)
  to authenticated;
revoke all on function
  public.top_ratio(integer, text, integer, numeric, text[], numeric, integer, numeric)
  from public, anon;
