
create table if not exists public.px_daily (
  symbol text not null,
  d      date not null,
  adj    numeric not null,
  primary key (symbol, d)
);
create index if not exists px_daily_d on public.px_daily (d);

create table if not exists public.px_src (
  symbol     text primary key,
  yf         text,
  last_ok    date,
  fail_count integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.px_daily enable row level security;
alter table public.px_src  enable row level security;
drop policy if exists "read px daily" on public.px_daily;
create policy "read px daily" on public.px_daily for select to authenticated using (true);
drop policy if exists "read px src" on public.px_src;
create policy "read px src" on public.px_src for select to authenticated using (true);
grant select on public.px_daily, public.px_src to authenticated;

create or replace function public.px_wanted()
returns table (symbol text)
language sql stable set search_path = public as $fn$
  select distinct t.symbol from public.themes t
  union select unnest(array['0050', '00662', '00646'])
  union select e.symbol from public.active_etf e;
$fn$;

create or replace function public.refresh_px_daily(p_limit integer default 60)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; n integer := 0; got integer; v_yf text;
begin

  insert into public.px_src (symbol)
  select w.symbol from public.px_wanted() w
  on conflict (symbol) do nothing;

  for r in
    select s.symbol, s.yf from public.px_src s
    join public.px_wanted() w on w.symbol = s.symbol
    where s.fail_count < 5
    order by s.last_ok nulls first, s.updated_at
    limit p_limit
  loop
    begin
      got := 0;
      foreach v_yf in array (case when r.yf is not null then array[r.yf]
                                else array[r.symbol || '.TW', r.symbol || '.TWO'] end)
      loop
        body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                                || v_yf || '?interval=1d&range=2y');
        insert into public.px_daily (symbol, d, adj)
        select r.symbol, d, adj from public.pm_yahoo_series(body)
        on conflict (symbol, d) do update set adj = excluded.adj;
        get diagnostics got = row_count;
        if got > 0 then
          update public.px_src set yf = v_yf, last_ok = current_date,
                 fail_count = 0, updated_at = now()
          where symbol = r.symbol;
          n := n + 1;
          exit;
        end if;
      end loop;
      if got = 0 then
        update public.px_src set fail_count = fail_count + 1, updated_at = now()
        where symbol = r.symbol;
      end if;
    exception when others then
      update public.px_src set fail_count = fail_count + 1, updated_at = now()
      where symbol = r.symbol;
      perform public.pm_log('px_daily ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('px_daily', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_px_daily(integer) from public, anon;

create table if not exists public.etf_tilt (
  symbol     text not null,
  theme      text not null,
  corr       numeric,
  members    integer,
  days       integer,
  rk         integer,
  updated_at timestamptz not null default now(),
  primary key (symbol, theme)
);
alter table public.etf_tilt enable row level security;
drop policy if exists "read etf tilt" on public.etf_tilt;
create policy "read etf tilt" on public.etf_tilt for select to authenticated using (true);
drop policy if exists "public read etf tilt" on public.etf_tilt;
create policy "public read etf tilt" on public.etf_tilt for select to anon using (true);
grant select on public.etf_tilt to anon, authenticated;

create or replace function public.refresh_etf_tilt()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer;
begin

  create temp table _r on commit drop as
  select symbol, d, adj / lag(adj) over (partition by symbol order by d) - 1 as r
  from public.px_daily;
  delete from _r where r is null;
  create index on _r (symbol, d);
  create index on _r (d);

  create temp table _m on commit drop as select d, r from _r where symbol = '0050';
  create index on _m (d);

  create temp table _t on commit drop as
  select th.theme, x.d, avg(x.r) as r, count(*)::int as members
  from public.themes th join _r x on x.symbol = th.symbol
  group by th.theme, x.d;
  create index on _t (theme, d);

  delete from public.etf_tilt where true;

  insert into public.etf_tilt (symbol, theme, corr, members, days, rk, updated_at)
  select symbol, theme, c, members, days,
         row_number() over (partition by symbol order by c desc nulls last)::int,
         now()
  from (
    select f.symbol, t.theme,
           round(corr(f.r - m.r, t.r - m.r)::numeric, 3) as c,
           round(avg(t.members))::int as members,
           count(*)::int as days
    from _r f
    join _m m on m.d = f.d
    join _t t on t.d = f.d
    join public.etf_perf p on p.symbol = f.symbol and p.bench = '0050'
    group by f.symbol, t.theme
    having count(*) >= 30
  ) s;
  get diagnostics n = row_count;

  perform public.pm_log('etf_tilt', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_etf_tilt() from public, anon;

drop function if exists public.etf_tilts(text, integer);
drop function if exists public.theme_crowding(numeric);

do $do$
begin
  perform cron.unschedule(j) from unnest(array['am-etf-px', 'am-etf-tilt']) j
  where exists (select 1 from cron.job where jobname = j);
end $do$;

drop function if exists public.etf_tilts(text, integer);
drop table if exists public.etf_tilt;
drop table if exists public.px_daily;
drop table if exists public.px_src;

drop function if exists public.refresh_etf_tilt();
drop function if exists public.refresh_px_daily(integer);
drop function if exists public.px_wanted();
