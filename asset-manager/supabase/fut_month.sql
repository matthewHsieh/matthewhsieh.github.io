alter table public.futures add column if not exists month text;

comment on column public.futures.month is
  '交割月份 YYYYMM。最後交易日為該月第三個星期三（遇假日順延）。';

