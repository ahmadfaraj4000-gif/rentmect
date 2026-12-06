begin;
set local request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
do $$
declare
  rid uuid := pg_temp.account_fixture();
  c rental_charge_items%rowtype;
  old_version timestamptz;
begin
  c := admin_add_rental_charge(rid,'Cleaning fee','cleaning',75,true);
  old_version := c.updated_at;
  perform admin_change_additional_charge(c.id,c.updated_at,'edit','Cleaning fee',75,false);
  select * into strict c from rental_charge_items where id=c.id;
  assert c.tax_amount=0 and c.total_amount=75 and not c.taxable;
  begin
    perform admin_change_additional_charge(c.id,old_version,'delete');
    raise exception 'Accepted stale delete';
  exception when others then if sqlerrm not like 'This charge changed.%' then raise; end if; end;
  update rental_charge_items set checkout_creation_token=gen_random_uuid() where id=c.id;
  begin
    perform admin_change_additional_charge(c.id,c.updated_at,'delete');
    raise exception 'Accepted reserved delete';
  exception when others then if sqlerrm not like 'Only unpaid manual%' then raise; end if; end;
  update rental_charge_items set checkout_creation_token=null where id=c.id;
  perform admin_change_additional_charge(c.id,c.updated_at,'delete');
  assert not exists(select 1 from rental_charge_items where id=c.id);
  assert exists(select 1 from rental_audit_events where rental_id=rid and actor_id=auth.uid() and event_type='additional_charge_deleted');
end $$;
rollback;
