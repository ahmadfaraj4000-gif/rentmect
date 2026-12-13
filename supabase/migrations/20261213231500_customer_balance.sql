begin;
set local lock_timeout='5s';

-- Build a single list for the signed-in renter and for locked server validation.
create function public.customer_balance_options(p_rental_id uuid) returns jsonb
language plpgsql stable security definer set search_path=public,pg_temp as $$
declare r rentals; e rental_extension_requests; bill jsonb; lines jsonb; due integer; ext integer; held external_payment_receipts;
begin
 select * into strict r from rentals where id=p_rental_id
   and (user_id=auth.uid() or auth.role()='service_role');
 bill:=build_rental_balance_statement(r.id);
 due:=round(greatest(0,rentmect_rental_invoice_total(r.id)-rentmect_rental_net_paid_amount(r.id))*100)::integer;
 lines:=case when due>0 then jsonb_build_array(jsonb_build_object('kind','rental','id',r.id,'label','Rental balance','cents',due))
    else '[]'::jsonb end;
 lines:=lines||coalesce((select jsonb_agg(jsonb_build_object('kind','charge','id',c.id,'label',c.name,
   'cents',round(rentmect_charge_remaining_amount(c)*100)::integer) order by c.id)
   from rental_charge_items c where c.rental_id=r.id and c.user_id=r.user_id and not c.included_in_initial_payment
   and c.charge_type not in ('rental_amendment','rental_installment') and c.status in ('pending','checkout_open','failed')
   and rentmect_charge_remaining_amount(c)>0),'[]'::jsonb);
 select * into e from rental_extension_requests where rental_id=r.id and user_id=r.user_id
   and status='approved_pending_payment' and payment_status='pending'
   and (payment_due_at is null or payment_due_at>now()) order by created_at desc limit 1;
 ext:=coalesce(round(e.extension_total_amount*100)::integer,0);
 if ext>0 then
   bill:=jsonb_set(bill,'{statement}',to_jsonb((bill->>'statement')||chr(10)||
     format('Approved trip change: $%s. Total including trip change: $%s.',round(e.extension_total_amount,2),
       round((bill->>'due')::numeric+e.extension_total_amount,2))));
   lines:=lines||jsonb_build_array(jsonb_build_object('kind','extension','id',e.id,'cents',ext,
     'label',case when e.request_kind='switch_car_continuation' then 'Vehicle switch' else 'Rental extension' end,
     'deadline',e.payment_due_at,'signed',r.agreement_signed,'insured',rentmect_insurance_packet_complete(r.id,e.id,true)));
 end if;
 select * into held from external_payment_receipts where rental_id=r.id and status='pending';
 return jsonb_build_object('items',lines,'statement',bill->>'statement','dueCents',round((bill->>'due')::numeric*100)::integer+ext,
   'locked',held.id is not null and not (held.request ? 'balanceItems'),
   'staffRequest',case when held.funding_kind='stripe' and held.stripe_checkout_session_id is not null
     and not (held.request ? 'balanceItems') then jsonb_build_object('id',held.id,'cents',held.amount_cents) end,
   'selection',held.request->'balanceItems');
end $$;
revoke all on function public.customer_balance_options(uuid) from public,anon;
grant execute on function public.customer_balance_options(uuid) to authenticated,service_role;

create function public.service_prepare_customer_balance(p_rental_id uuid,p_user_id uuid,p_items jsonb)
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
 -- Only exact, distinct, currently collectible rows may be selected.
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
 if rent+deposit+extras<=0 or rent+deposit+extras+ext<50 then raise exception 'Select a payable balance.'; end if;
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

-- The receipt covers the invoice and extras. Post the extension through its
-- existing activation function in the same transaction, never as rental income twice.
create function public.service_confirm_customer_balance(p_id uuid,p_session text,p_intent text,p_amount integer,
 p_currency text,p_customer text,p_paid_at timestamptz) returns jsonb
language plpgsql security definer set search_path=public,pg_temp as $$
declare b external_payment_receipts; x rental_extension_requests; ext integer; result jsonb;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'Service role required.'; end if;
 perform 1 from rentals where id=(select rental_id from external_payment_receipts where id=p_id) for update;
 select * into strict b from external_payment_receipts where id=p_id and request ? 'balanceItems' for update;
 ext:=(b.request->>'extensionCents')::integer;
 if p_session is null or p_session is distinct from b.stripe_checkout_session_id or nullif(p_intent,'') is null
    or p_amount is distinct from b.amount_cents+ext or p_currency is distinct from 'usd' or p_paid_at is null
    then raise exception 'Balance receipt does not match Stripe.'; end if;
 if b.status in ('posted','refunded') and b.stripe_payment_intent_id=p_intent then return b.result; end if;
 if b.status<>'pending' then raise exception 'Balance receipt closed.'; end if;
 if ext>0 then
   select * into strict x from rental_extension_requests where id=(b.request->>'extensionId')::uuid
     and rental_id=b.rental_id and user_id=b.actor_id for update;
   if x.payment_due_at<p_paid_at or x.status<>'approved_pending_payment' or x.payment_status<>'pending'
     then raise exception 'Extension payment window closed.'; end if;
   if round(x.extension_total_amount*100)::integer is distinct from ext then raise exception 'Extension amount changed.'; end if;
 end if;
 result:=service_confirm_allocated_stripe(b.id,p_session,p_intent,b.amount_cents,p_currency);
 if ext>0 then
   update rental_extension_requests set stripe_checkout_session_id=p_session where id=x.id;
   perform record_stripe_checkout_payment('balance:'||p_session,'checkout.session.completed','extension',
     x.id,p_session,p_intent,p_customer,ext,p_currency,jsonb_build_object('receipt',b.id,'totalCents',p_amount));
   if not exists(select from rental_extension_requests where id=x.id and status='activated' and stripe_payment_intent_id=p_intent)
      then raise exception 'Extension did not activate.'; end if;
 end if;
 return result;
end $$;
revoke all on function public.service_confirm_customer_balance(uuid,text,text,integer,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.service_confirm_customer_balance(uuid,text,text,integer,text,text,timestamptz) to service_role;
notify pgrst,'reload schema';
commit;
