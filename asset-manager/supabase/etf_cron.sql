do $do$
begin
  perform cron.unschedule(j) from unnest(array[
    'am-etf-list', 'am-etf-px', 'am-etf-perf', 'am-etf-tilt']) j
  where exists (select 1 from cron.job where jobname = j);

  perform cron.schedule('am-etf-list', '0 12 * * 1',
    $c$select public.refresh_active_etf()$c$);

  perform cron.schedule('am-etf-perf', '25 12 * * 1-5',
    $c$select public.refresh_etf_perf()$c$);
end $do$;

do $do$
begin
  perform cron.unschedule(j) from unnest(array['am-etf-shares', 'am-etf-hold']) j
  where exists (select 1 from cron.job where jobname = j);

  perform cron.schedule('am-etf-shares', '2 12 * * 1',
    $c$select public.refresh_stock_shares()$c$);

  perform cron.schedule('am-etf-hold', '20 12 * * 1-5',
    $c$select public.refresh_etf_holdings()$c$);
end $do$;
