begin;
set request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
do $$ declare rid uuid; car uuid; due timestamptz; q jsonb; begin
 rid:=pg_temp.account_fixture();
 select vehicle_id, rentmect_rental_timestamp(return_date,return_time) at time zone 'America/New_York'
 into car,due from rentals where id=rid;
 assert exists(select from rentmect_vehicle_conflicts(car,due+interval '119 minutes',due+interval '3 hours'));
 assert not exists(select from rentmect_vehicle_conflicts(car,due+interval '2 hours',due+interval '3 hours'));
 assert not exists(select from rentmect_vehicle_conflicts(car,due,due+interval '1 day',rid));
 assert (select available from get_fleet_availability(current_date,'11:00 AM',current_date+1,'9:00 AM') where vehicle_id=car);
 assert (select event_type='rental' and end_date=current_date and end_time='9:00 AM' from get_admin_calendar_events(current_date,current_date+30) where id=rid);
 assert not exists(select from get_admin_calendar_events(current_date+1,current_date+30) where id=rid);
 q:=admin_preview_rental_extension(rid,current_date+3,'9:00 AM',69,'Agreed extension');
 perform admin_apply_rental_extension(rid,current_date+3,'9:00 AM',69,'Agreed extension',gen_random_uuid(),q->>'revision');
 assert exists(select from rentmect_vehicle_conflicts(car,due+interval '3 days',due+interval '4 days') where kind='return_grace');
 assert not exists(select from rentmect_vehicle_conflicts(car,due+interval '4 days',due+interval '5 days'));
end $$;
rollback;
