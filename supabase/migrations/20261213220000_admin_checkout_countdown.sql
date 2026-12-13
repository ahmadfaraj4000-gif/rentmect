begin;
set local lock_timeout='4s';

-- Shared read and release decision. Never expose this helper as a customer RPC.
create function public.admin_checkout_state(p_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
 b public.pending_bookings; r public.rentals; customer public.profiles;
 deadline timestamptz; processing boolean:=false; customer_id uuid;
begin
 select * into b from public.pending_bookings where id=p_id and source='website'
   and status in ('pending','converted') and expires_at>now();
 if not found then return null; end if;
 deadline:=b.expires_at;
 select * into r from public.rentals where source_pending_booking_id=b.id;
 if found then
   if b.status<>'converted' or r.booking_source is distinct from 'website_hold'
      or r.vehicle_id is distinct from b.vehicle_id or r.user_id is distinct from b.user_id
      or r.status not in ('pending','documents_needed','document_review','approved')
      or r.starting_mileage is not null or r.inspection_completed_at is not null
      or coalesce(r.payment_due_at,r.checkout_expires_at) is null
      or coalesce(r.payment_status,'pending') not in ('pending','unpaid','not_due','processing')
      or r.paid_at is not null or coalesce(r.payment_amount_cents,0)<>0
      or coalesce(r.deposit_held_amount,0)<>0 or r.deposit_status='held'
      or exists(select from public.rental_deposit_allocations where r.id in (holder_rental_id,source_rental_id))
      or exists(select from public.external_payment_receipts where rental_id=r.id and status in ('posted','refunded'))
      or exists(select from public.rental_payments where rental_id=r.id and status in ('paid','succeeded','complete','completed','partial','partially_paid'))
      or exists(select from public.rental_charge_items where rental_id=r.id and (status='paid' or paid_at is not null))
      then return null; end if;
   deadline:=least(deadline,coalesce(r.payment_due_at,r.checkout_expires_at));
   if deadline<=now() then return null; end if;
   -- An open provider session may complete before its webhook reaches us.
   processing:=coalesce(r.payment_status='processing',false) or r.checkout_creation_token is not null
     or r.stripe_checkout_session_id is not null or r.stripe_payment_intent_id is not null
     or r.stripe_deposit_intent_id is not null
     or exists(select from public.external_payment_receipts where rental_id=r.id and status='pending')
     or exists(select from public.rental_payments where rental_id=r.id)
     or exists(select from public.rental_charge_items where rental_id=r.id and
         (status='checkout_open' or checkout_creation_token is not null or stripe_checkout_session_id is not null
          or stripe_payment_intent_id is not null or admin_charge_attempted_at is not null));
 elsif b.status<>'pending' then return null;
 end if;
 customer_id:=b.user_id;
 if customer_id is not null then select * into customer from public.profiles where id=customer_id; end if;
 return jsonb_build_object('id',b.id,'vehicle_id',b.vehicle_id,'rental_id',r.id,
   'stage',case when processing then 'processing' when customer_id is not null then 'signed' else 'guest' end,
   'name',customer.full_name,'phone',coalesce(nullif(customer.phone,''),b.customer_phone),
   'start',b.created_at,'unlock',b.created_at+interval '30 minutes','expires',deadline,
   'pickup',public.rentmect_rental_timestamp(coalesce(r.pickup_date,b.pickup_date),coalesce(r.pickup_time,b.pickup_time)) at time zone 'America/New_York',
   'return',public.rentmect_rental_timestamp(coalesce(r.return_date,b.return_date),coalesce(r.return_time,b.return_time)) at time zone 'America/New_York',
   'can_release',not processing and coalesce(public.rentmect_has_permission('rental.cancel'),false),
   'version',md5(concat_ws('|',b.updated_at,b.user_id,r.id,r.updated_at,deadline)));
end $$;
revoke all on function public.admin_checkout_state(uuid) from public,anon,authenticated;

create function public.admin_available_car_cards(p_pickup_date date,p_pickup_time text,p_return_date date,p_return_time text)
returns table(vehicle_id uuid,available boolean,reason text,hold jsonb,server_time timestamptz)
language plpgsql security definer set search_path=pg_catalog,public as $$
declare
 starts timestamptz:=public.rentmect_rental_timestamp(p_pickup_date,p_pickup_time) at time zone 'America/New_York';
 ends timestamptz:=public.rentmect_rental_timestamp(p_return_date,p_return_time) at time zone 'America/New_York';
begin
 if auth.uid() is null or not coalesce(public.is_admin() and public.rentmect_has_permission('booking.create'),false)
   then raise exception 'Booking access required.' using errcode='42501'; end if;
 -- Use the same conflicts as booking. Never replace a physical lock or
 -- confirmed reservation with a releasable countdown for an overlapping window.
 return query
 select a.vehicle_id,a.available,a.reason,h.details,now()
 from public.get_admin_calendar_fleet_availability(p_pickup_date,p_pickup_time,p_return_date,p_return_time) a
 left join lateral (
   select case when count(*)=1 then public.admin_checkout_state((array_agg(case
     when c.kind='checkout_hold' then c.source_id
     when c.kind='reservation' then r.source_pending_booking_id end))[1]) end details
   from public.rentmect_vehicle_conflicts(a.vehicle_id,starts,ends) c
   left join public.rentals r on c.kind='reservation' and r.id=c.source_id
   where not a.available and ends>starts
 ) h on true;
end $$;

create function public.admin_release_checkout_hold(p_id uuid,p_vehicle_id uuid,p_version text)
returns void language plpgsql security definer set search_path=pg_catalog,public as $$
declare current_hold jsonb; rid uuid;
begin
 if auth.uid() is null or not coalesce(public.is_admin() and public.rentmect_has_permission('booking.create')
   and public.rentmect_has_permission('rental.cancel'),false) then
   raise exception 'Booking and cancellation access required.' using errcode='42501';
 end if;
 perform 1 from public.pending_bookings where id=p_id and vehicle_id=p_vehicle_id for update nowait;
 if not found then raise exception 'This checkout changed. Refresh availability.'; end if;
 select id into rid from public.rentals where source_pending_booking_id=p_id for update nowait;
 current_hold:=public.admin_checkout_state(p_id);
 if current_hold is null or current_hold->>'version' is distinct from p_version
    or (current_hold->>'can_release')::boolean is not true
    or (current_hold->>'unlock')::timestamptz is null or now()<(current_hold->>'unlock')::timestamptz
    then raise exception 'Hold cannot be released. Recheck the timer, customer and payment status.'; end if;
 if rid is not null then
   update public.rentals set status='cancelled',cancelled_at=now(),updated_at=now(),
     cancellation_reason='Unpaid website checkout released by staff',payment_due_at=null,checkout_expires_at=null
   where id=rid;
 end if;
 update public.pending_bookings set status='expired',expires_at=now(),updated_at=now() where id=p_id;
 perform public.record_admin_audit_event('booking.hold_released','pending_booking',p_id::text,
   jsonb_build_object('vehicle_id',p_vehicle_id,'rental_id',rid,'stage',current_hold->>'stage','original_expiry',current_hold->>'expires'));
exception when lock_not_available then raise exception 'Checkout is being updated. Refresh before releasing it.';
end $$;

revoke all on function public.admin_available_car_cards(date,text,date,text), public.admin_release_checkout_hold(uuid,uuid,text) from public,anon;
grant execute on function public.admin_available_car_cards(date,text,date,text), public.admin_release_checkout_hold(uuid,uuid,text) to authenticated;
commit;
