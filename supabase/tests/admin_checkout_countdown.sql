-- Disposable full-schema database only.
begin;
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
do $$
declare rid uuid:=pg_temp.account_fixture(); car uuid; customer uuid; bid uuid; h jsonb; d date:=current_date+7;
begin
 assert not has_function_privilege('anon','admin_available_car_cards(date,text,date,text)','execute');
 assert not has_function_privilege('authenticated','admin_checkout_state(uuid)','execute');
 perform set_config('session_replication_role','replica',true);
 update rentals set status='cancelled',starting_mileage=null where id=rid returning vehicle_id,user_id into car,customer;
 insert into pending_bookings(vehicle_id,status,source,pickup_date,pickup_time,return_date,return_time,created_at,expires_at)
 values(car,'pending','website',d,'9:00 AM',d+1,'9:00 AM',now()-interval '29 minutes',now()+interval '31 minutes') returning id into bid;
 perform set_config('session_replication_role','origin',true);
 select hold into strict h from admin_available_car_cards(d,'9:00 AM',d+1,'9:00 AM') where vehicle_id=car and not available;
 assert h->>'stage'='guest' and (h->>'can_release')::boolean;
 begin perform admin_release_checkout_hold(bid,car,h->>'version');raise exception 'Too early';
 exception when others then assert sqlerrm like 'Hold cannot%',sqlerrm; end;
 update pending_bookings set created_at=now()-interval '30 minutes',user_id=customer where id=bid;
 begin perform admin_release_checkout_hold(bid,car,h->>'version');raise exception 'Stale release';
 exception when others then assert sqlerrm like 'Hold cannot%',sqlerrm; end;
 h:=admin_checkout_state(bid);assert h->>'stage'='signed';
 perform set_config('request.jwt.claim.sub',customer::text,true);
 begin perform admin_release_checkout_hold(bid,car,h->>'version');raise exception 'Unauthorized';
 exception when insufficient_privilege then null;end;
 perform set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
 perform admin_release_checkout_hold(bid,car,h->>'version');
 assert (select available from admin_available_car_cards(d,'9:00 AM',d+1,'9:00 AM') where vehicle_id=car);
 perform set_config('session_replication_role','replica',true);
 update pending_bookings set status='converted',expires_at=now()+interval '30 minutes' where id=bid;
 update rentals set status='documents_needed',pickup_date=d,return_date=d+1,booking_source='website_hold',
   source_pending_booking_id=bid,checkout_expires_at=now()+interval '30 minutes',payment_due_at=now()+interval '30 minutes',
   stripe_checkout_session_id='cs_synthetic' where id=rid;
 perform set_config('session_replication_role','origin',true);
 select hold into strict h from admin_available_car_cards(d,'9:00 AM',d+1,'9:00 AM') where vehicle_id=car;
 assert h->>'stage'='processing' and not (h->>'can_release')::boolean;
 begin perform admin_release_checkout_hold(bid,car,h->>'version');raise exception 'Processing release';
 exception when others then assert sqlerrm like 'Hold cannot%',sqlerrm; end;
 perform set_config('session_replication_role','replica',true);
 update rentals set stripe_checkout_session_id=null,payment_status='paid' where id=rid;
 assert admin_checkout_state(bid) is null;
 update rentals set payment_status='pending' where id=rid;
 perform set_config('session_replication_role','origin',true);
 perform admin_release_checkout_hold(bid,car,admin_checkout_state(bid)->>'version');
 assert (select status='cancelled' from rentals where id=rid);
 assert (select available from admin_available_car_cards(d,'9:00 AM',d+1,'9:00 AM') where vehicle_id=car);
end $$;
rollback;
