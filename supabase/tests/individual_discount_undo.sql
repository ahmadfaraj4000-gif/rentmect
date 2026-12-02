begin;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
select set_config('request.jwt.claim.role','authenticated',true);
\ir fixtures/account_fixture.sql
do $$ declare rid uuid; original uuid; mistaken uuid; newer uuid; k uuid:=gen_random_uuid(); second_key uuid:=gen_random_uuid(); result jsonb;
 paid numeric; begin
 rid:=pg_temp.account_fixture(50,35);
 perform set_config('session_replication_role','replica',true);
 update rentals set rental_total=1200,base_rental_total=1200,tax_amount=76.20 where id=rid;
 perform set_config('session_replication_role','origin',true);
 paid:=rentmect_rental_net_paid_amount(rid);
 result:=admin_apply_manual_rental_discount(rid,'fixed',263,'First existing discount',gen_random_uuid(),auth.uid());
 original:=(result->'amendment'->>'id')::uuid;
 result:=admin_apply_manual_rental_discount(rid,'fixed',713,'Mistaken payment entry',gen_random_uuid(),auth.uid());
 mistaken:=(result->'amendment'->>'id')::uuid;
 result:=admin_apply_manual_rental_discount(rid,'fixed',743,'Later valid concession',gen_random_uuid(),auth.uid());
 newer:=(result->'amendment'->>'id')::uuid;
 assert (select amount=450 from admin_current_discount_entries(rid) where entry_id=mistaken);
 perform admin_prepare_discount_change(rid,k,743,mistaken,'Entered as a discount by mistake');
 perform admin_prepare_discount_change(rid,second_key,743,mistaken,'Second concurrent correction');
 begin
  perform admin_apply_manual_rental_discount(rid,'remove',0,'Entered as a discount by mistake',k,auth.uid());
  raise exception 'Expected aggregate removal rejection';
 exception when others then assert sqlerrm like 'This discount changed%'; end;
 result:=admin_apply_manual_rental_discount(rid,'fixed',293,'Entered as a discount by mistake',k,auth.uid());
 assert (result->'rental'->>'manual_discount_amount')::numeric=293;
 assert (result->'amendment'->'new_values'->>'reverses_discount_id')::uuid=mistaken;
 assert (select count(*)=2 and sum(amount)=293 from admin_current_discount_entries(rid) where entry_id in (original,newer));
 assert not exists(select from admin_current_discount_entries(rid) where entry_id=mistaken);
 assert rentmect_rental_net_paid_amount(rid)=paid;
 perform admin_prepare_discount_change(rid,k,743,mistaken,'Entered as a discount by mistake');
 result:=admin_apply_manual_rental_discount(rid,'fixed',293,'Entered as a discount by mistake',k,auth.uid());
 assert (result->>'idempotent_replay')::boolean;
 begin
  perform admin_apply_manual_rental_discount(rid,'fixed',293,'Second concurrent correction',second_key,auth.uid());
  raise exception 'Expected stale reversal rejection';
 exception when others then assert sqlerrm like 'Discount details changed%'; end;
 -- Historical rate edits sometimes saved only the new discount in their snapshot.
 perform set_config('session_replication_role','replica',true);
 update rental_amendments set created_at=case id when original then '2026-08-01'::timestamptz
   when mistaken then '2026-08-03'::timestamptz when newer then '2026-08-04'::timestamptz
   else '2026-08-05'::timestamptz end where rental_id=rid;
 insert into rental_amendments
   select (jsonb_populate_record(null::rental_amendments,to_jsonb(m)||jsonb_build_object(
     'id',gen_random_uuid(),'idempotency_key',gen_random_uuid(),'created_at','2026-08-02',
     'old_values','{}'::jsonb,'new_values',jsonb_build_object('manual_discount_amount',263.99)))).*
   from rental_amendments m where m.id=original;
 perform set_config('session_replication_role','origin',true);
 assert (select count(*)=2 and sum(amount)=293.99 from admin_current_discount_entries(rid));
 assert (select amount=263.99 from admin_current_discount_entries(rid) where adjusted_balance);
end $$;
rollback;
