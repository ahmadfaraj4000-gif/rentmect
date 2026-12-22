begin;
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.role='service_role';
\ir fixtures/account_fixture.sql
-- Isolated fixture only.

create table lab_pair(source uuid primary key,target uuid unique,scenario text);
create table lab_stripe(intent text primary key, state text, captured numeric);
create table lab_refunds(allocation uuid primary key,provider text,intent text,amount numeric);
create function pg_temp.lab_reset(mode text) returns void language plpgsql as $$
declare s uuid:=pg_temp.account_fixture(300,525); d uuid:=pg_temp.account_fixture(case mode when 'higher' then 500 when 'lower' then 200 else 300 end);
 card numeric:=case mode when 'cash' then 0 when 'mixed' then 200 else 300 end;
 pi text:='pi_fake_'||s;
begin
 delete from lab_pair;
 insert into lab_pair values(s,d,mode);
 -- Only seed fixture history with triggers disabled, never perform transfers this way.
 perform set_config('session_replication_role','replica',true);
 update rentals set pickup_date='2026-12-19',return_date='2026-12-22',status='completed',
 inspection_completed_at='2026-12-20 09:00-05',rental_total=225,base_rental_total=225,tax_amount=0,
 payment_status='paid',starting_mileage=62574,ending_mileage=62624,
 payment_provider=case when card=0 then 'local' else 'stripe' end,
 stripe_payment_intent_id=case when card>0 then pi end where id=s;
 update rentals set user_id=case when mode='different' then user_id else (select user_id from rentals where id=s) end,
 pickup_date='2026-12-20',return_date='2026-12-22',status='documents_needed',agreement_signed=false,starting_mileage=null,
 rental_total=case when mode='cheaper' then 100 else 150 end,base_rental_total=case when mode='cheaper' then 100 else 150 end,tax_amount=0,
 stripe_checkout_session_id=case when mode='pending' then 'cs_fake' end where id=d;
 update vehicles set name=case when id=(select vehicle_id from rentals where id=s) then 'Dodge Van #451' else 'Audi Q3 #100' end
 where id in(select vehicle_id from rentals where id in(s,d));
 update rental_vehicle_assignments set assigned_from=case when rental_id=s then '2026-12-19 09:00-05'::timestamptz else '2026-12-20 09:00-05' end,
 assigned_until=case when rental_id=s then '2026-12-20 09:00-05'::timestamptz else '2026-12-22 09:00-05' end where rental_id in(s,d);
 perform set_config('session_replication_role','origin',true);
 if card>0 then
  insert into lab_stripe values(pi,case when mode='expired' then 'canceled' else 'succeeded' end,card);
  insert into rental_deposit_allocations(holder_rental_id,source_rental_id,source_kind,payment_provider,stripe_payment_intent_id,amount_held)
  values(s,s,'initial_rental','stripe',pi,card);
 end if;
 if card<300 then
  insert into rental_deposit_allocations(holder_rental_id,source_rental_id,source_kind,payment_provider,amount_held)
  values(s,s,'local_payment','local',300-card);
 end if;
end $$;


