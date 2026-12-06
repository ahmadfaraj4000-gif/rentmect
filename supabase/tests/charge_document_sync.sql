begin;
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
do $$
declare
  rid uuid := pg_temp.account_fixture(300,813.67);
  c rental_charge_items%rowtype;
  statement_job uuid; fee_job uuid; snapshot jsonb;
begin
  c := admin_add_rental_charge(rid,'Old cleaning fee','cleaning',75,true,'Old note');
  perform admin_add_rental_charge(rid,'Separate fee','other',10,false);
  insert into email_outbox(event_key,email_type,rental_id,user_id,recipient_email,payload)
    values('test-balance','renter_balance_statement',rid,c.user_id,'test@example.invalid',
      jsonb_build_object('statement',build_rental_balance_statement(rid)->>'statement')) returning id into statement_job;
  insert into email_outbox(event_key,email_type,rental_id,user_id,recipient_email,payload)
    values('additional_charge_due:'||c.id,'additional_charge_due',rid,c.user_id,'test@example.invalid','{}')
    on conflict (event_key) do update set status='pending' returning id into fee_job;
  -- An amount or tax correction must propagate even if the label stays the same.
  perform admin_change_additional_charge(c.id,c.updated_at,'edit',c.name,50,false);
  select * into strict c from rental_charge_items where id=c.id;
  snapshot := build_rental_balance_statement(rid);
  assert c.description='Old note' and c.tax_amount=0 and c.total_amount=50;
  assert (snapshot->>'due')::numeric=60;
  assert (select payload->>'statement'=snapshot->>'statement' from email_outbox where id=statement_job);
  assert (select payload->>'charge_total'='$50.00' from email_outbox where id=fee_job);
  perform admin_change_additional_charge(c.id,c.updated_at,'edit','Revised fee',20,false,'New note');
  select * into strict c from rental_charge_items where id=c.id;
  snapshot := build_rental_balance_statement(rid);
  assert snapshot->>'statement' like '%Revised fee (New note)%' and snapshot->>'statement' not like '%Old%';
  assert (snapshot->>'due')::numeric=30;
  assert (select payload->>'statement'=snapshot->>'statement' from email_outbox where id=statement_job);
  assert (select payload->>'charge_name'='Revised fee' and payload->>'charge_description'='New note' from email_outbox where id=fee_job);
  perform admin_change_additional_charge(c.id,c.updated_at,'edit','Revised fee',20,false,'');
  select * into strict c from rental_charge_items where id=c.id;
  assert c.description is null;
  assert (select payload->>'statement' not like '%New note%' from email_outbox where id=statement_job);
  assert (select payload->>'charge_description'='' from email_outbox where id=fee_job);
  perform admin_change_additional_charge(c.id,c.updated_at,'delete');
  assert not exists(select 1 from rental_charge_items where id=c.id);
  snapshot := build_rental_balance_statement(rid);
  assert (snapshot->>'due')::numeric=10 and snapshot::text not like '%Revised fee%' and snapshot::text not like '%'||c.id::text||'%';
  assert (select status='pending' and payload->>'statement'=snapshot->>'statement' from email_outbox where id=statement_job);
  assert (select status='cancelled' and payload='{}'::jsonb from email_outbox where id=fee_job);
  select * into strict c from rental_charge_items where rental_id=rid and name='Separate fee';
  perform admin_change_additional_charge(c.id,c.updated_at,'delete');
  assert (select status='cancelled' and payload->>'statement' like '%Paid in full%' from email_outbox where id=statement_job);
  assert not has_function_privilege('authenticated','public.build_rental_balance_statement(uuid)','execute');
end $$;
rollback;
