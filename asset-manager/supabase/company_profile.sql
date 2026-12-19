
create table if not exists public.company_profile (
  symbol     text primary key,
  name       text,
  business   text,
  as_of      date,
  updated_at timestamptz not null default now()
);
alter table public.company_profile enable row level security;
drop policy if exists "read company profile" on public.company_profile;
create policy "read company profile" on public.company_profile for select to authenticated using (true);

create or replace function public.pm_post(p_url text, p_body text)
returns text language plpgsql security definer set search_path = public, extensions as $fn$
declare body text;
begin
  perform extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT', '20');
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT', '60');
  select content into body from extensions.http((
    'POST',
    p_url,
    array[extensions.http_header('User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36')],
    'application/x-www-form-urlencoded',
    p_body)::extensions.http_request);
  return body;
end $fn$;

revoke all on function public.pm_post(text, text) from public, anon;

create or replace function public.pm_mops_business(p_html text)
returns text language sql immutable as $$
  select nullif(btrim(regexp_replace(
           regexp_replace(
             regexp_replace(
               (regexp_match(p_html, '主要經營業務</th>\s*?<td[^>]*?>(.*?)(?:</td>|<tr|<th)'))[1],
               '<br\s*/?>', '、', 'gi'),
             '<[^>]+>', '', 'g'),
           '&nbsp;?|&amp;|\s+', ' ', 'g')), '');
$$;

