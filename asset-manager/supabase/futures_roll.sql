create table if not exists public.fut_months (
  code       text not null,
  ym         text not null,
  settle     numeric,
  last       numeric,
  volume     numeric,
  oi         numeric,
  as_of      date,
  updated_at timestamptz not null default now(),
  primary key (code, ym)
);
alter table public.fut_months enable row level security;
drop policy if exists "read fut months" on public.fut_months;
create policy "read fut months" on public.fut_months for select to authenticated using (true);

create or replace function public.refresh_fut_months()
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare n integer := 0; body text; payload jsonb;
begin
  perform set_config('statement_timeout', '120s', true);
  begin
    body := public.pm_fetch('https://openapi.taifex.com.tw/v1/DailyMarketReportFut');
    begin payload := body::jsonb; exception when others then payload := null; end;
    if payload is null then
      perform public.pm_log('fut_months', 0, false, '回傳不是 JSON');
      return 0;
    end if;

    insert into public.fut_months (code, ym, settle, last, volume, oi, as_of, updated_at)
    select upper(btrim(e ->> 'Contract')),
           btrim(e ->> 'ContractMonth(Week)'),
           coalesce(public.pm_num(e ->> 'SettlementPrice'), public.pm_num(e ->> 'Last')),
           public.pm_num(e ->> 'Last'),
           coalesce(public.pm_num(e ->> 'Volume'), 0),
           coalesce(public.pm_num(e ->> 'OpenInterest'), 0),
           to_date(regexp_replace(e ->> 'Date', '[^0-9]', '', 'g'), 'YYYYMMDD'),
           now()
    from jsonb_array_elements(payload) e
    where btrim(e ->> 'TradingSession') = '一般'
      and btrim(e ->> 'ContractMonth(Week)') ~ '^[0-9]{6}$'
      and coalesce(public.pm_num(e ->> 'SettlementPrice'),
                   public.pm_num(e ->> 'Last')) > 0
    on conflict (code, ym) do update
      set settle = excluded.settle, last = excluded.last, volume = excluded.volume,
          oi = excluded.oi, as_of = excluded.as_of, updated_at = now();
    get diagnostics n = row_count;
    perform public.pm_log('fut_months', n, true, null);
  exception when others then
    perform public.pm_log('fut_months', 0, false, sqlerrm);
  end;
  return n;
end $fn$;

revoke all on function public.refresh_fut_months() from public, anon;

create or replace function public.roll_quote(p_symbol text, p_kind text default 'stock')
returns table (code text, near_ym text, near_px numeric, near_oi numeric,
               far_ym text, far_px numeric, far_oi numeric,
               spread numeric, as_of date)
language sql stable security definer set search_path = public as $fn$
  with c as (
    select case when p_kind = 'stock'
                then (select f.code || 'F' from public.fut_codes f
                       where f.symbol = upper(btrim(p_symbol)))
                else upper(btrim(p_symbol)) end as code
  ),
  m as (
    select fm.ym, fm.settle, fm.oi, fm.as_of,
           row_number() over (order by fm.ym) as rn
    from public.fut_months fm, c
    where fm.code = c.code and fm.settle > 0
  )
  select c.code,
         n.ym, n.settle, n.oi,
         f.ym, f.settle, f.oi,
         case when n.settle is not null and f.settle is not null
              then round(f.settle - n.settle, 4) end,
         n.as_of
  from c
  left join m n on n.rn = 1
  left join m f on f.rn = 2;
$fn$;

grant execute on function public.roll_quote(text, text) to authenticated;
