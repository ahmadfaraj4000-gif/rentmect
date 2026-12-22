begin;
set local lock_timeout='5s';

-- Keep the audited recovery path (including older inspections and the pickup
-- trigger's transaction proof). Only pending deposit reviews can omit the code.
do $migration$
declare
 d text:=pg_get_functiondef('public.undo_rental_return(uuid,text,timestamptz)'::regprocedure);
 first_guard text:='  insert into public.rental_recovery_attempts';
 locked text:='  select * into strict r from public.rentals where id=p_rental_id for update;';
 conflict text:=$old$  if r.vehicle_id is distinct from (s.prior_vehicle->>'id')::uuid or exists(select from public.rental_vehicle_assignments where vehicle_id=r.vehicle_id and rental_id<>r.id and created_at>=s.created_at)
    or exists(select from public.rentals where id<>r.id and vehicle_id=r.vehicle_id and status in ('active','rented','overdue','return_initiated'))
  then raise exception 'Vehicle reassigned. Reconcile the conflicting assignment before reopening.'; end if;$old$;
 assignment text:='update public.rental_vehicle_assignments set starting_mileage=';
begin
 if position(first_guard in d)=0 or position(locked in d)=0 or position(conflict in d)=0
    or position(assignment in d)=0 then raise exception 'Unexpected return recovery definition'; end if;
 d:=replace(d,locked,'  end if;');
 d:=replace(d,first_guard,locked||$guard$
  if p_code is null then
    if p_inspected_at is null then raise exception 'Refresh the return inspection before restoring.'; end if;
    if exists(select from public.rental_return_reversals where rental_id=r.id and created_at=p_inspected_at and reversed_at is not null)
      then return jsonb_build_object('status','already_reversed','origin_tab','all'); end if;
    if public.rentmect_needs_deposit_review(r) is not true or r.damage_deposit_hold
       or r.deposit_review_approved_at is not null or r.deposit_status='release_pending'
       or exists(select from public.external_payment_receipts where rental_id=r.id and status='pending')
      then raise exception 'This rental is no longer awaiting deposit review or has a payment in progress. Refresh before restoring.'; end if;
  else
$guard$||first_guard);
 d:=replace(d,conflict,$guard$
  -- The original recovery function already holds the rental and vehicle locks.
  if exists(select from public.rentals other where other.vehicle_id=r.vehicle_id and other.id<>r.id
      and other.status not in ('cancelled','completed')
      and (other.status in ('active','rented','overdue','return_initiated') or
        (public.rentmect_rental_timestamp(other.return_date,other.return_time) at time zone 'America/New_York')>now()))
    or exists(select from public.rentmect_vehicle_conflicts(r.vehicle_id,now(),'infinity',r.id,null) c
      where c.kind in ('checkout_hold','physical_return','reservation') and (c.ends_at is null or c.ends_at>now()))
    then raise exception 'This vehicle is reserved for someone else now or on a future date. The rental cannot be restored.'; end if;
  if r.vehicle_id is distinct from (s.prior_vehicle->>'id')::uuid or exists(
    select from public.rental_vehicle_assignments a2 join public.rentals other on other.id=a2.rental_id
    where a2.vehicle_id=r.vehicle_id and other.id<>r.id and (a2.created_at>=s.created_at or a2.assigned_from>=s.created_at)
      and (other.status<>'cancelled' or a2.starting_mileage is not null or a2.ending_mileage is not null
        or other.inspection_completed_at is not null or other.starting_mileage is not null))
    then raise exception 'The vehicle has a later assignment with rental history. Reconcile it before restoring.'; end if;
$guard$);
 d:=replace(d,assignment,$fix$update public.rental_vehicle_assignments set
    assigned_until=public.rentmect_rental_timestamp(r.return_date,r.return_time) at time zone 'America/New_York',
    starting_mileage=$fix$);
 execute d;
end $migration$;

-- Only the selected manual maintenance entry can change. Reject stale dialogs.
create function public.admin_change_booking_maintenance(p_id uuid,p_vehicle_id uuid,p_expected jsonb,p_schedule jsonb)
returns public.vehicle_availability_blocks language plpgsql security definer set search_path=public as $$
declare b vehicle_availability_blocks; starts timestamptz; ends timestamptz;
begin
 if auth.uid() is null or public.rentmect_has_permission('vehicle.manage') is not true then
   raise exception 'Vehicle management access required.' using errcode='42501';
 end if;
 perform pg_advisory_xact_lock(hashtext(p_vehicle_id::text));
 select * into b from vehicle_availability_blocks where id=p_id and vehicle_id=p_vehicle_id
   and active and block_type='maintenance' for update;
 if not found or p_expected is distinct from jsonb_build_object('start_date',b.start_date,'end_date',b.end_date,
   'start_time',b.start_time,'end_time',b.end_time) then
   raise exception 'This maintenance hold changed. Refresh availability and try again.';
 end if;
 if p_schedule is null then
   update vehicle_availability_blocks set active=false where id=b.id returning * into b;
 else
   b.start_date:=(p_schedule->>'start_date')::date;
   b.end_date:=(p_schedule->>'end_date')::date;
   b.start_time:=nullif(trim(p_schedule->>'start_time'),'');
   b.end_time:=nullif(trim(p_schedule->>'end_time'),'');
   starts:=rentmect_rental_timestamp(b.start_date,b.start_time) at time zone 'America/New_York';
   ends:=rentmect_rental_timestamp(b.end_date,b.end_time) at time zone 'America/New_York';
   if b.start_time is null or b.end_time is null or starts is null or ends is null or ends<=starts or ends<=now()
     then raise exception 'Choose a valid maintenance window ending in the future.'; end if;
   if exists(select from rentmect_vehicle_conflicts(p_vehicle_id,starts,ends) c
       where not (c.kind='calendar_block' and c.source_id=b.id)) then
     raise exception 'The vehicle is unavailable during the proposed maintenance window. Choose another time.';
   end if;
   update vehicle_availability_blocks set start_date=b.start_date,end_date=b.end_date,
     start_time=b.start_time,end_time=b.end_time where id=b.id returning * into b;
 end if;
 return b;
end $$;
revoke all on function public.admin_change_booking_maintenance(uuid,uuid,jsonb,jsonb) from public,anon;
grant execute on function public.admin_change_booking_maintenance(uuid,uuid,jsonb,jsonb) to authenticated;
commit;
