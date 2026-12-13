begin;
set local lock_timeout='5s';

create or replace function public.service_prepare_customer_balance(p_rental_id uuid,p_user_id uuid,p_items jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r rentals; e rental_extension_requests; k uuid:=gen_random_uuid(); opt jsonb; parts jsonb;
 items jsonb; charges jsonb; rent integer:=0; deposit integer:=0; extras integer; ext integer:=0;
 req jsonb; reservation jsonb; ext_id uuid;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'Service role required.'; end if;
 select * into strict r from rentals where id=p_rental_id and user_id=p_user_id for update;
 if r.merchant_id is not null or r.status not in ('active','rented','overdue','return_initiated','completed')
   or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 502
   then raise exception 'Invalid balance selection.'; end if;
 perform 1 from rental_extension_requests where rental_id=r.id and status='approved_pending_payment' for update;
 perform 1 from rental_charge_items where rental_id=r.id order by id for update;
 opt:=customer_balance_options(r.id);
 if (opt->>'locked')::boolean or opt->>'selection' is not null or exists (
   select from rental_charge_items where rental_id=r.id and charge_type='rental_installment' and status='checkout_open'
 ) then raise exception 'A payment is already open.'; end if;
 -- Check the complete set again under the rental, extension and charge locks.
 if jsonb_array_length(opt->'items') is distinct from jsonb_array_length(p_items) then
   raise exception 'Balance changed.';
 end if;
 select jsonb_agg(x order by x->>'id') into items from jsonb_array_elements(opt->'items') x
 where p_items @> jsonb_build_array(jsonb_build_object('kind',x->'kind','id',x->'id','cents',x->'cents'));
 if jsonb_array_length(items) is distinct from jsonb_array_length(p_items) then raise exception 'Balance changed.'; end if;
 if items @> '[{"kind":"rental"}]' then
   parts:=rentmect_payment_due_parts(r.id);
   rent:=(parts->>'rentalDueCents')::integer;
   deposit:=(parts->>'depositDueCents')::integer;
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('id',x->'id','amountCents',x->'cents','expectedRemainingCents',x->'cents')),'[]'),
        coalesce(sum((x->>'cents')::integer),0)
 into charges,extras from jsonb_array_elements(items) x where x->>'kind'='charge';
 select (x->>'id')::uuid into ext_id from jsonb_array_elements(items) x where x->>'kind'='extension';
 if ext_id is not null then
   select * into strict e from rental_extension_requests where id=ext_id and rental_id=r.id and user_id=p_user_id;
   if r.status not in ('active','rented','overdue') or r.agreement_signed is not true or
     rentmect_insurance_packet_complete(r.id,e.id,true) is not true or e.stripe_payment_intent_id is not null
     then raise exception 'Review the extension agreement and insurance first.'; end if;
   ext:=round(e.extension_total_amount*100)::integer;
 end if;
 if rent+deposit+extras+ext is distinct from (opt->>'dueCents')::integer then raise exception 'Balance changed.'; end if;
 if rent+deposit+extras<=0 or rent+deposit+extras+ext<50 then raise exception 'Full balance unavailable.'; end if;
 req:=jsonb_build_object('version',2,'kind','rental_payment','origin','customer_booking','funding','stripe',
   'balanceItems',items,'extensionId',ext_id,'extensionCents',ext,'collectionMode','checkout',
   'charges',charges,'amountCents',rent+deposit+extras,'creditAmountCents',0,
   'depositAmountCents',deposit,'expectedDepositDueCents',deposit,'rentalAmountCents',rent,'expectedRentalDueCents',rent,
   'paymentMethod','card','receivedDate',(now() at time zone 'America/New_York')::date);
 perform set_config('rentmect.customer_booking',k::text,true);
 reservation:=service_prepare_external_payment(k,r.id,p_user_id,req);
 perform set_config('rentmect.customer_booking','',true);
 if e.stripe_checkout_session_id is not null then
   reservation:=jsonb_set(reservation,'{charges}',(reservation->'charges')||jsonb_build_array(
     jsonb_build_object('stripe_checkout_session_id',e.stripe_checkout_session_id)));
 end if;
 return reservation||jsonb_build_object('items',items,'total',rent+deposit+extras+ext,'extensionId',ext_id,'deadline',e.payment_due_at);
end $$;
revoke all on function public.service_prepare_customer_balance(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.service_prepare_customer_balance(uuid,uuid,jsonb) to service_role;

notify pgrst,'reload schema';
commit;
