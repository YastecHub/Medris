-- Migration:  0082_campus_reps_stock_log
-- Why:        A shop that sells physical goods (e.g. pastries on campuses) uses people to sell for it, one per campus.
--             The owner needs to see, per person: how much stock they were given, how much they sold, what is left,
--             the money made and the money handed in. This adds the two tables behind the Team page's "Campus reps" tab.
-- Changes:    public.shop_reps (who sells for the shop and where) + public.shop_rep_entries (the stock/money log).
--             Reps do not need a Levromart account. Only the shop owner can see or change these rows (RLS).
-- Applying:   run once by the engineer on production after review. Safe to re-run. Rollback: drop both tables.

create table if not exists public.shop_reps (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  campus text check (campus is null or char_length(campus) <= 80),
  phone text check (phone is null or char_length(phone) <= 30),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists shop_reps_vendor_idx on public.shop_reps (vendor_id);

-- kind: given (stock handed to the rep), sold (units sold), returned (unsold stock brought back),
--       cash (money the rep handed in; qty/unit_price empty, amount filled)
create table if not exists public.shop_rep_entries (
  id uuid primary key default gen_random_uuid(),
  vendor_id uuid not null references public.vendors(id) on delete cascade,
  rep_id uuid not null references public.shop_reps(id) on delete cascade,
  kind text not null check (kind in ('given', 'sold', 'returned', 'cash')),
  product text check (product is null or char_length(product) <= 120),
  qty integer check (qty is null or (qty > 0 and qty <= 100000)),
  unit_price numeric(12, 2) check (unit_price is null or unit_price >= 0),
  amount numeric(14, 2) check (amount is null or amount >= 0),
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  check ((kind = 'cash' and amount is not null) or (kind <> 'cash' and qty is not null))
);
create index if not exists shop_rep_entries_rep_idx on public.shop_rep_entries (rep_id, created_at desc);
create index if not exists shop_rep_entries_vendor_idx on public.shop_rep_entries (vendor_id, created_at desc);

alter table public.shop_reps enable row level security;
alter table public.shop_rep_entries enable row level security;

-- Owner only. The entry's vendor must match the rep's vendor so nobody can cross-write.
drop policy if exists shop_reps_owner on public.shop_reps;
create policy shop_reps_owner on public.shop_reps for all
  using (exists (select 1 from public.vendors v where v.id = shop_reps.vendor_id and v.user_id = auth.uid() and v.deleted_at is null))
  with check (exists (select 1 from public.vendors v where v.id = shop_reps.vendor_id and v.user_id = auth.uid() and v.deleted_at is null));

drop policy if exists shop_rep_entries_owner on public.shop_rep_entries;
create policy shop_rep_entries_owner on public.shop_rep_entries for all
  using (exists (select 1 from public.vendors v where v.id = shop_rep_entries.vendor_id and v.user_id = auth.uid() and v.deleted_at is null))
  with check (
    exists (select 1 from public.vendors v where v.id = shop_rep_entries.vendor_id and v.user_id = auth.uid() and v.deleted_at is null)
    and exists (select 1 from public.shop_reps r where r.id = shop_rep_entries.rep_id and r.vendor_id = shop_rep_entries.vendor_id)
  );
