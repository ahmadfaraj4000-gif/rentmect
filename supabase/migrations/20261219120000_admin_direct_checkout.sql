begin;
set local lock_timeout='5s';

-- Staff may collect via hosted Checkout before pickup paperwork is complete.
-- Customer self-service and off-session card charges retain the checklist.
create or replace function public.check_initial_stripe_receipt() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.funding_kind='stripe' and new.rental_amount_cents>0 and new.status='pending' then
   if auth.role()='service_role' and new.request->>'origin'='admin_checkout'
      and new.request->>'collectionMode'='checkout' then
     perform require_external_payment_actor(new.actor_id,'payment.collect');
   elsif cardinality(booking_payment_checklist(new.rental_id))>0 then
     raise exception 'Complete the booking steps before collecting payment.';
   end if;
   delete from booking_payment_requests where rental_id=new.rental_id;
 end if;
 return new;
end $$;
commit;
