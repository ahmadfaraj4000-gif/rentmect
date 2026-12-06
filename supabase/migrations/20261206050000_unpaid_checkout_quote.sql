begin;
-- Checkout creation stores the quoted amount before any money is received.
-- Keep status, paid_at, provider intents, ledger, refunds and deposit checks.
do $migration$
declare definition text:=pg_get_functiondef('public.delete_cancelled_checkout(uuid,boolean)'::regprocedure);
  quoted_amount text:=' or coalesce(r.payment_amount_cents,0)<>0';
begin
  if strpos(definition,quoted_amount)=0 then raise exception 'Unexpected deletion guard definition.'; end if;
  execute replace(definition,quoted_amount,'');
end $migration$;
notify pgrst,'reload schema';
commit;
