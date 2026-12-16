set local lock_timeout = '3s';

alter table public.profiles
  drop constraint profiles_identity_verification_status_check,
  add constraint profiles_identity_verification_status_check check (
    identity_verification_status in ('unverified','requires_input','processing',
      'verified','canceled','redacted','configuration_required')
  );

-- Normal profile edits already clear the session. Also cover direct DOB corrections.
create function public.invalidate_changed_stripe_dob() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.stripe_identity_verification_session_id := null;
  new.identity_verification_status := 'unverified';
  new.identity_verified_at := null;
  new.identity_verification_error_code := 'profile_details_changed';
  new.identity_verification_updated_at := now();
  return new;
end;
$$;
revoke all on function public.invalidate_changed_stripe_dob() from public, anon, authenticated;
create trigger invalidate_changed_stripe_dob before update of date_of_birth on public.profiles
for each row when (old.date_of_birth is distinct from new.date_of_birth
  and new.stripe_identity_verification_session_id is not null
  and new.identity_verification_method is distinct from 'admin_in_person')
execute function public.invalidate_changed_stripe_dob();

-- A profile flag alone isn't proof. Require the system's successful DOB comparison
-- for this exact session and exclude changes since that comparison.
create function public.has_verified_stripe_identity(p_user uuid, p_session text, p_live boolean)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    join public.admin_audit_logs a on a.entity_id=p.id::text
      and a.entity_type='identity_verification' and a.action='identity_verification.verified'
      and a.actor_role='system' and a.actor_user_id is null
      and a.metadata->>'verification_session_id'=p_session and a.metadata->>'status'='verified'
    where p.id=p_user and p.stripe_identity_verification_session_id=p_session
      and p.identity_verification_status='verified' and p.identity_verified_at is not null
      and p.identity_verification_livemode=p_live and p.date_of_birth is not null
      and p.identity_verification_method is distinct from 'admin_in_person'
      and p.identity_verification_error_code is null
      and not exists (
        select 1 from public.admin_audit_logs change
        where change.entity_type='customer_or_staff' and change.entity_id=a.entity_id
          and change.created_at>a.created_at
          and change.changed_fields && array['date_of_birth','stripe_identity_verification_session_id']
      )
  );
$$;
revoke all on function public.has_verified_stripe_identity(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.has_verified_stripe_identity(uuid,text,boolean) to service_role;
