create or replace function public.bootstrap_me()
returns integer language plpgsql security invoker set search_path = public as $fn$
declare n integer := 0;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;

  if exists (select 1 from public.rules where user_id = auth.uid()) then
    return 0;
  end if;

  insert into public.rules (kind, title, detail, amount, scope, sort, started_on) values
    ('day_one_at_a_time',
     '個股當沖一次只做一檔',
     '手上那檔沖完（買賣相抵歸零）才能開下一檔。同時開兩檔就是注意力不夠，'
     '而注意力不夠正是當沖唯一會致命的地方。期貨當沖不受這條限制。',
     null, 'tw', 1, (now() at time zone 'Asia/Taipei')::date),
    ('day_max_amount',
     '個股當沖每檔上限',
     '單一標的當日買進或賣出金額的上限。這個數字要填「就算完全做錯也還在」的金額，'
     '不是「這檔我很有把握」的金額。到「心得」頁可以改。',
     500000, 'tw', 2, (now() at time zone 'Asia/Taipei')::date),
    ('scale_in',
     '一律分批進出',
     '不論個股或期貨，一律分批。一次全押的問題不是錯了會賠多少，'
     '是對了也學不到東西、錯了沒有第二次判斷的機會。',
     null, 'all', 3, (now() at time zone 'Asia/Taipei')::date),
    ('free',
     '不放空當天強勢的股票',
     '尤其是整個族群一起大漲的時候。要空就等它轉弱再說——'
     '強勢股的逆勢空單沒有停損點可言。族群頁的「今日」可以看今天哪一群在漲，'
     '個股速覽會顯示它從當日低點拉了多少，那個才是判斷強弱的數字。',
     null, 'all', 4, (now() at time zone 'Asia/Taipei')::date);
  get diagnostics n = row_count;

  insert into public.settings (user_id) values (auth.uid())
  on conflict (user_id) do nothing;

  return n;
end $fn$;

revoke all on function public.bootstrap_me() from public, anon;
grant execute on function public.bootstrap_me() to authenticated;
