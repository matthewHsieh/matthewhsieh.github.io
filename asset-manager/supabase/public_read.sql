
do $$
declare t text;
begin
  foreach t in array array[
    'market_prices', 'price_history', 'risk_stats', 'us_stats', 'valuation',
    'revenue', 'financials', 'eps_estimate', 'eps_forecast',
    'themes', 'theme_info', 'theme_meta', 'theme_links', 'us_themes',
    'trade_alerts', 'fut_codes', 'fut_months', 'stock_universe', 'company_profile',
    'stock_story', 'active_etf', 'etf_perf', 'etf_holding', 'stock_shares',
    'market_live',
    'price_runs'
  ] loop
    execute format('drop policy if exists "public read %1$s" on public.%1$I', t);
    execute format('create policy "public read %1$s" on public.%1$I for select to anon using (true)', t);
    execute format('grant select on public.%1$I to anon', t);
  end loop;
end $$;

do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;

grant execute on function public.theme_trend(integer)      to anon;
grant execute on function public.theme_members(text)       to anon;
grant execute on function public.theme_valuation()         to anon;
grant execute on function public.theme_day()               to anon;
grant execute on function public.stock_day(text[])         to anon;
grant execute on function public.us_theme_trend()          to anon;
grant execute on function public.us_theme_members()        to anon;
grant execute on function public.theme_tree(text)          to anon;
grant execute on function public.theme_chain(text, text)   to anon;
grant execute on function public.active_alerts(integer)    to anon;
grant execute on function public.screen_stocks(text, boolean, boolean, boolean,
                                               numeric, numeric, numeric, text, text, integer) to anon;
grant execute on function public.app_risk()                to anon;

grant execute on function public.top_ratio(integer, text, integer, numeric,
                                           text[], numeric, integer, numeric) to anon;
grant execute on function public.drop_hits(numeric, numeric, integer, text,
                                           integer, numeric, text[])          to anon;
grant execute on function public.pm_industry_of(text, text)                   to anon;

grant execute on function public.eps_resolved()            to anon;
grant execute on function public.stock_detail(text, text)  to anon;
grant execute on function public.stock_stories()           to anon;
grant execute on function public.etf_board()               to anon;
grant execute on function public.theme_etf()               to anon;

grant execute on function public.theme_trend(integer)      to authenticated;
grant execute on function public.theme_members(text)       to authenticated;
grant execute on function public.theme_valuation()         to authenticated;
grant execute on function public.theme_day()               to authenticated;
grant execute on function public.stock_day(text[])         to authenticated;
grant execute on function public.us_theme_trend()          to authenticated;
grant execute on function public.us_theme_members()        to authenticated;
grant execute on function public.theme_tree(text)          to authenticated;
grant execute on function public.theme_chain(text, text)   to authenticated;
grant execute on function public.active_alerts(integer)    to authenticated;
grant execute on function public.eps_resolved()            to authenticated;
grant execute on function public.stock_detail(text, text)  to authenticated;
grant execute on function public.stock_stories()           to authenticated;
grant execute on function public.etf_board()               to authenticated;
grant execute on function public.theme_etf()               to authenticated;
grant execute on function public.my_valuation()            to authenticated;
grant execute on function public.journal_days(integer)     to authenticated;
grant execute on function public.refresh_market(text)      to authenticated;
grant execute on function public.refresh_prices(boolean)   to authenticated;
grant execute on function public.sync_my_positions()       to authenticated;
grant execute on function public.refresh_us_options(uuid)  to authenticated;
grant execute on function public.bootstrap_me()            to authenticated;
grant execute on function public.delete_me()               to authenticated;
grant execute on function public.screen_stocks(text, boolean, boolean, boolean,
                                               numeric, numeric, numeric, text, text, integer) to authenticated;
grant execute on function public.app_risk()                to authenticated;
grant execute on function public.top_ratio(integer, text, integer, numeric,
                                           text[], numeric, integer, numeric) to authenticated;
grant execute on function public.drop_hits(numeric, numeric, integer, text,
                                           integer, numeric, text[])          to authenticated;
grant execute on function public.pm_industry_of(text, text)                   to authenticated;

do $$
declare extra text;
begin
  select string_agg(p.proname, ', ' order by p.proname) into extra
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
    and has_function_privilege('anon', p.oid, 'execute')
    and p.proname not in ('theme_trend', 'theme_members', 'theme_valuation', 'theme_day',
                          'stock_day', 'us_theme_trend', 'us_theme_members',
                          'theme_tree', 'theme_chain', 'active_alerts',
                          'eps_resolved', 'stock_detail', 'screen_stocks', 'app_risk',
                          'stock_stories', 'etf_board', 'theme_etf',
                          'top_ratio', 'drop_hits', 'pm_industry_of');
  if extra is not null then
    raise exception '這些函式不該開給匿名：%', extra;
  end if;
end $$;

do $$
declare extra text;
begin
  select string_agg(p.proname, ', ' order by p.proname) into extra
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
    and has_function_privilege('authenticated', p.oid, 'execute')
    and p.proname not in ('theme_trend', 'theme_members', 'theme_valuation', 'theme_day',
                          'stock_day', 'us_theme_trend', 'us_theme_members',
                          'theme_tree', 'theme_chain', 'active_alerts',
                          'eps_resolved', 'stock_detail', 'screen_stocks', 'app_risk',
                          'stock_stories', 'etf_board', 'theme_etf',
                          'my_valuation', 'journal_days', 'bootstrap_me', 'delete_me',
                          'refresh_market', 'refresh_prices', 'sync_my_positions', 'refresh_us_options',
                          'top_ratio', 'drop_hits', 'pm_industry_of');
  if extra is not null then
    raise exception '這些函式不該開給登入者：%', extra;
  end if;
end $$;

do $$
declare bad text;
begin
  select string_agg(c.relname || ' (RLS 沒開)', ', ') into bad
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
    and c.relname in ('stocks', 'futures', 'us_stocks', 'warrants', 'options', 'us_options',
                      'balances', 'trades', 'snapshots', 'settings',
                      'journal', 'rules', 'rule_breaks', 'eps_override');
  if bad is not null then raise exception '個人資料表沒開 RLS：%', bad; end if;

  select string_agg(c.relname || '.' || p.polname, ', ') into bad
  from pg_policy p
  join pg_class c on c.oid = p.polrelid
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in ('stocks', 'futures', 'us_stocks', 'warrants', 'options', 'us_options',
                      'balances', 'trades', 'snapshots', 'settings',
                      'journal', 'rules', 'rule_breaks', 'eps_override')
    and (p.polroles = '{0}'::oid[]
         or 'anon' in (select rolname from pg_roles where oid = any (p.polroles)));
  if bad is not null then raise exception '個人資料表的 policy 開給匿名了：%', bad; end if;
end $$;
