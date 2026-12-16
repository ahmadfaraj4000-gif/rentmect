"""Run the toll package migration and posting tests on a disposable local PostgreSQL cluster."""
from pathlib import Path
import os, subprocess, tempfile

root = Path(__file__).resolve().parents[1]
schema = (root / 'supabase/migrations/20261216050000_rental_services.sql').read_text()
migration = root / 'supabase/migrations/20261216110000_toll_package_balance.sql'
setup = """
$(sed '/create unique index rental_one_toll_plan/,$d' /tmp/rental-gates/tollsetup.sql)
"""
tests = """
begin;
do $$
declare r uuid; a uuid; b jsonb; total numeric;
begin
insert into rentals(billable_days) values(10) returning id into r;
assert (rental_toll_plan(r)#>>'{prices,Daily}')::numeric=99.90;
begin perform rental_toll_plan(r,'Weekly',24.99);raise exception 'invalid weekly';exception when others then if sqlerrm not like 'Weekly requires%' then raise;end if;end;
perform rental_toll_plan(r,'Daily',99.90);
update rentals set billable_days=7;
insert into rentals(billable_days) values(7) returning id into r;
perform rental_toll_plan(r,'Weekly',24.99);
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
perform rental_toll_plan(r,'Weekly',24.99);
update rental_charge_items set status='paid' where rental_id=r;
insert into tollspot_transactions(tollspot_transaction_id,toll_amount,total_amount) values('split',30,39.99) returning id into a;
perform admin_assign_tollspot_transaction_to_rental(a,r,'Confirmed synthetic assignment');
assert (select total_amount from rental_charge_items where source_reference='split')=15.00;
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
        run('psql','-X','-h',d,'-d','postgres','-v','ON_ERROR_STOP=1',input=setup+prior+migration.read_text()+tests,text=True)
    finally:
        run('pg_ctl','-D',d+'/db','stop')
