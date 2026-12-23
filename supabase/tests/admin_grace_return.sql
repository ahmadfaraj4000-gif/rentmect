begin;
set request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
do $$ declare rid uuid:=pg_temp.account_fixture(); car uuid; customer uuid; item rental_charge_items; due timestamptz;
begin
 perform set_config('session_replication_role','replica',true);
 update rentals set return_date=current_date+1,agreement_version='rentmect-master-v2026-11-23-speed-incidents'
 where id=rid returning vehicle_id,user_id,rentmect_rental_timestamp(return_date,return_time) at time zone 'America/New_York' into car,customer,due;
 perform set_config('session_replication_role','origin',true);
 assert exists(select from rentmect_vehicle_conflicts(car,due,due+interval '2 hours') where kind='return_grace');
 assert not exists(select from rentmect_vehicle_conflicts(car,due+interval '2 hours',due+interval '1 day'));
 begin
   perform admin_add_rental_charge(rid,'Late fee','late_fee',25,true,null);
   raise exception 'Missing confirmation';
 exception when sqlstate 'P6501' then null; end;
 perform set_config('request.jwt.claim.sub',customer::text,true);
 begin
   perform admin_override_return_grace(rid,'Late fee','late_fee',25,true,null);
   raise exception 'Customer override accepted';
 exception when others then assert sqlerrm like 'You need permission%',sqlerrm; end;
 perform set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
 item:=admin_override_return_grace(rid,'Late fee','late_fee',25,true,null);
 assert item.status='pending' and item.amount=25;
 assert (select count(*)=1 from rental_charge_items where rental_id=rid and charge_type='late_fee');
 assert exists(select from rental_audit_events where rental_id=rid and event_type='admin_return_grace_override');
 assert not exists(select from rentmect_vehicle_conflicts(car,due+interval '2 hours',due+interval '1 day'));
 -- A confirmed override is scoped to one call, including within the two hours.
 perform set_config('session_replication_role','replica',true);
 update rentals set return_date=((now()-interval '1 hour') at time zone 'America/New_York')::date,
   return_time=to_char((now()-interval '1 hour') at time zone 'America/New_York','FMHH12:MI AM')
   where id=rid;
 perform set_config('session_replication_role','origin',true);
 assert not exists(select from rentmect_vehicle_conflicts(car,now()+interval '90 days',now()+interval '91 days'));
 begin
   perform admin_add_rental_charge(rid,'Late day','late_rental_day',69,true,null);
   raise exception 'Override leaked to another charge';
 exception when sqlstate 'P6501' then null; end;
 item:=admin_override_return_grace(rid,'Late day','late_rental_day',69,true,null);
 assert item.status='pending' and item.amount=69;
 rid:=pg_temp.account_fixture();
 perform set_config('session_replication_role','replica',true);
 update rentals set return_date=current_date-2 where id=rid returning vehicle_id into car;
 perform set_config('session_replication_role','origin',true);
 assert exists(select from rentmect_vehicle_conflicts(car,now()+interval '5 years',now()+interval '6 years') where kind='physical_return');
 assert not (select available from get_fleet_availability(current_date+90,'9:00 AM',current_date+91,'9:00 AM') where vehicle_id=car);
 assert not exists(select from rentmect_vehicle_conflicts(car,now()+interval '1 day',now()+interval '2 days',rid));
 perform reconcile_overdue_rentals();
 assert not exists(select from rental_charge_items where rental_id=rid and charge_type in ('late_fee','late_rental_day'));
 update rentals set status='return_initiated' where id=rid;
 assert not (select available from get_fleet_availability(current_date+90,'9:00 AM',current_date+91,'9:00 AM') where vehicle_id=car);
 perform admin_inspect_and_complete_rental_return(rid,1100,true,true,true,false,'release',null,'available',false,null);
 assert (select available from get_fleet_availability(current_date+90,'9:00 AM',current_date+91,'9:00 AM') where vehicle_id=car);
end $$;
rollback;
