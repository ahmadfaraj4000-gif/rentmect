begin;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
select set_config('request.jwt.claim.role','authenticated',true);
\ir fixtures/account_fixture.sql
do $$ declare rid uuid; mid uuid; card jsonb; code text; customer uuid; new_rental rentals; begin
 insert into reward_members(phone,full_name) values('+12025550123','Synthetic Renter') returning id into mid;
 for i in 1..4 loop
 rid:=pg_temp.account_fixture();
 if i=1 then select user_id into customer from rentals where id=rid;end if;
 perform set_config('session_replication_role','replica',true);
 update rentals set status='completed',user_id=customer where id=rid; update profiles set phone='+12025550123' where id=customer;
 perform set_config('session_replication_role','origin',true);
 card:=manage_rewards('',mid,rid);
 assert (card->>'points')::int=i;
 begin perform manage_rewards('',mid,rid);raise exception 'duplicate accepted';exception when others then assert sqlerrm like '%already earned%';end;
 end loop;
 assert jsonb_array_length(card->'coupons')=1;
 card:=manage_rewards('',mid,null,(card->'history'->0->>'id')::uuid);
 assert jsonb_array_length(card->'coupons')=0;
 card:=manage_rewards('',mid,(card->'history'->0->>'rental')::uuid);
 code:=card->'coupons'->>0;
 assert code like 'RENT25-%';
 rid:=pg_temp.account_fixture();
 perform set_config('session_replication_role','replica',true);
 update rentals set status='pending',payment_status='pending',paid_at=null,agreement_signed=false where id=rid;
 perform set_config('session_replication_role','origin',true);
 new_rental:=apply_customer_discount_to_rental(rid,code);
 assert new_rental.rental_total=362.25 and new_rental.security_deposit=300 and not new_rental.agreement_signed;
 assert jsonb_array_length(reward_card(mid)->'coupons')=0;
 update rentals set status='cancelled' where id=rid;
 assert jsonb_array_length(reward_card(mid)->'coupons')=1;
 perform set_config('request.jwt.claim.sub',customer::text,true);
 begin perform manage_rewards('',mid);raise exception 'unauthorized';exception when others then assert sqlerrm like 'Rewards permission%';end;
end $$;
rollback;
