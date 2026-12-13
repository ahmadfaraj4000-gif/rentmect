-- Synthetic fixtures only, in the local full-schema regression database.
begin;
set local request.jwt.claim.role='service_role';
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
\ir fixtures/account_fixture.sql
do $$
declare rid uuid:=pg_temp.account_fixture(); uid uuid; k uuid:=gen_random_uuid(); req jsonb; staff uuid:=auth.uid();
 guard text:=pg_get_functiondef('public.require_current_rental_agreement()'::regprocedure);
 version text:=split_part(guard,'distinct from ''',2);
 terms text:=split_part(guard,'$clause$',2);
begin
 perform set_config('session_replication_role','replica',true);
 update rentals set status='documents_needed',stripe_checkout_session_id='cs_prior',agreement_signed=true,starting_mileage=null,rental_total=132,base_rental_total=132,service_fee_total=4,tax_amount=12.34,checkout_expires_at=now()+interval '1 hour'
 where id=rid returning user_id into uid;
 update profiles set phone_verified=true,identity_verification_status='verified' where id=uid;
 insert into rental_documents(rental_id,user_id,document_type,status,file_path,insurance_packet_id,insurance_coverage_type)
 values(rid,uid,'license','approved','synthetic',null,null),(rid,uid,'insurance','approved','synthetic',gen_random_uuid(),'combined');
 perform set_config('session_replication_role','origin',true);
 perform admin_add_rental_charge(rid,'Transportation','cleaning',32.81,false);
 perform admin_add_rental_charge(rid,'Transportation','cleaning',31.91,false);
 perform set_config('request.jwt.claim.sub','',true);
 assert not has_function_privilege('authenticated','service_prepare_customer_booking(uuid,uuid,integer)','execute');
 begin
  perform service_prepare_customer_booking(rid,uid,44834);
  raise exception 'Wrong amount accepted';
 exception when others then if sqlerrm not like 'Amount changed%' then raise; end if; end;
 req:=service_prepare_customer_booking(rid,uid,51306);
 k:=(req->>'receiptId')::uuid;
 assert req->'charges' @> '[{"stripe_checkout_session_id":"cs_prior"}]'::jsonb;
 assert req->'request'->>'amountCents' ='51306';
 assert req->'request'->>'depositAmountCents'='30000';
 assert req->'request'->>'rentalAmountCents'='14834';
 begin
  perform service_prepare_customer_booking(rid,uid,51306);
  raise exception 'Duplicate accepted';
 exception when others then if sqlerrm not like 'A payment request%' then raise; end if; end;
 perform service_confirm_allocated_stripe(k,null,null,0,'usd',true);
 req:=service_prepare_customer_booking(rid,uid,51306);
 k:=(req->>'receiptId')::uuid;
 perform service_bind_allocated_stripe(k,'cs_test',null,null);
 begin
   perform service_confirm_allocated_stripe(k,'cs_test','pi_test',44834,'usd');
   raise exception 'Wrong payment posted';
 exception when others then if sqlerrm not like 'Verified Stripe amount%' then raise; end if; end;
 perform service_confirm_allocated_stripe(k,'cs_test','pi_test',51306,'usd');
 perform service_confirm_allocated_stripe(k,'cs_test','pi_test',51306,'usd');
 assert (select payment_status='paid' from rentals where id=rid);
 assert (select count(*)=2 from rental_charge_items where rental_id=rid and name='Transportation' and status='paid');
 assert (select sum(amount_held)=300 from rental_deposit_allocations where holder_rental_id=rid);
 assert (select sum(amount_cents)=51306 from external_payment_allocations where receipt_id=k);
end $$;
rollback;
