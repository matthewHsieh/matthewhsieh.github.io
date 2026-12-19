create table if not exists public.us_options (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  symbol        text not null,
  expiry        date not null,
  strike        numeric not null,
  cp            text not null check (cp in ('call','put')),
  side          text not null default 'long' check (side in ('long','short')),
  lots          numeric not null default 1,
  price_usd     numeric not null default 0,
  cost_usd      numeric,
  size          numeric not null default 100,
  underlying_px numeric,
  delta         numeric,
  iv            numeric,
  quote_at      timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists us_options_user_idx on public.us_options(user_id);

drop trigger if exists set_updated_at on public.us_options;
create trigger set_updated_at before update on public.us_options
  for each row execute function public.set_updated_at();

alter table public.us_options enable row level security;
drop policy if exists "own rows" on public.us_options;
create policy "own rows" on public.us_options for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
revoke all on public.us_options from anon;

alter table public.trades drop constraint if exists trades_market_check;
alter table public.trades add constraint trades_market_check
  check (market = any (array['tw','futures','us','option','warrant','usopt']));

create or replace function public.pm_occ(p_symbol text, p_expiry date, p_strike numeric, p_cp text)
returns text language sql immutable as $fn$
  select upper(btrim(p_symbol)) || to_char(p_expiry, 'YYMMDD')
         || case when p_cp = 'put' then 'P' else 'C' end
         || lpad(round(p_strike * 1000)::bigint::text, 8, '0');
$fn$;

create or replace function public.refresh_us_options(p_user uuid default null)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare
  r record; body jsonb; ub jsonb; occ text;
  px numeric; qt timestamptz; s numeric; t float8; x float8; stale boolean;
  under jsonb := '{}'::jsonb; n integer := 0;
begin
  if auth.uid() is not null then p_user := auth.uid(); end if;
  for r in
    select o.* from public.us_options o
     where (p_user is null or o.user_id = p_user)
       and o.expiry >= (now() at time zone 'America/New_York')::date
  loop
    begin
      occ := public.pm_occ(r.symbol, r.expiry, r.strike, r.cp);
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/' || occ
                              || '?interval=1d&range=1d')::jsonb;
      px := public.pm_num(body #>> '{chart,result,0,meta,regularMarketPrice}');
      qt := to_timestamp(public.pm_num(body #>> '{chart,result,0,meta,regularMarketTime}')::float8);

      if not under ? upper(r.symbol) then
        ub := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/' || upper(btrim(r.symbol))
                              || '?interval=1d&range=1d')::jsonb;
        under := under || jsonb_build_object(upper(r.symbol),
                   public.pm_num(ub #>> '{chart,result,0,meta,regularMarketPrice}'));
      end if;
      s := (under ->> upper(r.symbol))::numeric;

      stale := not coalesce(px > 0, false) or (qt is not null and qt < r.created_at);
      if stale then px := r.price_usd; end if;

      t := greatest(extract(epoch from ((r.expiry::timestamp + interval '16 hours') at time zone 'America/New_York') - now())
                    / (365.0 * 86400), 0.5 / 365);
      x := public.pm_solve_x(s::float8, r.strike::float8, px::float8, r.cp = 'call');

      update public.us_options o
         set price_usd     = px,
             underlying_px = coalesce(s, o.underlying_px),
             delta         = coalesce(public.pm_delta(s::float8, r.strike::float8, x, r.cp = 'call'), o.delta),
             iv            = case when x > 0 then x / sqrt(t) end,
             quote_at      = case when stale then o.quote_at else qt end
       where o.id = r.id;
      n := n + 1;
    exception when others then
      perform public.pm_log('yahoo_opt:' || coalesce(occ, r.symbol), 0, false, sqlerrm);
    end;
  end loop;
  perform public.pm_log('yahoo_opt', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_us_options(uuid) from public, anon, authenticated;
grant execute on function public.refresh_us_options(uuid) to authenticated;
revoke all on function public.pm_occ(text, date, numeric, text) from public, anon, authenticated;

do $$
begin
  perform cron.unschedule(jobname) from cron.job where jobname in ('am-usopt', 'am-usopt-close');
  perform cron.schedule('am-usopt', '*/30 14-21 * * 1-5', $c$select public.refresh_us_options()$c$);
  perform cron.schedule('am-usopt-close', '55 21 * * 1-5', $c$select public.refresh_us_options()$c$);
end $$;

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
                     from public.us_stocks x where x.user_id = u.id), 0)
           + coalesce((select sum(case when x.side = 'short'
                                       then abs(x.lots * coalesce(x.delta, 0) * coalesce(x.underlying_px, 0) * x.size)
                                       else      x.lots * coalesce(x.delta, 0) * coalesce(x.underlying_px, 0) * x.size
                                  end)
                       from public.us_options x where x.user_id = u.id), 0) as us_expo_usd,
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
           b.stock_value + b.us_usd * b.rate + b.fut_equity + b.cash + b.war_value as total_assets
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
revoke all on function public.auto_snapshot() from public, anon, authenticated;
