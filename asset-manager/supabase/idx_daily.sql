create table if not exists public.idx_daily (
  d          date primary key,
  open       numeric,
  high       numeric,
  low        numeric,
  close      numeric,
  prev_close numeric,
  updated_at timestamptz not null default now()
);

alter table public.idx_daily enable row level security;
drop policy if exists "read idx daily" on public.idx_daily;
create policy "read idx daily" on public.idx_daily for select to anon, authenticated using (true);
revoke all on public.idx_daily from anon, authenticated;
grant select on public.idx_daily to anon, authenticated;

create or replace function public.idx_daily_from_live()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  day date;
begin
  if new.market <> 'idx' or upper(new.symbol) <> 'TAIEX' or new.price is null or new.at is null then
    return new;
  end if;
  day := (new.at at time zone 'Asia/Taipei')::date;
  insert into public.idx_daily as x (d, open, high, low, close, prev_close, updated_at)
  values (day, new.open, coalesce(new.high, new.price), coalesce(new.low, new.price), new.price,
          case when new.chg is not null then new.price - new.chg end, now())
  on conflict (d) do update set
    open       = coalesce(excluded.open, x.open),
    high       = greatest(x.high, excluded.high),
    low        = least(x.low, excluded.low),
    close      = excluded.close,
    prev_close = coalesce(excluded.prev_close, x.prev_close),
    updated_at = now();
  return new;
end;
$$;

revoke execute on function public.idx_daily_from_live() from public, anon, authenticated;

drop trigger if exists idx_daily_from_live on public.market_live;
create trigger idx_daily_from_live
  after insert or update on public.market_live
  for each row execute function public.idx_daily_from_live();
