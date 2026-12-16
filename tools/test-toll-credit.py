"""Run the toll package migration and posting tests on a disposable local PostgreSQL cluster."""
from pathlib import Path
import os, subprocess, tempfile

root = Path(__file__).resolve().parents[1]
schema = (root / 'supabase/migrations/20261216050000_rental_services.sql').read_text()
migration = root / 'supabase/migrations/20261216110000_toll_package_balance.sql'
setup = """
create role anon;
create role authenticated;
create schema auth;
create function auth.uid() returns uuid language sql as $$select '00000000-0000-0000-0000-000000000001'::uuid$$;
create function public.rental_service_access(uuid,boolean) returns boolean language sql as $$select true$$;
create function public.rentmect_has_permission(text) returns boolean language sql as $$select true$$;
create function public.is_admin() returns boolean language sql as $$select true$$;
create function public.rental_vehicle_possession_contains(uuid,uuid,timestamptz) returns boolean language sql as $$select true$$;
create function auth.role() returns text language sql as $$select 'service_role'::text$$;
create table billing_automation_settings(id boolean primary key, tollspot_auto_create_charges boolean default true,tollspot_automatic_sync_enabled boolean default true);
insert into billing_automation_settings(id) values(true);
create table vehicles(id uuid, tollspot_enabled boolean);
create table tollspot_vehicle_mappings(vehicle_id uuid, tollspot_vehicle_id text, active boolean);
create table tollspot_plate_assignments(vehicle_id uuid,plate_number text,plate_state text,plate_country text,assigned_at timestamptz,removed_at timestamptz);
create table rental_vehicle_assignments(vehicle_id uuid,rental_id uuid);
create table profiles(id uuid, email text, role text);
create table rentals(id uuid default gen_random_uuid(),user_id uuid default auth.uid(),vehicle_id uuid default gen_random_uuid(),billable_days int, pickup_date date,return_date date,status text default 'approved',payment_status text,checkout_creation_token text);
create table rental_charge_items(id uuid default gen_random_uuid() primary key,rental_id uuid,user_id uuid,name text,charge_type text,description text,amount numeric,taxable boolean,tax_amount numeric,total_amount numeric,included_in_initial_payment boolean,status text,created_by uuid,source_type text,source_reference text,external_refunded_amount numeric default 0, unique(source_type,source_reference));
create table tollspot_transactions(tollspot_vehicle_id text,license_plate_state text,license_plate_country text,id uuid default gen_random_uuid(),tollspot_transaction_id text unique, rental_id uuid,toll_amount numeric,total_amount numeric,vehicle_id uuid,status text,transaction_type text,occurred_at timestamptz,exit_location text,road_or_plaza text,agency text,match_method text, match_candidate_count int,review_reason text,ignored_reason text,rental_charge_item_id uuid,reviewed_by uuid,reviewed_at timestamptz,updated_at timestamptz,transponder_number text,license_plate text);
create table rental_audit_events(rental_id uuid,user_id uuid,actor_id uuid,event_type text,event_payload jsonb);
create table admin_audit_logs(actor_user_id uuid,actor_email text,actor_role text,action text,entity_type text,entity_id text,metadata jsonb);

"""
tests = """
begin;
do $$
declare d int; r uuid; a uuid; b jsonb; total numeric;
begin
insert into rentals(billable_days) values(10) returning id into r;
assert (rental_toll_plan(r)#>>'{prices,Daily}')::numeric=99.90;
foreach d in array array[1,6,8,14,10] loop
  update rentals set billable_days=d where id=r;
  assert rental_toll_plan(r)#>>'{prices,Weekly}' is null;
  begin
    perform rental_toll_plan(r,'Weekly',39.99);
    raise exception 'invalid weekly accepted';
  exception when others then if sqlerrm not like 'Weekly requires%' then raise;end if;end;
end loop;
perform rental_toll_plan(r,'Daily',99.90);
update rentals set billable_days=7;
insert into rentals(billable_days) values(7) returning id into r;
assert (rental_toll_plan(r)#>>'{prices,Weekly}')::numeric=39.99;
begin
  perform rental_toll_plan(r,'Weekly',24.99);
  raise exception 'stale weekly quote accepted';
exception when others then if sqlerrm not like 'Rental or price changed%' then raise; end if; end;
perform rental_toll_plan(r,'Weekly',39.99);
assert (select total_amount from rental_charge_items where rental_id=r)=39.99;
insert into rentals(billable_days) values(11) returning id into r;
perform rental_toll_plan(r,'Whole rental',99.99);
assert rental_toll_plan(r)#>>'{balance,remaining}' is null;
begin perform rental_toll_plan(r,'Whole rental',99.99);raise exception 'duplicate';exception when others then if sqlerrm not like 'Rental or price%' then raise;end if;end;
update rental_charge_items set status='paid' where rental_id=r;
insert into tollspot_transactions(tollspot_transaction_id,toll_amount,total_amount) values('manual',38.99,48.98) returning id into a;
perform admin_assign_tollspot_transaction_to_rental(a,r,'Confirmed synthetic assignment');
perform admin_assign_tollspot_transaction_to_rental(a,r,'Duplicate synthetic assignment');
assert rental_toll_plan(r)#>>'{balance,remaining}'='61.00';
insert into tollspot_transactions(tollspot_transaction_id,toll_amount,total_amount) values('auto1',61,70.99),('auto2',5,14.99),('auto3',8,17.99);
with matched as(update tollspot_transactions set rental_id=r where rental_id is null returning *)
insert into rental_charge_items(rental_id,user_id,charge_type,amount,total_amount,source_type,source_reference,status)
select r,auth.uid(),'toll',total_amount,total_amount,'tollspot',tollspot_transaction_id,'pending' from matched order by tollspot_transaction_id;
insert into rental_charge_items(rental_id,user_id,charge_type,amount,total_amount,source_type,source_reference,status)
values(r,auth.uid(),'toll',8,8,'tollspot','auto3','pending') on conflict do nothing;
b:=rental_toll_plan(r)->'balance';
raise notice '%',b;
assert b @> '{"remaining":0,"used":99.99,"excess":13,"fees":9.99,"crossings":4}';
select sum(total_amount) into total from rental_charge_items where rental_id=r and status='pending';
assert total=22.99;
insert into rentals(billable_days) values(7) returning id into r;
perform rental_toll_plan(r,'Weekly',39.99);
update rental_charge_items set status='paid' where rental_id=r;
insert into tollspot_transactions(tollspot_transaction_id,toll_amount,total_amount) values('split',45,54.99) returning id into a;
update billing_automation_settings set tollspot_auto_create_charges=true;
assert (select not tollspot_auto_create_charges and tollspot_automatic_sync_enabled from billing_automation_settings);
insert into vehicles select vehicle_id,true from rentals where id=r;
insert into tollspot_vehicle_mappings select vehicle_id,'test-car',true from rentals where id=r;
update tollspot_transactions set status='received',tollspot_vehicle_id='test-car' where id=a;
perform service_match_tollspot_transactions(array[a]);
perform service_match_tollspot_transactions(array[a]);
perform service_create_tollspot_charge(a);
assert (select status='matched' and rental_id=r and rental_charge_item_id is null from tollspot_transactions where id=a);
assert not exists(select from rental_charge_items where source_reference='split');
assert (rental_toll_plan(r)#>>'{balance,remaining}')::numeric=39.99;
begin
 perform admin_charge_matched_toll(a,r,12);
 raise exception 'Stale amount accepted';
exception when others then if sqlerrm not like 'The rental or toll amount changed%' then raise;end if;end;
assert not exists(select from toll_credit_usage where crossing='split');
perform admin_charge_matched_toll(a,r,54.99);
perform admin_charge_matched_toll(a,r,54.99);
perform service_match_tollspot_transactions(array[a]);
assert (rental_toll_plan(r)->'balance') @> '{"used":39.99,"remaining":0,"excess":5.01,"fees":9.99,"crossings":1}';
assert (select total_amount from rental_charge_items where source_reference='split')=15.00;
insert into rentals(billable_days) values(7) returning id into r;
update tollspot_vehicle_mappings set vehicle_id=(select vehicle_id from rentals where id=r);
insert into vehicles select vehicle_id,true from rentals where id=r;
insert into tollspot_transactions(tollspot_transaction_id,tollspot_vehicle_id,status,toll_amount,total_amount)
 values('covered','test-car','received',10,10) returning id into a;
perform service_match_tollspot_transactions(array[a]);
assert not exists(select from rental_charge_items where rental_id=r);
perform rental_toll_plan(r,'Weekly',39.99);
update rental_charge_items set status='paid' where rental_id=r;
perform admin_charge_matched_toll(a,r,10);
perform admin_charge_matched_toll(a,r,10);
assert (select status='waived' from rental_charge_items where source_reference='covered');
assert (rental_toll_plan(r)->'balance') @> '{"remaining":29.99,"fees":0,"crossings":1}';
end $$;
rollback;
"""
with tempfile.TemporaryDirectory(prefix='toll-test-',dir='/tmp') as d:
    env = {k:v for k,v in os.environ.items() if not k.startswith('PG')}
    def run(*args, **kw):
        subprocess.run(args, check=True, env=env, stdout=subprocess.DEVNULL, **kw)
    run('initdb','-D',d+'/db','--no-locale','-E','UTF8','--auth-local=trust','--auth-host=reject')
    run('pg_ctl','-D',d+'/db','-o',f"-k {d} -h ''",'-l',d+'/db.log','start')
    try:
        prior = schema[schema.index('create unique index rental_one_toll_plan'):schema.index('revoke all on function public.save_rental_service,public.review_rental_driver,public.rental_toll_plan')]
        prior += schema[schema.index('create table public.toll_credit_usage'):schema.index('do $$',schema.index('create trigger use_package_credit'))]
        run('psql','-X','-h',d,'-d','postgres','-v','ON_ERROR_STOP=1',input=setup+prior+migration.read_text()+(root/'supabase/migrations/20261216120000_weekly_toll_price.sql').read_text()+(root/'supabase/migrations/20261216130000_staff_post_tolls.sql').read_text()+tests,text=True)
    finally:
        run('pg_ctl','-D',d+'/db','stop')
