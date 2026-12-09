-- Preserve existing renter identities when a phone-only signup uses an old contact.
create or replace function public.guard_customer_login_phone()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if nullif(new.phone, '') is null then return new; end if;
  if tg_op = 'UPDATE' and new.phone is not distinct from old.phone
      and new.email is not distinct from old.email then return new; end if;
  if exists (select 1 from public.profiles where id = new.id and role <> 'client')
     or exists (select 1 from public.merchant_memberships where active and lower(email) = lower(new.email)) then
    raise exception 'Phone sign-in is available for renter accounts.';
  end if;
  if exists (
    select 1 from public.profiles p where p.id <> new.id
      and public.rentmect_normalize_phone(p.phone) = public.rentmect_normalize_phone(new.phone)
  ) then
    raise exception 'Use email sign-in or contact the office.';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_customer_login_phone() from public, anon, authenticated;
create trigger guard_customer_login_phone before insert or update of phone, email on auth.users
for each row execute function public.guard_customer_login_phone();

-- Update verification only for the current owner and the contact they actually saved.
create or replace function public.confirm_my_login_phone_contact()
returns public.profiles language plpgsql security definer set search_path = '' as $$
declare
  result public.profiles;
begin
  update public.profiles p
  set phone_verified = true, phone_verified_at = now(),
      phone_verification_method = 'supabase_auth', phone_verification_updated_at = now()
  from auth.users u
  where u.id = auth.uid() and p.id = u.id and u.phone_confirmed_at is not null
    and public.rentmect_normalize_phone(p.phone) = public.rentmect_normalize_phone(u.phone)
  returning p.* into result;
  if result.id is null then raise exception 'The saved contact must match your confirmed sign-in phone.'; end if;
  return result;
end;
$$;
revoke all on function public.confirm_my_login_phone_contact() from public, anon;
grant execute on function public.confirm_my_login_phone_contact() to authenticated;
