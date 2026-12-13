begin;
set local lock_timeout='5s';

-- Reuse the allocated Stripe ledger. Only a service-side reservation built from
-- the locked booking can use the renter as actor. Keep staff permission checks
-- unchanged for all other receipts, including external payments and credits.
do $migration$
declare d text; start_marker text; stop_marker text;
begin
 d:=pg_get_functiondef('public.service_prepare_external_payment(uuid,uuid,uuid,jsonb)'::regprocedure);
 start_marker:='if rent_cents>0 then perform require_external_payment_actor';
 stop_marker:='if rent_cents=0 and jsonb_array_length';
 if strpos(d,start_marker)=0 or strpos(d,stop_marker)<=strpos(d,start_marker) then raise exception 'Review receipt guards'; end if;
 d:=replace(d,start_marker,$patch$
 if not coalesce(auth.role()='service_role' and funding='stripe' and credit_cents=0
   and p_request->>'origin'='customer_booking' and current_setting('rentmect.customer_booking',true)=p_id::text
   and exists(select from rentals where id=p_rental_id and user_id=p_actor_id),false) then
 $patch$||start_marker);
 execute replace(d,stop_marker,'end if; '||stop_marker);

 -- Only an already verified Stripe capture may post the rental component.
 d:=pg_get_functiondef('public.record_admin_rental_balance_payment(uuid,numeric,text,text,uuid)'::regprocedure);
 start_marker:='if auth.role() = ''service_role'' and (';
 if strpos(d,start_marker)=0 then raise exception 'Review rental settlement guard'; end if;
 d:=replace(d,start_marker,$patch$
 if auth.role()='service_role' and not exists (
   select from external_payment_receipts e join rentals r on r.id=e.rental_id
   where e.id::text=current_setting('rentmect.verified_stripe_receipt',true)
     and e.rental_id=p_rental_id and e.actor_id=v_admin_id and r.user_id=v_admin_id
     and e.status='pending' and e.funding_kind='stripe' and e.request->>'origin'='customer_booking'
     and e.stripe_payment_intent_id is not null and e.stripe_checkout_session_id is not null
     and e.rental_amount_cents=v_amount*100 and v_method='card'
 ) and ($patch$);
 execute replace(d,'''admin_rental_balance_payment_recorded'',',
   'case when v_admin_id=v_charge.user_id then ''customer_booking_payment_recorded'' else ''admin_rental_balance_payment_recorded'' end,');
end $migration$;

create function public.service_prepare_customer_booking(p_rental_id uuid,p_user_id uuid,p_expected_cents integer)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
 r rentals; parts jsonb; items jsonb; extra integer; total integer; k uuid:=gen_random_uuid();
 req jsonb; reservation jsonb;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'Service role required.'; end if;
 select * into strict r from rentals where id=p_rental_id and user_id=p_user_id for update;
 if r.merchant_id is not null or r.status not in ('pending','documents_needed','document_review','approved','ready_for_pickup')
    or r.paid_at is not null or coalesce(r.payment_status,'pending') not in ('pending','not_due','unpaid')
    or coalesce(r.payment_due_at,r.checkout_expires_at,'infinity')<=now()
    or cardinality(booking_payment_checklist(r.id))>0 then raise exception 'Booking changed. Refresh your reservation.'; end if;
 if exists(select from booking_payment_requests where rental_id=r.id and created_at>now()-interval '24 hours')
   or exists(select from external_payment_receipts where rental_id=r.id and status='pending') then
   raise exception 'A payment request is already open. Refresh your reservation.'; end if;
 perform 1 from rental_charge_items where rental_id=r.id order by id for update;
 select jsonb_agg(jsonb_build_object('id',id,'amountCents',amount,'expectedRemainingCents',amount) order by id),sum(amount)
 into items,extra from (
   select c.id,round(rentmect_charge_remaining_amount(c)*100)::integer amount
   from rental_charge_items c where c.rental_id=r.id and not c.included_in_initial_payment
   and c.charge_type not in ('rental_amendment','rental_installment') and c.status in ('pending','checkout_open','failed')
 ) fees where amount>0;
 if items is null then raise exception 'Additional charges changed. Refresh your reservation.'; end if;
 parts:=rentmect_payment_due_parts(r.id);
 total:=(parts->>'bookingDueCents')::integer+extra;
 if total is distinct from p_expected_cents or total<=extra then raise exception 'Amount changed. Refresh your reservation.'; end if;
 req:=jsonb_build_object('version',2,'kind','rental_payment','origin','customer_booking','funding','stripe',
  'collectionMode','checkout','charges',items,'amountCents',total,'creditAmountCents',0,
  'depositAmountCents',parts->'depositDueCents','expectedDepositDueCents',parts->'depositDueCents',
  'rentalAmountCents',parts->'rentalDueCents','expectedRentalDueCents',parts->'rentalDueCents',
  'paymentMethod','card','receivedDate',(now() at time zone 'America/New_York')::date);
 perform set_config('rentmect.customer_booking',k::text,true);
 reservation:=service_prepare_external_payment(k,r.id,p_user_id,req);
 perform set_config('rentmect.customer_booking','',true);
 return reservation||jsonb_build_object('request',req);
end $$;
revoke all on function public.service_prepare_customer_booking(uuid,uuid,integer) from public,anon,authenticated;
grant execute on function public.service_prepare_customer_booking(uuid,uuid,integer) to service_role;
notify pgrst,'reload schema';
commit;
