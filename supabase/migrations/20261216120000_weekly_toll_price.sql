begin;
set local lock_timeout='4s';
-- Change future quotes only. Existing charges, credit usage and signed snapshots stay intact.
do $migration$
declare
  definition text := pg_get_functiondef('public.rental_toll_plan(uuid,text,numeric)'::regprocedure);
  prior text := $price$'Weekly',case when days=7 then 24.99 end$price$;
  updated text := $price$'Weekly',case when days=7 then 39.99 end$price$;
begin
  if strpos(definition,prior)=0 or strpos(definition,$guard$choice='Weekly' and days<>7$guard$)=0 then
    raise exception 'Unexpected weekly quote or eligibility guard';
  end if;
  execute replace(definition,prior,updated);
end $migration$;
commit;
