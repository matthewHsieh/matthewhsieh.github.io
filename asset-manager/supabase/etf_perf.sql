
create table if not exists public.etf_perf (
  symbol      text primary key,
  first_day   date,
  last_day    date,
  days        integer,
  first_price numeric,
  last_price  numeric,
  ret         numeric,
  bench       text,
  bench_ret   numeric,
  bench_corr  numeric,
  excess      numeric,
  updated_at  timestamptz not null default now()
);
alter table public.etf_perf add column if not exists bench text;
alter table public.etf_perf add column if not exists bench_corr numeric;
alter table public.etf_perf enable row level security;
drop policy if exists "read etf perf" on public.etf_perf;
create policy "read etf perf" on public.etf_perf for select to authenticated using (true);
drop policy if exists "public read etf perf" on public.etf_perf;
create policy "public read etf perf" on public.etf_perf for select to anon using (true);
grant select on public.etf_perf to anon, authenticated;

drop function if exists public.pm_yahoo_series(text);
create or replace function public.pm_yahoo_series(p_body text)
returns table (d date, close numeric, adj numeric)
language sql immutable as $fn$
  with j as (select p_body::jsonb as b),
  t as (select x.ts, x.rn from j,
        jsonb_array_elements(b -> 'chart' -> 'result' -> 0 -> 'timestamp')
          with ordinality as x(ts, rn)),
  c as (select y.px, y.rn from j,
        jsonb_array_elements(b -> 'chart' -> 'result' -> 0
          -> 'indicators' -> 'quote' -> 0 -> 'close')
          with ordinality as y(px, rn)),
  a as (select z.px, z.rn from j,
        jsonb_array_elements(coalesce(b -> 'chart' -> 'result' -> 0
          -> 'indicators' -> 'adjclose' -> 0 -> 'adjclose', '[]'::jsonb))
          with ordinality as z(px, rn))
  select to_timestamp((t.ts)::text::bigint)::date,
         (c.px)::text::numeric,
         case when jsonb_typeof(a.px) = 'number' and (a.px)::text::numeric > 0
              then (a.px)::text::numeric else (c.px)::text::numeric end
  from t join c on c.rn = t.rn left join a on a.rn = t.rn
  where jsonb_typeof(c.px) = 'number' and (c.px)::text::numeric > 0;
$fn$;

create or replace function public.refresh_etf_perf()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare
  r record; body text; n integer := 0; y_sym text;
  f_day date; l_day date; cnt integer;
  f_px numeric; l_px numeric; f_adj numeric; l_adj numeric;
  b_sym text; b_corr numeric; b_f numeric; b_l numeric;
begin

  create temp table _bench (bsym text, d date, adj numeric, primary key (bsym, d)) on commit drop;
  create temp table _px (d date, close numeric, adj numeric) on commit drop;

  for r in select * from (values ('0050'), ('00662'), ('00646')) v(k) loop
    begin
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || r.k || '.TW?interval=1d&range=2y');
      insert into _bench select r.k, d, adj from public.pm_yahoo_series(body)
      on conflict do nothing;
    exception when others then
      perform public.pm_log('etf_perf bench ' || r.k, 0, false, sqlerrm);
    end;
  end loop;
  if (select count(distinct bsym) from _bench) < 3 then
    perform public.pm_log('etf_perf', 0, false, 'benchmark incomplete');
    return 0;
  end if;

  for r in select symbol, name, benchmark from public.active_etf order by symbol loop
    begin
      delete from _px where true;
      b_sym := null;
      y_sym := r.symbol || '.TW';
      body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                              || y_sym || '?interval=1d&range=2y');
      insert into _px select * from public.pm_yahoo_series(body);
      if (select count(*) from _px) < 20 then
        y_sym := r.symbol || '.TWO';
        body := public.pm_fetch('https://query1.finance.yahoo.com/v8/finance/chart/'
                                || y_sym || '?interval=1d&range=2y');
        delete from _px where true;
        insert into _px select * from public.pm_yahoo_series(body);
      end if;

      select min(d), max(d), count(*) into f_day, l_day, cnt from _px;
      if cnt < 20 then continue; end if;
      select close, adj into f_px, f_adj from _px order by d limit 1;
      select close, adj into l_px, l_adj from _px order by d desc limit 1;

      select bsym, cr into b_sym, b_corr from (
        select b.bsym,
               corr(f.r, b.r) as cr,
               count(*) as n
        from (select d, adj / lag(adj) over (order by d) - 1 as r from _px) f
        join (select bsym, d, adj / lag(adj) over (partition by bsym order by d) - 1 as r
              from _bench) b on b.d = f.d
        where f.r is not null and b.r is not null
        group by b.bsym
        having count(*) >= 20
      ) s order by cr desc nulls last limit 1;
      if b_sym is null then continue; end if;

      if r.benchmark ~ '臺灣|台灣' then b_sym := '0050';
      elsif r.name ~ '那斯達克|NASDAQ|ARK' then b_sym := '00662';
      elsif r.name ~ 'S&P|標普' then b_sym := '00646';
      elsif r.name ~ '美國|美股' then b_sym := '00662';
      elsif r.name ~ '台灣|臺灣|台股' then b_sym := '0050';
      end if;
      select adj into b_f from _bench where bsym = b_sym and d >= f_day order by d limit 1;
      select adj into b_l from _bench where bsym = b_sym and d <= l_day order by d desc limit 1;

      insert into public.etf_perf (symbol, first_day, last_day, days, first_price, last_price,
                                   ret, bench, bench_corr, bench_ret, excess, updated_at)
      values (r.symbol, f_day, l_day, cnt, f_px, l_px,
              round(l_adj / f_adj - 1, 4), b_sym, round(b_corr, 3),
              case when b_f > 0 then round(b_l / b_f - 1, 4) end,
              case when b_f > 0 then round((l_adj / f_adj) - (b_l / b_f), 4) end,
              now())
      on conflict (symbol) do update
        set first_day = excluded.first_day, last_day = excluded.last_day, days = excluded.days,
            first_price = excluded.first_price, last_price = excluded.last_price,
            ret = excluded.ret, bench = excluded.bench, bench_corr = excluded.bench_corr,
            bench_ret = excluded.bench_ret,
            excess = excluded.excess, updated_at = now();
      n := n + 1;
    exception when others then
      perform public.pm_log('etf_perf ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('etf_perf', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_etf_perf() from public, anon;

drop function if exists public.active_etf_perf();
create or replace function public.active_etf_perf()
returns table (symbol text, name text, issuer text, scope text, listed_on date,
               days integer, price numeric, ret numeric, bench text, bench_corr numeric,
               bench_ret numeric, excess numeric, vol numeric, beats boolean)
language sql stable security definer set search_path = public as $fn$
  select e.symbol, e.name, e.issuer,
         case p.bench when '0050' then 'tw' when '00662' then 'us'
                      when '00646' then 'global' else e.scope end,
         e.listed_on,
         p.days, coalesce(m.price, p.last_price), p.ret, p.bench, p.bench_corr,
         p.bench_ret, p.excess, k.vol,
         case when p.excess is not null then p.excess > 0 end
  from public.active_etf e
  left join public.etf_perf p on p.symbol = e.symbol
  left join public.market_prices m on m.market = 'tw' and m.symbol = e.symbol
  left join public.risk_stats k on k.symbol = e.symbol
  order by p.excess desc nulls last, e.symbol;
$fn$;

grant execute on function public.active_etf_perf() to anon, authenticated;
