-- =============================================================================
-- 0079  Customers can change their own referral code
-- Why:        Every member has a referral code (0078) and the Refer page shows a pen to change it, but
--             set_my_referral_code() (0023) answered "Only shops have a referral code" for a customer.
-- Changes:    1. user_referral_code_history: remembers each change (like vendor_referral_code_history).
--             2. set_my_referral_code(): a shop still changes its shop code; anyone else changes the code on their account.
--                Same rules for both: 4 to 16 letters or digits, capitals ignored, not reserved, not used by ANY shop or
--                member, at most 5 changes a day. The trigger on users (0076) lets a change through because this function
--                runs as the database owner, not as the signed-in person.
-- Roll back:  restore set_my_referral_code() from 0023; drop table public.user_referral_code_history;
-- Approved:   NOT YET. Needs the founder's approval and the backend deployed together with it
--             (docs/DATABASE.md section 3: npm run db:migrate -w medris-backend -- --apply --confirm <host> --only 0079).
--
-- Runs in one transaction with its tracking row. Do not add BEGIN/COMMIT.
-- Once merged, never edit this file: put further changes in a new migration.
-- =============================================================================

create table if not exists public.user_referral_code_history (
  id bigserial primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  old_code text,
  new_code text not null,
  changed_at timestamptz not null default now()
);
alter table public.user_referral_code_history enable row level security;

create or replace function public.set_my_referral_code(p_code text) returns jsonb
  language plpgsql security definer set search_path to 'public' as $$
declare
  c text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v record;
  u record;
begin
  if auth.uid() is null then return jsonb_build_object('ok', false, 'error', 'not_signed_in'); end if;
  if length(c) < 4 or length(c) > 16 then
    return jsonb_build_object('ok', false, 'error', 'bad_length', 'message', 'Use 4 to 16 letters or numbers, no spaces.');
  end if;
  if c in ('VOID', 'LEVROMART', 'LEVROMARTADMIN', 'ADMIN') then
    return jsonb_build_object('ok', false, 'error', 'reserved', 'message', 'That code is not available. Try another.');
  end if;

  select * into v from public.vendors where user_id = auth.uid() and deleted_at is null limit 1;
  if found then
    if c = v.referral_code then return jsonb_build_object('ok', true, 'referral_code', c, 'unchanged', true); end if;
    if exists (select 1 from public.vendors where referral_code = c and id <> v.id)
       or exists (select 1 from public.users where referral_code = c) then
      return jsonb_build_object('ok', false, 'error', 'taken', 'message', 'Someone already uses that code. Try another.');
    end if;
    if (select count(*) from public.vendor_referral_code_history where vendor_id = v.id and changed_at > now() - interval '1 day') >= 5 then
      return jsonb_build_object('ok', false, 'error', 'too_many', 'message', 'You changed it a lot today. Try again tomorrow.');
    end if;
    perform set_config('levro.referral_change', 'on', true);
    update public.vendors set referral_code = c where id = v.id;
    perform set_config('levro.referral_change', 'off', true);
    insert into public.vendor_referral_code_history (vendor_id, old_code, new_code) values (v.id, v.referral_code, c);
    return jsonb_build_object('ok', true, 'referral_code', c);
  end if;

  select id, referral_code into u from public.users where id = auth.uid();
  if not found then return jsonb_build_object('ok', false, 'error', 'not_signed_in'); end if;
  if c = u.referral_code then return jsonb_build_object('ok', true, 'referral_code', c, 'unchanged', true); end if;
  if exists (select 1 from public.vendors where referral_code = c)
     or exists (select 1 from public.users where referral_code = c and id <> u.id) then
    return jsonb_build_object('ok', false, 'error', 'taken', 'message', 'Someone already uses that code. Try another.');
  end if;
  if (select count(*) from public.user_referral_code_history where user_id = u.id and changed_at > now() - interval '1 day') >= 5 then
    return jsonb_build_object('ok', false, 'error', 'too_many', 'message', 'You changed it a lot today. Try again tomorrow.');
  end if;
  update public.users set referral_code = c where id = u.id;
  insert into public.user_referral_code_history (user_id, old_code, new_code) values (u.id, u.referral_code, c);
  return jsonb_build_object('ok', true, 'referral_code', c);
end $$;

revoke all on function public.set_my_referral_code(text) from public;
grant execute on function public.set_my_referral_code(text) to authenticated;
