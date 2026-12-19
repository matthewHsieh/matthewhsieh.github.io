create table if not exists public.opt_settle (
  expiry      text primary key,
  settle_date date not null,
  src         text,
  as_of       date,
  updated_at  timestamptz not null default now()
);

alter table public.opt_settle enable row level security;
drop policy if exists "read opt settle" on public.opt_settle;
create policy "read opt settle" on public.opt_settle for select to authenticated using (true);

grant select on public.opt_settle to authenticated;
