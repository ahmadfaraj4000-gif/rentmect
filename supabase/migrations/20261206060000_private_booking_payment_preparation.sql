begin;
-- Draft IDs stay server-side until the customer passes the normal checkout checks.
create table public.booking_payment_preparations (
  rental_id uuid primary key references public.rentals(id) on delete cascade,
  fingerprint text not null,
  session_id text not null,
  expires_at timestamptz not null
);
alter table public.booking_payment_preparations enable row level security;
revoke all on public.booking_payment_preparations from public, anon, authenticated;
grant select, insert, update, delete on public.booking_payment_preparations to service_role;
select cron.schedule('expire-booking-payment-preparations','37 * * * *',
  'delete from public.booking_payment_preparations where expires_at <= now()');
-- Serialize repricing with checkout creation. An attached session must be retired at Stripe first.
do $$
declare original text := pg_get_functiondef('public.apply_customer_discount_to_rental(uuid,text)'::regprocedure);
marker text := 'if v_rental.discount_reserved then return v_rental; end if;';
begin
  if strpos(original,marker) = 0 then raise exception 'Missing discount reservation guard'; end if;
  execute replace(original,marker,marker || $guard$
  if v_rental.checkout_creation_token is not null or v_rental.stripe_checkout_session_id is not null then
    raise exception 'Payment is being updated. Retry applying your code.';
  end if;$guard$);
end $$;
notify pgrst,'reload schema';
commit;
