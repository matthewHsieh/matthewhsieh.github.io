create table if not exists public.fut_margin (
  symbol      text primary key,
  codes       text,
  name        text,
  tier        text,
  settle_rate numeric,
  mm_rate     numeric,
  im_rate     numeric,
  settle_amt  numeric,
  mm_amt      numeric,
  im_amt      numeric,
  as_of       date,
  src         text,
  updated_at  timestamptz not null default now()
);

alter table public.fut_margin enable row level security;
drop policy if exists "read fut margin" on public.fut_margin;
create policy "read fut margin" on public.fut_margin for select to authenticated using (true);

grant select on public.fut_margin to authenticated;
