begin;
set local lock_timeout='5s';

-- Keep the full checklist available to pickup and saved-card workflows.
-- Self-service still checks ownership, trip details, phone and verified pricing.
create function public.booking_payment_blockers(p_rental_id uuid) returns text[]
language sql stable security definer set search_path=public,pg_temp as $$
 select array(select step from unnest(booking_payment_checklist(p_rental_id)) step
   where step not in ('driver license','insurance','signed agreement'))
$$;
revoke all on function public.booking_payment_blockers(uuid) from public,anon,authenticated;
grant execute on function public.booking_payment_blockers(uuid) to service_role;

-- Preserve each existing lock, amount, owner and stale-request guard.
do $$
declare fn regprocedure; def text;
begin
 foreach fn in array array[
   'public.service_reserve_booking_checkout(uuid,uuid,integer,uuid,text)'::regprocedure,
   'public.prepare_booking_payment_request(uuid,uuid,uuid,jsonb)'::regprocedure,
   'public.service_prepare_customer_booking(uuid,uuid,integer)'::regprocedure
 ] loop
   def:=pg_get_functiondef(fn);
   if strpos(def,'booking_payment_checklist(')=0 then raise exception 'Review payment guard for %',fn; end if;
   if fn='public.prepare_booking_payment_request(uuid,uuid,uuid,jsonb)'::regprocedure then
     def:=replace(def,'result:=service_prepare_external_payment(', $patch$
       perform set_config('rentmect.legacy_booking_request',p_id::text,true);
       result:=service_prepare_external_payment($patch$);
   end if;
   execute replace(def,'booking_payment_checklist(','booking_payment_blockers(');
 end loop;
end $$;

create or replace function public.check_initial_stripe_receipt() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.funding_kind='stripe' and new.rental_amount_cents>0 and new.status='pending' then
   if auth.role()='service_role' and new.request->>'origin'='admin_checkout'
      and new.request->>'collectionMode'='checkout' then
     perform require_external_payment_actor(new.actor_id,'payment.collect');
   elsif new.request->>'collectionMode'='checkout' and auth.role()='service_role'
      and (current_setting('rentmect.customer_booking',true)=new.id::text or
        current_setting('rentmect.legacy_booking_request',true)=new.id::text) then
     if cardinality(booking_payment_blockers(new.rental_id))>0 then
       raise exception 'Complete payment verification first.';
     end if;
   elsif cardinality(booking_payment_checklist(new.rental_id))>0 then
     raise exception 'Complete the booking steps before collecting payment.';
   end if;
   delete from booking_payment_requests where rental_id=new.rental_id;
 end if;
 return new;
end $$;
commit;
