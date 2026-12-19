drop policy if exists "read risk stats" on public.risk_stats;
create policy "read risk stats" on public.risk_stats for select to authenticated, anon using (true);

grant execute on function
  public.top_ratio(integer, text, integer, numeric, text[], numeric, integer, numeric) to anon;
grant execute on function
  public.drop_hits(numeric, numeric, integer, text, integer, numeric, text[]) to anon;
grant execute on function public.pm_industry_of(text, text) to anon;
