create table if not exists public.risk_stats (
  symbol      text primary key,
  vol         numeric,
  cagr        numeric,
  ratio       numeric,
  mdd         numeric,
  vol1y       numeric,
  days        integer,
  as_of       date,
  updated_at  timestamptz not null default now()
);
alter table public.risk_stats add column if not exists hi52 numeric;
alter table public.risk_stats add column if not exists lo52 numeric;
alter table public.risk_stats add column if not exists hi3y numeric;
alter table public.risk_stats add column if not exists lo3y numeric;
alter table public.risk_stats add column if not exists last numeric;
alter table public.risk_stats enable row level security;
drop policy if exists "read risk stats" on public.risk_stats;
create policy "read risk stats" on public.risk_stats for select to authenticated using (true);

drop function if exists public.pm_risk_calc(text);
create or replace function public.pm_risk_calc(p_body text)
returns table (vol numeric, cagr numeric, ratio numeric, mdd numeric,
               vol1y numeric, days integer,
               hi52 numeric, lo52 numeric, hi3y numeric, lo3y numeric, last numeric)
language plpgsql immutable as $fn$
declare
  arr jsonb; e jsonb;
  p numeric; prev numeric := null;
  n integer := 0;
  s double precision := 0; s2 double precision := 0;
  s1 double precision := 0; s21 double precision := 0; n1 integer := 0;
  first_p numeric := null; last_p numeric := null;
  peak numeric := null; dd numeric := 0; worst numeric := 0;
  h52 numeric := null; l52 numeric := null;
  h3 numeric := null; l3 numeric := null;
  total integer; idx integer := 0; cut integer;
  r double precision; sd double precision; sd1 double precision;
begin
  arr := (p_body::jsonb) -> 'chart' -> 'result' -> 0 -> 'indicators' -> 'quote' -> 0 -> 'close';
  if jsonb_typeof(arr) <> 'array' then return; end if;
  total := jsonb_array_length(arr);
  cut := greatest(total - 252, 0);

  for e in select * from jsonb_array_elements(arr) loop
    idx := idx + 1;
    if jsonb_typeof(e) <> 'number' then continue; end if;
    p := e::text::numeric;
    if p <= 0 then continue; end if;
    if first_p is null then first_p := p; peak := p; end if;
    last_p := p;
    if peak < p then peak := p; end if;
    if h3 is null or p > h3 then h3 := p; end if;
    if l3 is null or p < l3 then l3 := p; end if;
    if idx > cut then
      if h52 is null or p > h52 then h52 := p; end if;
      if l52 is null or p < l52 then l52 := p; end if;
    end if;
    dd := p / peak - 1;
    if dd < worst then worst := dd; end if;
    if prev is not null then
      r := ln(p / prev);
      n := n + 1; s := s + r; s2 := s2 + r * r;
      if idx > cut then
        n1 := n1 + 1; s1 := s1 + r; s21 := s21 + r * r;
      end if;
    end if;
    prev := p;
  end loop;

  if n < 200 or first_p is null or last_p is null then return; end if;

  sd := sqrt((s2 - s * s / n) / (n - 1));
  vol := round((sd * sqrt(252.0))::numeric, 4);
  if n >= 500 then
    cagr := round((power(last_p / first_p, 252.0 / n) - 1)::numeric, 4);
    ratio := case when vol > 0 then round(cagr / vol, 2) end;
  end if;
  mdd := round(worst, 4);
  if n1 > 30 then
    sd1 := sqrt((s21 - s1 * s1 / n1) / (n1 - 1));
    vol1y := round((sd1 * sqrt(252.0))::numeric, 4);
  end if;
  days := n;
  hi52 := h52; lo52 := l52; hi3y := h3; lo3y := l3; last := last_p;
  return next;
exception when others then
  return;
end $fn$;

create or replace function public.refresh_risk_stats(p_limit integer default 400)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; suffix text; total integer := 0; got integer;
begin
  perform set_config('statement_timeout', '900s', true);

  for r in
    select s.symbol, coalesce(v.src, 'twse') as src
    from (
      select symbol from public.stock_universe where market = 'tw'
      union select symbol from public.active_etf
      union select symbol from public.themes
      union select upper(btrim(symbol)) from public.stocks
      union select upper(btrim(symbol)) from public.futures where kind = 'stock' and symbol is not null
      union select upper(btrim(underlying)) from public.warrants where underlying is not null
    ) s
    left join public.valuation v on v.symbol = s.symbol
    left join public.risk_stats k on k.symbol = s.symbol
    where s.symbol ~ '^[0-9]{4,6}[A-Z]?$'
    order by k.updated_at nulls first
    limit p_limit
  loop
    suffix := case when r.src = 'tpex' then '.TWO' else '.TW' end;
    begin
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || r.symbol || suffix || '?interval=1d&range=3y');
      insert into public.risk_stats (symbol, vol, cagr, ratio, mdd, vol1y, days,
                                     hi52, lo52, hi3y, lo3y, last, as_of, updated_at)
      select r.symbol, c.vol, c.cagr, c.ratio, c.mdd, c.vol1y, c.days,
             c.hi52, c.lo52, c.hi3y, c.lo3y, c.last, current_date, now()
      from public.pm_risk_calc(body) c
      on conflict (symbol) do update
        set vol = excluded.vol, cagr = excluded.cagr, ratio = excluded.ratio,
            mdd = excluded.mdd, vol1y = excluded.vol1y, days = excluded.days,
            hi52 = excluded.hi52, lo52 = excluded.lo52,
            hi3y = excluded.hi3y, lo3y = excluded.lo3y, last = excluded.last,
            as_of = excluded.as_of, updated_at = now();
      get diagnostics got = row_count;
      total := total + got;
      if got = 0 then
        insert into public.risk_stats (symbol, days, as_of, updated_at)
        values (r.symbol, 0, current_date, now())
        on conflict (symbol) do update set updated_at = now();
      end if;
    exception when others then
      perform public.pm_log('risk ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  begin
    body := public.pm_fetch(
      'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?interval=1d&range=3y');
    insert into public.risk_stats (symbol, vol, cagr, ratio, mdd, vol1y, days,
                                  hi52, lo52, hi3y, lo3y, last, as_of, updated_at)
    select 'TAIEX', c.vol, c.cagr, c.ratio, c.mdd, c.vol1y, c.days,
           c.hi52, c.lo52, c.hi3y, c.lo3y, c.last, current_date, now()
    from public.pm_risk_calc(body) c
    on conflict (symbol) do update
      set vol = excluded.vol, cagr = excluded.cagr, ratio = excluded.ratio,
          mdd = excluded.mdd, vol1y = excluded.vol1y, days = excluded.days,
          hi52 = excluded.hi52, lo52 = excluded.lo52,
          hi3y = excluded.hi3y, lo3y = excluded.lo3y, last = excluded.last,
          as_of = excluded.as_of, updated_at = now();
  exception when others then
    perform public.pm_log('risk TAIEX', 0, false, sqlerrm);
  end;

  perform public.pm_log('risk_stats', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_risk_stats(integer) from public, anon;
