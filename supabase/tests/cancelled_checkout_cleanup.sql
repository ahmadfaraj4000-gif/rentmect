begin;

do $$
declare
 rid uuid;
 car uuid; renter uuid:=gen_random_uuid(); hold uuid; license uuid; insurance uuid; result jsonb;
begin
 perform set_config('request.jwt.claim.sub',(select user_id::text from public.rental_operations_staff limit 1),true);
 insert into auth.users(id) values(renter);
 insert into public.profiles(id,role,date_of_birth) values(renter,'customer','1980-01-01') on conflict(id) do update set date_of_birth=excluded.date_of_birth;
 insert into public.vehicles(name,daily_rate,security_deposit,status,is_active,published)
 values('Synthetic deletion regression',69,0,'available',true,false) returning id into car;
 insert into public.pending_bookings(vehicle_id,pickup_date,return_date,pickup_time,return_time,source,status,expires_at)
 values(car,current_date+10,current_date+17,'9:00 AM','9:00 AM','website','converted',now()+interval '25 minutes') returning id into hold;
 insert into public.rentals(user_id,vehicle_id,pickup_date,pickup_time,return_date,return_time,status,source_pending_booking_id,
    rental_total,security_deposit,payment_status,stripe_checkout_session_id,checkout_expires_at)
 values(renter,car,current_date+10,'9:00 AM',current_date+17,'9:00 AM','pending',hold,483,0,'pending','cs_synthetic_cleanup',
    now()+interval '25 minutes') returning id into rid;
 update public.vehicles set status='reserved' where id=car;
 insert into public.rental_documents(rental_id,user_id,document_type,file_path) values
   (rid,renter,'license',renter||'/license/synthetic') returning id into license;
 insert into public.rental_documents(rental_id,user_id,document_type,file_path) values
   (rid,renter,'insurance',renter||'/insurance/synthetic') returning id into insurance;

 update public.rentals set status='cancelled' where id=rid;
 assert (select checkout_expires_at is null and payment_due_at is null from public.rentals where id=rid);
 assert (select status='expired' and expires_at<=now() from public.pending_bookings where id=hold);
 assert (select status='available' from public.vehicles where id=car);
 assert (select session_id='cs_synthetic_cleanup' from public.cancelled_rental_cleanup where rental_id=rid);
 assert public.delete_cancelled_checkout(rid,false)->>'sessionId'='cs_synthetic_cleanup';
 begin
   perform public.delete_cancelled_checkout(rid,true);
   raise exception 'Unverified checkout deleted';
 exception when raise_exception then if sqlerrm not like 'Close the unpaid%' then raise; end if; end;
 update public.rentals set stripe_checkout_session_id=null, payment_amount_cents=37645 where id=rid;
 result:=public.delete_cancelled_checkout(rid,true);
 assert (result->>'deleted')::boolean and not exists(select from public.rentals where id=rid);
 assert exists(select from public.rental_documents where id=license and rental_id is null);
 assert not exists(select from public.rental_documents where id=insurance);
 assert (select files=jsonb_build_array(jsonb_build_object('bucket','rental-documents','path',renter||'/insurance/synthetic'))
   from public.cancelled_rental_cleanup where id=(result->>'cleanupId')::uuid);
 set constraints all immediate;
end $$;
rollback;
