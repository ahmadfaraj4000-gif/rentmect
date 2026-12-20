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
 update rentals set status='documents_needed',agreement_signed=false,checkout_expires_at=now()+interval '1 hour'
 where id=rid returning user_id into uid;
 update profiles set phone_verified=true,identity_verification_status='verified' where id=uid;
 insert into rental_documents(rental_id,user_id,document_type,status,file_path,insurance_packet_id,insurance_coverage_type)
 values(rid,uid,'license','approved','synthetic',null,null),(rid,uid,'insurance','approved','synthetic',gen_random_uuid(),'combined');
 perform set_config('session_replication_role','origin',true);
 assert booking_payment_checklist(rid)=array['signed agreement'],booking_payment_checklist(rid)::text;
 req:=jsonb_build_object('version',2,'kind','rental_payment','funding','stripe','collectionMode','checkout',
 'charges','[]'::jsonb,'amountCents',81367,'depositAmountCents',30000,'rentalAmountCents',51367,
 'creditAmountCents',0,'expectedRentalDueCents',51367,'expectedDepositDueCents',30000,
 'paymentMethod','card','receivedDate',(now() at time zone 'America/New_York')::date);
 insert into booking_payment_requests(id,rental_id,user_id,actor_id,request) values(k,rid,uid,staff,req);
 assert my_booking_payment_status(rid) is null;
 begin
  perform service_prepare_external_payment(k,rid,staff,req);
  raise exception 'Unsigned checkout allowed';
 exception when others then if sqlerrm not like 'Complete the booking steps%' then raise; end if; end;
 begin
  perform service_reserve_booking_checkout(rid,uid,81367,gen_random_uuid(),null);
  raise exception 'Unsigned standard checkout allowed';
 exception when others then if sqlerrm not like 'Complete the booking steps%' then raise; end if; end;
 -- Exercise the direct staff path, then roll back just this subtransaction.
 begin
  assert service_prepare_external_payment(k,rid,staff,req||'{"origin":"admin_checkout"}'::jsonb)->>'status'='pending';
  assert not exists(select from booking_payment_requests where rental_id=rid);
  assert booking_payment_checklist(rid)=array['signed agreement'];
  raise exception using errcode='P1234';
 exception when sqlstate 'P1234' then null; end;
 perform set_config('request.jwt.claim.sub',uid::text,true);
 assert my_booking_payment_status(rid)->>'requestId'=k::text;
 perform sign_rental_agreement(rid,'Test Driver',split_part(version,'''',1),terms,'hash','synthetic','signature');
 assert cardinality(booking_payment_checklist(rid))=0;
 assert (prepare_booking_payment_request(k,rid,uid,req)->>'status')='pending';
 assert not exists(select from booking_payment_requests where id=k);
 -- Simulate a legacy link created before the signature requirement.
 perform set_config('session_replication_role','replica',true);
 update rentals set agreement_signed=false,agreement_signed_at=null where id=rid;
 perform set_config('session_replication_role','origin',true);
 begin
   update rentals set agreement_signed=true,agreement_signed_at=now(),rental_total=99 where id=rid;
   raise exception 'Financial change allowed';
 exception when others then if sqlerrm not like 'An external payment%' then raise; end if; end;
 perform sign_rental_agreement(rid,'Test Driver',split_part(version,'''',1),terms,'hash','synthetic','signature');
 assert (my_booking_payment_status(rid)->>'signed')::boolean;
 assert (my_booking_payment_status(rid)->>'pending')::boolean;
end $$;
rollback;
