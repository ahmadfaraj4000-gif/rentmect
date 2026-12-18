begin;
set local lock_timeout='3s';

create function public.admin_pickup_inspection_status(p_rental_id uuid)
returns text language plpgsql stable security definer set search_path='' as $$
declare r public.rentals;
begin
  if auth.uid() is null or not coalesce(public.is_admin() and public.rentmect_has_permission('rental.edit'),false)
    then raise exception 'Rental edit access required.'; end if;
  select * into strict r from public.rentals where id=p_rental_id;
  if r.merchant_id is not null or not exists (
    select from public.pickup_rollout where new_rentals_from<=r.created_at
  ) then return 'exempt'; end if;
  if exists (
    select from public.customer_pickup_reports pr
    where pr.rental_id=r.id and pr.customer_id=r.user_id and pr.signed_at is not null
      and pr.assignment_id=public.pickup_assignment(r.id,r.user_id)
  ) then return 'signed'; end if;
  return 'missing';
end $$;

-- No API role can issue an override directly. This row is created and
-- removed inside one transaction, so other sessions can never see it.
create table public.pickup_inspection_authorizations (
  rental_id uuid primary key, actor_id uuid not null
);
alter table public.pickup_inspection_authorizations enable row level security;
revoke all on public.pickup_inspection_authorizations from public,anon,authenticated,service_role;

-- Scope the exception to this call and rental. The existing release function
-- still owns mileage, checklist, schedule, vehicle and status validation.
create function public.admin_confirm_pickup(p_rental_id uuid, p_starting_mileage integer,
  p_customer_inspected boolean, p_override_inspection boolean)
returns public.rentals language plpgsql security definer set search_path=''
as $$
declare r public.rentals; report_status text;
begin
  if auth.uid() is null or not coalesce(public.is_admin() and public.rentmect_has_permission('rental.edit'),false)
    then raise exception 'Rental edit access required.'; end if;
  perform from public.rentals where id=p_rental_id for update;
  report_status:=public.admin_pickup_inspection_status(p_rental_id);
  if report_status='missing' then
    if p_override_inspection is not true or p_customer_inspected is null then
      raise exception 'Review the customer inspection before pickup.' using errcode='P4101';
    end if;
    insert into public.pickup_inspection_authorizations values(p_rental_id,auth.uid());
  end if;
  r:=public.admin_mark_rental_active(p_rental_id,p_starting_mileage,false,'{}'::text[]);
  if report_status='missing' then
    delete from public.pickup_inspection_authorizations where rental_id=p_rental_id;
    insert into public.rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
    values(r.id,r.user_id,auth.uid(),'admin_pickup_inspection_override',
      jsonb_build_object('customer_inspected',p_customer_inspected,'vehicle_id',r.vehicle_id,
        'starting_mileage',p_starting_mileage,'customer_report_signed',false));
  end if;
  return r;
end $$;

create or replace function public.guard_customer_pickup()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.merchant_id is null and exists(
    select from public.pickup_rollout where new_rentals_from<=old.created_at
  ) then
    if (new.user_id=old.user_id and new.vehicle_id=old.vehicle_id
        and new.payment_status='paid' and new.agreement_signed) is not true then
      raise exception 'Check the customer, vehicle, payment and signed agreement before pickup.';
    end if;
    if exists (
      select from public.customer_pickup_reports pr
      where pr.rental_id=old.id and pr.customer_id=old.user_id and pr.signed_at is not null
        and pr.assignment_id=public.pickup_assignment(old.id,old.user_id)
    ) then return new; end if;
    if exists (select from public.pickup_inspection_authorizations
               where rental_id=old.id and actor_id=auth.uid())
      then return new; end if;
    raise exception 'Review the customer inspection in the pickup dialog.' using errcode='P4101';
  end if;
  return new;
end $$;

revoke all on function public.admin_pickup_inspection_status(uuid), public.admin_confirm_pickup(uuid,integer,boolean,boolean) from public,anon;
grant execute on function public.admin_pickup_inspection_status(uuid), public.admin_confirm_pickup(uuid,integer,boolean,boolean) to authenticated;
commit;
