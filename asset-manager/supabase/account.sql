create or replace function public.delete_me()
returns jsonb
language plpgsql
security definer
set search_path = public, auth, pg_temp
as $$
declare
  uid uuid := auth.uid();
  t   text;
  n   bigint;
  report jsonb := '{}'::jsonb;
begin
  if uid is null then
    raise exception '沒有登入，無法刪除帳號';
  end if;

  for t in
    select c.table_name
    from information_schema.columns c
    join information_schema.tables tb
      on tb.table_schema = c.table_schema and tb.table_name = c.table_name
    where c.table_schema = 'public'
      and c.column_name = 'user_id'
      and tb.table_type = 'BASE TABLE'
    order by c.table_name
  loop
    execute format('delete from public.%I where user_id = $1', t) using uid;
    get diagnostics n = row_count;
    if n > 0 then
      report := report || jsonb_build_object(t, n);
    end if;
  end loop;

  delete from auth.users where id = uid;

  return report;
end $$;

revoke all on function public.delete_me() from public, anon;
grant execute on function public.delete_me() to authenticated;

comment on function public.delete_me() is
  '刪除呼叫者自己的帳號與所有資料。不收參數，只作用在 auth.uid()。';
