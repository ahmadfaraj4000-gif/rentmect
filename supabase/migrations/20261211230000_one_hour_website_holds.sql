begin;

alter table public.pending_bookings alter column expires_at set default (now() + interval '1 hour');

-- Preserve each deployed function's payment, inventory and abuse-prevention logic.
-- Converted holds keep the expiry issued at creation, including during rollout.
do $migration$
declare
  routine regprocedure;
  definition text;
begin
  for routine in
    select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('convert_customer_pending_booking', 'convert_website_hold_to_rental',
      'create_rate_limited_website_booking_hold', 'create_website_pending_booking',
      'create_website_pending_booking_with_token', 'expire_customer_checkout_hold',
      'expire_stale_customer_checkout_holds', 'initialize_rental_lifecycle')
    and (prosrc like '%25-minute%' or prosrc like '%interval ''25 minutes''%')
  loop
    definition := pg_get_functiondef(routine);
    definition := replace(definition, 'interval ''25 minutes''', 'interval ''1 hour''');
    execute replace(definition, '25-minute checkout', 'checkout');
  end loop;
end $migration$;

commit;
