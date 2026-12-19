
create table if not exists public.active_etf (
  symbol     text primary key,
  name       text,
  issuer     text,
  listed_on  date,
  benchmark  text,
  scope      text,
  as_of      date,
  updated_at timestamptz not null default now()
);
alter table public.active_etf enable row level security;
drop policy if exists "read active etf" on public.active_etf;
create policy "read active etf" on public.active_etf for select to authenticated using (true);
drop policy if exists "public read active etf" on public.active_etf;
create policy "public read active etf" on public.active_etf for select to anon using (true);
grant select on public.active_etf to anon, authenticated;

create or replace function public.refresh_active_etf()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare payload jsonb; n integer := 0;
begin
  perform set_config('statement_timeout', '120s', true);
  payload := public.pm_fetch('https://www.twse.com.tw/rwd/zh/ETF/list?response=json')::jsonb;
  if payload ->> 'stat' <> 'OK' then
    perform public.pm_log('active_etf', 0, false, 'stat not OK');
    return 0;
  end if;

  insert into public.active_etf (symbol, name, issuer, listed_on, benchmark, scope, as_of, updated_at)
  select upper(btrim(r ->> 1)), btrim(r ->> 2), btrim(r ->> 3),
         to_date(replace(r ->> 0, '.', ''), 'YYYYMMDD'),
         nullif(btrim(r ->> 4), ''),
         case when (r ->> 2) ~ '台股|臺灣|台灣' then 'tw'
              when (r ->> 2) ~ '美國|美股|ARK|S&P|那斯達克' then 'us'
              else 'global' end,
         current_date, now()
  from jsonb_array_elements(payload -> 'data') r
  where btrim(r ->> 1) ~ '^00[0-9]{3}A$'
  on conflict (symbol) do update
    set name = excluded.name, issuer = excluded.issuer,
        listed_on = excluded.listed_on, benchmark = excluded.benchmark,
        scope = excluded.scope, as_of = excluded.as_of, updated_at = now();
  get diagnostics n = row_count;

  insert into public.active_etf (symbol, name, scope, as_of, updated_at)
  select m.symbol, m.name,
         case when m.name ~ '台股|臺灣|台灣' then 'tw'
              when m.name ~ '美國|美股|ARK|S&P|那斯達克' then 'us'
              else 'global' end,
         current_date, now()
  from public.market_prices m
  where m.market = 'tw' and m.symbol ~ '^00[0-9]{3}A$'
  on conflict (symbol) do update
    set name = coalesce(active_etf.name, excluded.name),
        scope = coalesce(active_etf.scope, excluded.scope),
        updated_at = now();

  perform public.pm_log('active_etf', n, true, null);
  return (select count(*)::int from public.active_etf);
exception when others then
  perform public.pm_log('active_etf', 0, false, sqlerrm);
  return 0;
end $fn$;

revoke all on function public.refresh_active_etf() from public, anon;

drop function if exists public.active_etf_board();