do $$
declare mode text; s uuid; d uuid; q jsonb; k uuid; dep numeric; credit numeric; due numeric;
begin
 foreach mode in array array['stripe','cash','mixed','higher','lower','cheaper','rent','deposit','different','pending'] loop
  perform pg_temp.lab_reset(mode);
  select source,target into s,d from lab_pair;
  q:=admin_preview_rental_transfer(s,d);
  assert not has_function_privilege('authenticated','admin_apply_rental_transfer(uuid,uuid,boolean,boolean,text,uuid,jsonb,uuid)','execute');
  k:=gen_random_uuid();
  if mode='different' then
   update profiles set full_name='Identical Name' where id in(select user_id from rentals where id in(s,d));
   perform set_config('request.jwt.claim.role','authenticated',true);
   assert jsonb_array_length(admin_rental_transfer_workspace(s)->'targets')=0;
   perform set_config('request.jwt.claim.role','service_role',true);
  end if;
  if mode in ('different','pending') then
   assert q->>'blocked' is not null;
   begin
    perform admin_apply_rental_transfer(s,d,true,true,'Test',k,q,auth.uid());
    raise exception 'Blocked scenario accepted';
   exception when others then if sqlerrm<>q->>'blocked' then raise; end if; end;
   continue;
  end if;
  assert q->>'blocked' is null and (q->>'unused')::numeric=150,q::text;
  dep:=case mode when 'rent' then 0 when 'lower' then 200 else 300 end;
  credit:=case mode when 'deposit' then 0 when 'cheaper' then 100 else 150 end;
  due:=case mode when 'higher' then 200 when 'rent' then 300 when 'deposit' then 150 else 0 end;
  perform admin_apply_rental_transfer(s,d,dep>0,credit>0,'Test',k,q,auth.uid());
  perform admin_apply_rental_transfer(s,d,dep>0,credit>0,'Test',k,q,auth.uid());
  assert (select count(*)=1 from rental_fund_transfers where source=s);
  assert (select sum(amount_held)=300 from rental_deposit_allocations where source_rental_id=s);
  assert (select deposit_held_amount=dep and not agreement_signed and status='documents_needed' from rentals where id=d);
  assert (select deposit_held_amount=300-dep from rentals where id=s);
  assert (rentmect_payment_due_parts(d)->>'bookingDueCents')::numeric=due*100,q::text;
  assert (rentmect_payment_due_parts(s)->>'bookingDueCents')::numeric=0;
  begin
   perform admin_apply_rental_transfer(s,d,true,true,'Test',gen_random_uuid(),q,auth.uid());
   raise exception 'Duplicate accepted';
  exception when others then if sqlerrm not like 'Balance changed%' then raise; end if; end;
  if mode='deposit' then
   assert (select deposit_status='held' and deposit_held_amount=security_deposit from rentals where id=d);
   assert rentmect_payment_due_parts(d) @> '{"depositDueCents":0,"rentalDueCents":15000}'::jsonb;
   assert (select get_rental_account(d)->>'balance_due')::numeric=150;
   update profiles set phone_verified=true,identity_verification_status='verified' where id=(select user_id from rentals where id=d);
   perform admin_add_rental_charge(d,'Transportation','cleaning',25,false);
   declare req jsonb; receipt uuid; begin
    -- A transfer creates a partially paid balance, not a fresh initial checkout.
    assert (select total_amount=150 from rental_charge_items where rental_id=d and charge_type='rental_amendment' and status='pending') is true;
    receipt:=gen_random_uuid();
    req:=jsonb_build_object('version',2,'kind','rental_payment','funding','stripe','origin','admin_checkout','collectionMode','checkout',
      'amountCents',17500,'rentalAmountCents',15000,'depositAmountCents',0,'creditAmountCents',0,
      'expectedRentalDueCents',15000,'expectedDepositDueCents',0,'paymentMethod','card','receivedDate',(now() at time zone 'America/New_York')::date,
      'charges',(select jsonb_agg(jsonb_build_object('id',id,'amountCents',2500,'expectedRemainingCents',2500))
      from rental_charge_items where rental_id=d and name='Transportation'));
    perform service_prepare_external_payment(receipt,d,auth.uid(),req);
    perform service_bind_allocated_stripe(receipt,'cs_transfer_paid',null,'https://checkout.stripe.com/synthetic');
    perform service_confirm_allocated_stripe(receipt,'cs_transfer_paid','pi_remainder',17500,'usd',false);
    perform service_confirm_allocated_stripe(receipt,'cs_transfer_paid','pi_remainder',17500,'usd',false);
    assert (select deposit_held_amount=300 and deposit_status='held' and payment_status='paid' and not agreement_signed from rentals where id=d);
    assert (select count(*)=1 from rental_deposit_allocations where holder_rental_id=d);
   end;
  end if;
  if mode='mixed' then assert (select sum(amount_held) filter(where payment_provider='local')=100 and sum(amount_held) filter(where payment_provider='stripe')=200
    from rental_deposit_allocations where holder_rental_id=d); end if;
 end loop;
end $$;
-- Same customer, independently funded external deposit and open rent amendment.
do $$
declare s uuid; d uuid; q jsonb; actor uuid:=auth.uid(); req jsonb; receipt uuid:=gen_random_uuid();
begin
 perform pg_temp.lab_reset('stripe');
 select source,target into s,d from lab_pair;
 perform set_config('session_replication_role','replica',true);
 update rentals set rental_total=99,base_rental_total=99,tax_amount=9.26,service_fee_total=3,payment_amount_cents=41126,
  pickup_time='5:00 PM',return_time='5:00 PM' where id=s;
 update rental_vehicle_assignments set assigned_until='2026-12-20 20:53:38.905633+00' where rental_id=s;
 update rentals set rental_total=78,base_rental_total=78,tax_amount=7.29,service_fee_total=2 where id=d;
 perform set_config('session_replication_role','origin',true);
 req:=jsonb_build_object('version',2,'kind','rental_payment','funding','external','charges','[]'::jsonb,
  'amountCents',30000,'rentalAmountCents',0,'depositAmountCents',30000,'creditAmountCents',0,
  'expectedRentalDueCents',8729,'expectedDepositDueCents',30000,'paymentMethod','cash','receivedDate',current_date-1);
 perform service_prepare_external_payment(receipt,d,actor,req);
 perform service_finish_external_payment(receipt,actor,false);
 perform set_config('request.jwt.claim.role','authenticated',true);
 q:=admin_rental_transfer_workspace(s)->'targets'->0->'quote';
 assert q is not null and q->>'blocked' is null and (q->>'depositDue')::numeric=0 and (q->>'rentDue')::numeric=87.29,q::text;
 perform set_config('request.jwt.claim.role','service_role',true);
 begin
  perform admin_apply_rental_transfer(s,d,true,true,'Test',gen_random_uuid(),q,actor);
  raise exception 'Existing deposit accepted twice';
 exception when others then if sqlerrm not like 'No eligible transfer%' then raise; end if; end;
 perform admin_apply_rental_transfer(s,d,false,true,'Test',gen_random_uuid(),q,actor);
 assert (select count(*)=2 from rental_deposit_allocations where holder_rental_id in(s,d) and amount_held=300);
 assert (select amount_held=300 and holder_rental_id=d from rental_deposit_allocations where flex_payment_receipt_id=receipt);
 assert (select total_amount=87.29-(q->>'unused')::numeric from rental_charge_items where rental_id=d and status='pending' and charge_type='rental_amendment') is true;
 perform set_config('request.jwt.claim.role','authenticated',true);
 assert jsonb_array_length(admin_rental_transfer_workspace(d)->'history')=1;
end $$;
rollback;
