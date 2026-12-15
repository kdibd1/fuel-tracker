-- Existing records stay untouched: NULL means the old app did not record a fill type.
alter table public.fill_ups
  add column if not exists fill_type text
  constraint fill_ups_fill_type_check check (fill_type in ('full', 'partial'));
