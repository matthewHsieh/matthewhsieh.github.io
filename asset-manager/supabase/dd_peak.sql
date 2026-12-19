create table if not exists public.dd_peak (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  net        numeric not null,
  total      numeric,
  at         timestamptz not null default now(),
  note       text,
  updated_at timestamptz not null default now()
);
alter table public.dd_peak enable row level security;
drop policy if exists "own rows read" on public.dd_peak;
create policy "own rows read" on public.dd_peak for select to authenticated using (auth.uid() = user_id);
revoke all on public.dd_peak from anon, public;
grant select on public.dd_peak to authenticated;

create or replace function public.pm_net_now(p_uid uuid, out net numeric, out total numeric)
language sql stable security definer set search_path = public as $$
  with r as (select coalesce((select st.usd_twd from public.settings st where st.user_id = p_uid), 32) as rate),
  v as (
    select
      coalesce((select sum(x.shares * x.price) from public.stocks x where x.user_id = p_uid), 0)
      + coalesce((select sum(x.shares * x.price_usd) from public.us_stocks x where x.user_id = p_uid), 0) * r.rate
      + coalesce((select sum(x.lots * 1000 * x.price) from public.warrants x where x.user_id = p_uid), 0)
      + coalesce((select sum(x.amount * case when x.currency = 'USD' then r.rate else 1 end)
                  from public.balances x where x.user_id = p_uid and x.kind in ('cash', 'futures_equity')), 0) as total,
      coalesce((select sum(x.amount * case when x.currency = 'USD' then r.rate else 1 end)
                from public.balances x where x.user_id = p_uid and x.kind = 'liability'), 0) as liab
    from r
  )
  select round(v.total - v.liab, 2), round(v.total, 2) from v;
$$;
revoke all on function public.pm_net_now(uuid) from public, anon, authenticated;

create or replace function public.dd_active(p_uid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.rules r where r.user_id = p_uid and r.kind = 'dd_guard' and r.active
                 and coalesce(r.started_on, '1900-01-01'::date) <= (now() at time zone 'Asia/Taipei')::date);
$$;
revoke all on function public.dd_active(uuid) from public, anon, authenticated;

create or replace function public.dd_bump(p_uid uuid, p_net numeric, p_total numeric, p_note text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_net is null or not public.dd_active(p_uid) then return; end if;
  insert into public.dd_peak (user_id, net, total, at, note)
  values (p_uid, p_net, p_total, now(), p_note)
  on conflict (user_id) do update
    set net = excluded.net, total = excluded.total, at = excluded.at, note = excluded.note, updated_at = now()
    where excluded.net > public.dd_peak.net;
end $$;
revoke all on function public.dd_bump(uuid, numeric, numeric, text) from public, anon, authenticated;

create or replace function public.dd_on_balances()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  uid uuid := coalesce(new.user_id, old.user_id);
  delta numeric := 0;
  rate numeric;
  n record;
begin
  if not public.dd_active(uid) then return null; end if;
  if tg_op in ('INSERT', 'UPDATE') and new.kind = 'liability' and new.name like '%卡費%' then
    delta := new.amount - case when tg_op = 'UPDATE' and old.kind = 'liability' and old.name like '%卡費%'
                               then old.amount else 0 end;
    if delta > 0 then
      select coalesce((select st.usd_twd from public.settings st where st.user_id = uid), 32) into rate;
      if new.currency = 'USD' then delta := delta * rate; end if;
      update public.dd_peak
         set net = net - delta, updated_at = now(),
             note = left(coalesce(note, '') || format(' ／%s 補記%s %s，最高點同步扣掉',
                         (now() at time zone 'Asia/Taipei')::date, new.name, round(delta)), 500)
       where user_id = uid;
    end if;
  end if;
  select * into n from public.pm_net_now(uid);
  perform public.dd_bump(uid, n.net, n.total, 'balances 更新');
  return null;
end $$;
revoke all on function public.dd_on_balances() from public, anon, authenticated;
drop trigger if exists dd_track_balances on public.balances;
create trigger dd_track_balances after insert or update or delete on public.balances
  for each row execute function public.dd_on_balances();

create or replace function public.dd_on_snapshots()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.snap_date >= coalesce((select max(r.started_on) from public.rules r
                                 where r.user_id = new.user_id and r.kind = 'dd_guard' and r.active), '9999-12-31'::date) then
    perform public.dd_bump(new.user_id, new.net_assets, new.total_assets, format('快照 %s', new.snap_date));
  end if;
  return null;
end $$;
revoke all on function public.dd_on_snapshots() from public, anon, authenticated;
drop trigger if exists dd_track_snapshots on public.snapshots;
create trigger dd_track_snapshots after insert or update of net_assets on public.snapshots
  for each row execute function public.dd_on_snapshots();
