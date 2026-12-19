
create or replace function public.stock_detail(p_market text, p_symbol text)
returns jsonb
language sql stable security definer set search_path = public as $fn$
  with s as (
    select upper(btrim(p_symbol)) as sym,
           case when lower(coalesce(p_market, '')) = 'us' then 'us' else 'tw' end as mk
  )
  select jsonb_build_object(
    'symbol', s.sym,
    'market', s.mk,
    'name', case when s.mk = 'us'
              then (select t.name from public.us_themes t where t.symbol = s.sym and t.name is not null limit 1)
              else coalesce(
                (select u.name from public.stock_universe u
                  where u.market = 'tw' and u.symbol = s.sym and u.name is not null),
                (select m.name from public.market_prices m
                  where m.market = 'tw' and m.symbol = s.sym and m.name is not null),
                (select r.name from public.revenue r
                  where r.symbol = s.sym and r.name is not null order by r.ym desc limit 1))
            end,
    'industry', (select r.industry from public.revenue r
                  where r.symbol = s.sym and r.industry is not null order by r.ym desc limit 1),
    'business', (select c.business from public.company_profile c where c.symbol = s.sym),
    'story', (select jsonb_build_object('title', t.title, 'stage', t.stage, 'detail', t.detail,
                       'caution', t.caution, 'relates', t.relates, 'source', t.source,
                       'checked_on', t.checked_on)
                from public.stock_story t where t.symbol = s.sym),
    'etf', (select jsonb_build_object(
              'funds', count(*),
              'sum_weight', round(sum(h.weight), 1),
              'max_weight', round(max(h.weight), 2),
              'own_pct', round(sum(h.shares_held) / nullif(max(sh.shares), 0) * 100, 3),
              'as_of', max(h.as_of),
              'list', jsonb_agg(jsonb_build_object('etf', h.etf, 'name', e.name,
                                                   'weight', h.weight)
                                order by h.weight desc))
            from public.etf_holding h
            join public.active_etf e on e.symbol = h.etf
            left join public.stock_shares sh on sh.market = 'tw' and sh.symbol = h.symbol
            where h.symbol = s.sym and h.mkt = 'TW' and s.mk = 'tw'),
    'day', (select jsonb_build_object('price', m.price, 'chg', m.chg,
                     'chg_pct', case when m.price - coalesce(m.chg, 0) > 0
                                     then m.chg / (m.price - m.chg) end,
                     'open', m.open, 'high', m.high, 'low', m.low,
                     'off_low', case when m.low > 0 then m.price / m.low - 1 end,
                     'as_of', m.as_of)
             from public.market_prices m
             where s.mk = 'tw' and m.market = 'tw' and m.symbol = s.sym and m.chg is not null),
    'risk', (select jsonb_build_object(
                      'ratio', k.ratio, 'vol', k.vol, 'cagr', k.cagr, 'mdd', k.mdd,
                      'days', k.days, 'hi52', k.hi52, 'lo52', k.lo52,
                      'hi3y', k.hi3y, 'lo3y', k.lo3y, 'last', k.last, 'as_of', k.as_of)
              from public.risk_stats k where s.mk = 'tw' and k.symbol = s.sym),
    'usrisk', (select jsonb_build_object(
                      'ratio', k.ratio, 'vol', k.vol, 'cagr', k.cagr, 'mdd', k.mdd,
                      'days', k.days, 'hi52', k.hi52, 'lo52', k.lo52,
                      'hi3y', k.hi3y, 'lo3y', k.lo3y, 'price', k.price, 'as_of', k.as_of)
                from public.us_stats k where s.mk = 'us' and k.symbol = s.sym),
    'val', (select jsonb_build_object('pe', v.pe, 'pb', v.pb, 'dy', v.dy,
                                      'as_of', v.as_of, 'src', v.src)
              from public.valuation v where v.symbol = s.sym),
    'us', (select jsonb_build_object(
                    'fy', u.fy, 'analysts', u.analysts,
                    'rev_this', u.rev_this, 'rev_next', u.rev_next,
                    'rev_g', u.rev_g, 'rev_g_next', u.rev_g_next,
                    'eps_this', u.eps_this, 'eps_next', u.eps_next, 'eps_g', u.eps_g,
                    'pe_this', u.pe_this, 'pe_next', u.pe_next, 'as_of', u.as_of)
             from public.us_stats u where s.mk = 'us' and u.symbol = s.sym),
    'fin', coalesce((
      select jsonb_agg(jsonb_build_object('fy', f.fy, 'q', f.q, 'eps_cum', f.eps_cum,
                                          'revenue', f.revenue, 'net_income', f.net_income)
                       order by f.fy desc, f.q desc)
      from public.financials f where f.symbol = s.sym), '[]'::jsonb),
    'fc', coalesce((
      select jsonb_agg(jsonb_build_object('fy', e.fy, 'eps', e.eps, 'analysts', e.analysts,
                                          'src', e.src, 'confidence', e.confidence, 'note', e.note)
                       order by e.fy)
      from public.eps_resolved() e where e.symbol = s.sym and e.eps is not null), '[]'::jsonb),
    'rev', coalesce((
      select jsonb_agg(jsonb_build_object('ym', r.ym, 'amount', r.amount,
                       'yoy', case when ly.amount > 0 then r.amount / ly.amount - 1 end)
                       order by r.ym desc)
      from public.revenue r
      left join public.revenue ly on ly.symbol = r.symbol
             and ly.ym = public.pm_ym_roc(public.pm_ym_add(r.ym, -12))
      where r.symbol = s.sym), '[]'::jsonb)
  )
  from s;
$fn$;

grant execute on function public.stock_detail(text, text) to authenticated;

create or replace function public.app_risk()
returns table (market text, symbol text, ratio numeric, vol numeric, cagr numeric,
               mdd numeric, days integer, hi52 numeric, lo52 numeric,
               hi3y numeric, lo3y numeric, last numeric, price numeric)
language sql stable security definer set search_path = public as $fn$
  select 'tw', k.symbol, k.ratio, k.vol, k.cagr, k.mdd, k.days,
         k.hi52, k.lo52, k.hi3y, k.lo3y, k.last, null::numeric
  from public.risk_stats k
  where k.symbol = 'TAIEX'
     or k.symbol in (select t.symbol from public.themes t)
     or k.symbol in (select upper(btrim(x.symbol)) from public.stocks x
                      where x.user_id = auth.uid())
     or k.symbol in (select upper(btrim(x.symbol)) from public.futures x
                      where x.user_id = auth.uid() and x.kind = 'stock' and x.symbol is not null)
     or k.symbol in (select upper(btrim(x.underlying)) from public.warrants x
                      where x.user_id = auth.uid() and x.underlying is not null)
  union all
  select 'us', k.symbol, k.ratio, k.vol, k.cagr, k.mdd, k.days,
         k.hi52, k.lo52, k.hi3y, k.lo3y, null::numeric, k.price
  from public.us_stats k
  where k.symbol = 'NDX'
     or k.symbol in (select t.symbol from public.us_themes t)
     or k.symbol in (select upper(btrim(x.symbol)) from public.us_stocks x
                      where x.user_id = auth.uid());
$fn$;

grant execute on function public.app_risk() to authenticated, anon;
