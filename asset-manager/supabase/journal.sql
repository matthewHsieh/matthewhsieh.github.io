create table if not exists public.journal (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  entry_date  date not null default current_date,
  body        text,
  mood        smallint,
  followed    boolean,
  pl_snapshot numeric,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (user_id, entry_date)
);
alter table public.journal enable row level security;
drop policy if exists "own journal" on public.journal;
create policy "own journal" on public.journal for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table if not exists public.rules (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind       text not null,
  title      text not null,
  detail     text,
  amount     numeric,
  scope      text,
  active     boolean not null default true,
  started_on date not null default (now() at time zone 'Asia/Taipei')::date,
  sort       smallint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.rules enable row level security;
drop policy if exists "own rules" on public.rules;
create policy "own rules" on public.rules for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table if not exists public.rule_breaks (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  break_date date not null default current_date,
  kind       text not null,
  detail     text,
  created_at timestamptz not null default now()
);
alter table public.rule_breaks enable row level security;
drop policy if exists "own rule breaks" on public.rule_breaks;
create policy "own rule breaks" on public.rule_breaks for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
create index if not exists rule_breaks_date_idx on public.rule_breaks(user_id, break_date);

create or replace function public.journal_days(p_limit integer default 90)
returns table (
  d date, body text, mood smallint, followed boolean,
  realized numeric, trades integer, day_trades integer,
  opt_pl numeric, breaks integer
) language sql stable security definer set search_path = public as $fn$
  with t as (
    select trade_date as d,
           sum(coalesce(realized_pl, 0))                                   as realized,
           count(*)::int                                                   as trades,
           count(*) filter (where is_day_trade)::int                       as day_trades,
           sum(coalesce(realized_pl, 0)) filter (where market = 'option')  as opt_pl
    from public.trades where user_id = auth.uid() group by trade_date
  ),
  b as (
    select break_date as d, count(*)::int as breaks
    from public.rule_breaks where user_id = auth.uid() group by break_date
  ),
  days as (
    select d from t
    union select entry_date from public.journal where user_id = auth.uid()
    union select d from b
  )
  select x.d, j.body, j.mood, j.followed,
         coalesce(t.realized, 0), coalesce(t.trades, 0), coalesce(t.day_trades, 0),
         coalesce(t.opt_pl, 0), coalesce(b.breaks, 0)
  from days x
  left join t on t.d = x.d
  left join b on b.d = x.d
  left join public.journal j on j.entry_date = x.d and j.user_id = auth.uid()
  order by x.d desc
  limit p_limit;
$fn$;

grant execute on function public.journal_days(integer) to authenticated;
