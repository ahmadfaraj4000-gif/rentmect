begin;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
\ir fixtures/account_fixture.sql
do $$ declare rid uuid; token uuid; begin
 perform set_config('request.jwt.claim.role','service_role',true);
 rid:=pg_temp.account_fixture(0,0);
 token:=service_reserve_booking_checkout(rid,(select user_id from rentals where id=rid),51367,gen_random_uuid(),null);
 assert service_reserve_initial_checkout(rid,(select user_id from rentals where id=rid),51367,gen_random_uuid())=token;
 perform service_attach_initial_checkout(rid,token,'cs_synthetic_full_schema');
 begin
   perform service_reserve_booking_checkout(rid,(select user_id from rentals where id=rid),51367,gen_random_uuid(),null);
   raise exception 'Stale booking checkout was accepted';
 exception when raise_exception then
   if sqlerrm not like 'Another checkout just started%' then raise; end if;
 end;
 assert (select checkout_creation_token is null and stripe_checkout_session_id='cs_synthetic_full_schema' from rentals where id=rid);
 set constraints all immediate; set constraints all deferred;
 raise notice 'PASS full schema: initial checkout reservation, retry and attachment';
end $$;
rollback;
