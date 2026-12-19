create or replace function public.survey_followers(
  p_min_yoy    numeric default 30,
  p_off_hi     numeric default -0.12,
  p_min_amt    numeric default 2,
  p_industries text[] default array[
    '電子零組件業', '半導體業', '光電業', '電腦及週邊設備業',
    '電機機械', '其他電子業', '通信網路業', '化學工業', '電子通路業']
)
returns table (symbol text, name text, industry text, business text,
               yoy numeric, amt_yi numeric, off_hi numeric,
               ratio numeric, pe numeric)
language sql stable security definer set search_path = public as $fn$
  with last_ym as (
    select r.symbol, max(r.ym) as ym from public.revenue r group by r.symbol
  ),
  growth as (
    select l.symbol, max(cur.industry) as industry,
           round((max(cur.amount) / nullif(max(prev.amount), 0) - 1) * 100, 0) as yoy,
           round(max(cur.amount) / 1e5, 1) as amt_yi
    from last_ym l
    join public.revenue cur on cur.symbol = l.symbol and cur.ym = l.ym
    left join public.revenue prev on prev.symbol = l.symbol
         and prev.ym = ((substring(l.ym, 1, 3)::int - 1)::text || substring(l.ym, 4, 2))
    group by l.symbol
  )
  select u.symbol, u.name, g.industry, c.business,
         g.yoy, g.amt_yi,
         round((m.price / nullif(k.hi52, 0) - 1) * 100, 0),
         k.ratio, round(v.pe, 1)
  from public.stock_universe u
  join growth g on g.symbol = u.symbol
  left join public.company_profile c on c.symbol = u.symbol
  left join public.market_prices m on m.market = 'tw' and m.symbol = u.symbol
  left join public.risk_stats k on k.symbol = u.symbol
  left join public.valuation v on v.symbol = u.symbol
  where u.market = 'tw'
    and (p_industries is null or g.industry = any(p_industries))
    and g.yoy >= p_min_yoy
    and g.amt_yi >= p_min_amt
    and m.price / nullif(k.hi52, 0) - 1 <= p_off_hi
    and not exists (select 1 from public.themes t where t.symbol = u.symbol)
  order by g.yoy desc nulls last;
$fn$;

revoke all on function public.survey_followers(numeric, numeric, numeric, text[]) from public, anon;
drop function if exists public.survey_followers(numeric, numeric, numeric);

drop table if exists public.pcf_cand;