create or replace function public.refresh_company_profiles(p_limit integer default 40)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; html text; biz text; total integer := 0;
begin
  perform set_config('statement_timeout', '900s', true);

  for r in
    select u.symbol, u.name
    from public.stock_universe u
    left join public.company_profile c on c.symbol = u.symbol
    where u.market = 'tw'
    order by (c.business is not null), c.updated_at nulls first
    limit p_limit
  loop
    begin
      perform pg_sleep(1.5);
      html := public.pm_post('https://mopsov.twse.com.tw/mops/web/ajax_t05st03',
        'encodeURIComponent=1&step=1&firstin=1&off=1&queryName=co_id&inpuType=co_id'
        || '&TYPEK=all&co_id=' || r.symbol);
      biz := public.pm_mops_business(html);
      insert into public.company_profile (symbol, name, business, as_of, updated_at)
      values (r.symbol, r.name, biz, current_date, now())
      on conflict (symbol) do update
        set name = coalesce(excluded.name, company_profile.name),
            business = coalesce(excluded.business, company_profile.business),
            as_of = excluded.as_of, updated_at = now();
      if biz is not null then total := total + 1; end if;
    exception when others then
      perform public.pm_log('profile ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('company_profile', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_company_profiles(integer) from public, anon;


alter table public.company_profile add column if not exists market text not null default 'tw';

create or replace function public.pm_sa_desc(p_body text)
returns text language sql immutable as $$
  with h as (
    select replace(replace(coalesce(p_body, ''), chr(92) || 'u003C', '<'),
                   chr(92) || 'u003E', '>') as s
  ),
  paras as (
    select rn, regexp_replace(m[1], '<[^>]*>', '', 'g') as txt
    from h, regexp_matches(h.s, '<p>(.*?)</p>', 'g') with ordinality as t(m, rn)
    where rn <= 3
  )
  select nullif(btrim(left(string_agg(txt, ' ' order by rn), 900)), '') from paras;
$$;

create or replace function public.refresh_us_profiles(p_limit integer default 150)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; biz text; total integer := 0;
begin
  perform set_config('statement_timeout', '900s', true);

  for r in
    select u.symbol, u.name
    from public.stock_universe u
    left join public.company_profile c on c.symbol = u.symbol
    where u.market = 'us' and u.symbol ~ '^[A-Z]{1,5}$'
    order by (c.business is not null), c.updated_at nulls first
    limit p_limit
  loop
    begin
      body := public.pm_fetch('https://stockanalysis.com/stocks/'
                              || lower(r.symbol) || '/company/__data.json');
      biz := public.pm_sa_desc(body);
      insert into public.company_profile (symbol, market, name, business, as_of, updated_at)
      values (r.symbol, 'us', r.name, biz, current_date, now())
      on conflict (symbol) do update
        set market = 'us',
            name = coalesce(excluded.name, company_profile.name),
            business = coalesce(excluded.business, company_profile.business),
            as_of = excluded.as_of, updated_at = now();
      if biz is not null then total := total + 1; end if;
    exception when others then
      perform public.pm_log('us_profile ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('us_profile', total, true, null);
  return total;
end $fn$;

revoke all on function public.refresh_us_profiles(integer) from public, anon;

alter table public.company_profile add column if not exists biz_src text;

update public.company_profile set biz_src = case when market = 'us' then 'sa' else 'mops' end
where business is not null and biz_src is null;

create or replace function public.pm_yahoo_business(p_body text)
returns text language sql immutable as $fn$
  select nullif(btrim(regexp_replace(
           regexp_replace((regexp_match(p_body,
             '主要經營業務</span></span><div[^>]*?>(.*?)</div>'))[1],
             '<[^>]*?>', '', 'g'),
           '[\r\n]+', '・', 'g')), '');
$fn$;

create or replace function public.refresh_business_yahoo(p_limit integer default 40)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; biz text; n integer := 0;
begin
  for r in
    select u.symbol,
           case when m.exch = 'tpex' then '.TWO' else '.TW' end as suffix
    from public.stock_universe u
    left join public.company_profile c on c.symbol = u.symbol
    left join public.market_prices m on m.market = 'tw' and m.symbol = u.symbol
    where u.market = 'tw'
      and (c.business is null or c.biz_src in ('yahoo', 'yahoo-none'))
      and (c.updated_at is null or c.updated_at < now() - interval '30 days')
    order by c.updated_at nulls first
    limit p_limit
  loop
    begin
      body := public.pm_fetch('https://tw.stock.yahoo.com/quote/' || r.symbol || r.suffix || '/profile');
      biz := public.pm_yahoo_business(body);
      if biz is not null then
        insert into public.company_profile (symbol, market, business, biz_src, as_of, updated_at)
        values (r.symbol, 'tw', biz, 'yahoo', current_date, now())
        on conflict (symbol) do update
          set business = case when company_profile.biz_src = 'mops'
                              then company_profile.business else excluded.business end,
              biz_src  = case when company_profile.biz_src = 'mops' then 'mops' else 'yahoo' end,
              updated_at = now();
        n := n + 1;
      else
        insert into public.company_profile (symbol, market, biz_src, updated_at)
        values (r.symbol, 'tw', 'yahoo-none', now())
        on conflict (symbol) do update set updated_at = now();
      end if;
      perform pg_sleep(0.3);
    exception when others then
      perform public.pm_log('biz_yahoo ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;

  perform public.pm_log('biz_yahoo', n, true, null);
  return n;
end $fn$;

revoke all on function public.refresh_business_yahoo(integer) from public, anon;
revoke all on function public.pm_yahoo_business(text) from public, anon;

do $do$
begin
  perform cron.unschedule(j) from unnest(array['am-biz-1','am-biz-2','am-biz-3','am-biz-4']) j
  where exists (select 1 from cron.job where jobname = j);
  perform cron.schedule('am-biz-1', '10 16 * * *', $c$select public.refresh_business_yahoo(60)$c$);
  perform cron.schedule('am-biz-2', '10 18 * * *', $c$select public.refresh_business_yahoo(60)$c$);
  perform cron.schedule('am-biz-3', '10 20 * * *', $c$select public.refresh_business_yahoo(60)$c$);
  perform cron.schedule('am-biz-4', '10 22 * * *', $c$select public.refresh_business_yahoo(60)$c$);
end $do$;

create or replace function public.refresh_business_list(p_symbols text[], p_limit integer default 55)
returns integer language plpgsql security definer set search_path = public, extensions as $fn$
declare r record; body text; biz text; n integer := 0;
begin
  for r in
    select u.symbol,
           case when m.exch = 'tpex' then '.TWO' else '.TW' end as suffix
    from public.stock_universe u
    left join public.company_profile c on c.symbol = u.symbol
    left join public.market_prices m on m.market = 'tw' and m.symbol = u.symbol
    where u.market = 'tw' and u.symbol = any(p_symbols)
      and c.business is null
    limit p_limit
  loop
    begin
      body := public.pm_fetch('https://tw.stock.yahoo.com/quote/' || r.symbol || r.suffix || '/profile');
      biz := public.pm_yahoo_business(body);
      if biz is not null then
        insert into public.company_profile (symbol, market, business, biz_src, as_of, updated_at)
        values (r.symbol, 'tw', biz, 'yahoo', current_date, now())
        on conflict (symbol) do update
          set business = case when company_profile.biz_src = 'mops'
                              then company_profile.business else excluded.business end,
              biz_src  = case when company_profile.biz_src = 'mops' then 'mops' else 'yahoo' end,
              updated_at = now();
        n := n + 1;
      else
        insert into public.company_profile (symbol, market, biz_src, updated_at)
        values (r.symbol, 'tw', 'yahoo-none', now())
        on conflict (symbol) do update set updated_at = now();
      end if;
      perform pg_sleep(0.2);
    exception when others then
      perform public.pm_log('biz_list ' || r.symbol, 0, false, sqlerrm);
    end;
  end loop;
  return n;
end $fn$;

revoke all on function public.refresh_business_list(text[], integer) from public, anon;
