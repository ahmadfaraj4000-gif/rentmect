begin;
set local request.jwt.claim.role='service_role';
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
\ir fixtures/account_fixture.sql
do $$
declare rid uuid:=pg_temp.account_fixture(300,813.67); uid uuid; eid uuid; opts jsonb; res jsonb; k uuid;
begin
 select user_id into uid from rentals where id=rid;
 perform admin_add_rental_charge(rid,'Toll','cleaning',25,false);
 perform admin_add_rental_charge(rid,'Cleaning','cleaning',50,false);
 perform set_config('session_replication_role','replica',true);
 insert into rental_extension_requests(rental_id,user_id,original_return_date,original_return_time,requested_return_date,
 status,payment_status,payment_due_at,extension_days,extension_total_amount,extension_rental_amount,extension_tax_amount)
 select id,user_id,return_date,return_time,return_date+2,'approved_pending_payment','pending',now()+interval '1 hour',2,150,150,0
 from rentals where id=rid returning id into eid;
 insert into rental_documents(rental_id,user_id,document_type,status,insurance_packet_id,insurance_coverage_type,extension_request_id,file_path)
 values(rid,uid,'insurance','approved',gen_random_uuid(),'combined',eid,'synthetic');
 perform set_config('session_replication_role','origin',true);
 perform set_config('request.jwt.claim.sub','',true);
 opts:=customer_balance_options(rid);
 assert opts->>'dueCents'='22500',opts::text;
 assert not has_function_privilege('authenticated','service_prepare_customer_balance(uuid,uuid,jsonb)','execute');
 assert not has_function_privilege('authenticated','service_confirm_customer_balance(uuid,text,text,integer,text,text,timestamptz)','execute');
 begin
  perform service_prepare_customer_balance(rid,uid,jsonb_build_array(opts->'items'->0,opts->'items'->0));
  raise exception 'Duplicate selection accepted';
 exception when others then if sqlerrm<>'Balance changed.' then raise; end if; end;
 begin
  perform service_prepare_customer_balance(rid,uid,jsonb_set(opts->'items','{0,cents}','1'));
  raise exception 'Stale price accepted';
 exception when others then if sqlerrm<>'Balance changed.' then raise; end if; end;
 begin
   perform service_prepare_customer_balance(rid,uid,jsonb_build_array(opts->'items'->2));
   raise exception 'Standalone extension accepted with outstanding charges';
 exception when others then if sqlerrm<>'Balance changed.' then raise; end if; end;
 res:=service_prepare_customer_balance(rid,uid,opts->'items');
 k:=(res->>'receiptId')::uuid;
 assert res->>'total'='22500';
 perform service_bind_allocated_stripe(k,'cs_mix',null,null);
 begin
   perform service_confirm_customer_balance(k,'cs_mix','pi_mix',22500,'usd','cus_test',now()+interval '2 hours');
   raise exception 'Late payment accepted';
 exception when others then if sqlerrm<>'Extension payment window closed.' then raise; end if; end;
 assert (select status='pending' from external_payment_receipts where id=k);
 assert (select status='approved_pending_payment' from rental_extension_requests where id=eid);
 perform service_confirm_customer_balance(k,'cs_mix','pi_mix',22500,'usd','cus_test',now());
 perform service_confirm_customer_balance(k,'cs_mix','pi_mix',22500,'usd','cus_test',now());
 assert (select return_date=current_date+2 from rentals where id=rid);
 assert (select payment_amount_cents=15000 and status='activated' from rental_extension_requests where id=eid);
 assert (select sum(amount_cents)=7500 from external_payment_allocations where receipt_id=k);
 assert (customer_balance_options(rid)->>'dueCents')::int=0,customer_balance_options(rid)::text;
end $$;
do $$
declare rid uuid:=pg_temp.account_fixture(300,400); uid uuid; k uuid; items jsonb; res jsonb;
begin
 perform set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
 select user_id into uid from rentals where id=rid;
 perform admin_add_rental_charge(rid,'Toll','cleaning',25,false);
 perform admin_add_rental_charge(rid,'Cleaning','cleaning',50,false);
 perform set_config('request.jwt.claim.role','authenticated',true);
 begin
   perform customer_balance_options(rid);
   raise exception 'Another account read a statement';
 exception when no_data_found then null; end;
 perform set_config('request.jwt.claim.sub',uid::text,true);
 assert customer_balance_options(rid)->>'dueCents'='48867';
 perform set_config('request.jwt.claim.role','service_role',true);
 perform set_config('request.jwt.claim.sub','',true);
 select jsonb_agg(x) into items from jsonb_array_elements(customer_balance_options(rid)->'items') x
   where x->>'label'<>'Cleaning';
 begin
   perform service_prepare_customer_balance(rid,uid,items);
   raise exception 'Partial payment accepted';
 exception when others then if sqlerrm<>'Balance changed.' then raise; end if; end;
 items:=customer_balance_options(rid)->'items';
 res:=service_prepare_customer_balance(rid,uid,items);
 k:=(res->>'receiptId')::uuid;
 perform service_bind_allocated_stripe(k,'cs_final',null,null);
 perform service_confirm_customer_balance(k,'cs_final','pi_final',48867,'usd','cus_test',now());
 assert customer_balance_options(rid)->>'dueCents'='0';
end $$;
rollback;
