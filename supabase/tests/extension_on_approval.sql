begin;
set request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
-- The archived full-schema fixture predates coupon reservations.
create table if not exists public.trip_coupon_reservations(request_id uuid,original_quote jsonb,accepted_quote jsonb,released boolean default false);
do $$ declare rid uuid; eid uuid; uid uuid; q jsonb; e rental_extension_requests; opts jsonb;
begin
 rid:=pg_temp.account_fixture(300,813.67);
 select user_id into uid from rentals where id=rid;
 insert into rental_extension_requests(rental_id,user_id,original_return_date,original_return_time,requested_return_date,requested_return_time,request_kind)
 select id,user_id,return_date,return_time,current_date+2,'9:00 AM','same_vehicle_extension' from rentals where id=rid returning id into eid;
 q:=admin_preview_extension_rate(eid,69);
 begin
   perform admin_approve_extension_agreement(eid,69,'Approved quote',(q->>'total_due')::numeric);
   raise exception 'Approved without coverage';
 exception when others then if sqlerrm not like '%insurance packet%' then raise; end if; end;
 insert into rental_documents(rental_id,user_id,document_type,status,insurance_packet_id,insurance_coverage_type,extension_request_id,file_path)
 values(rid,uid,'insurance','approved',gen_random_uuid(),'combined',eid,'synthetic');
 e:=admin_approve_extension_agreement(eid,69,'Approved quote',(q->>'total_due')::numeric);
 assert e.status='approved' and e.payment_status='not_due' and e.payment_due_at is null;
 assert e.extension_total_amount=146.76,e.extension_total_amount::text;
 perform expire_stale_customer_checkout_holds();
 assert (select return_date=current_date+2 and return_time='9:00 AM' from rentals where id=rid);
 assert (get_rental_account(rid)->>'total_balance_due')::numeric=146.76,get_rental_account(rid)::text;
 assert not exists(select from vehicle_availability_blocks where vehicle_id=(select vehicle_id from rentals where id=rid) and active);
 assert (rentmect_payment_due_parts(rid)->>'rentalDueCents')::int=14676;
 begin
   perform decide_admin_rental_extension(eid,true);
   raise exception 'Approved twice';
 exception when others then if sqlerrm not like '%already been decided%' then raise; end if; end;
 perform admin_preview_rental_extension(rid,current_date+3,'9:00 AM',69,'Another day');
 perform set_config('request.jwt.claim.sub',uid::text,true);
 opts:=customer_balance_options(rid);
 assert (opts->>'dueCents')::int=14676 and jsonb_array_length(opts->'items')=1 and opts#>>'{items,0,kind}'='rental',opts::text;
 perform set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
 perform cancel_admin_approved_extension(eid);
 assert (select return_date=current_date from rentals where id=rid);
 assert (get_rental_account(rid)->>'total_balance_due')::numeric=0;
end $$;
rollback;
