begin;
set local lock_timeout='5s';

-- Preserve all installed receipt checks. Exempt only an owner's first signature,
-- with every other field (including status and money) unchanged.
do $$
declare d text := pg_get_functiondef('public.guard_external_payment_reservation()'::regprocedure);
 marker text := 'if exists(select 1 from external_payment_receipts where rental_id in';
begin
 if strpos(d,marker)=0 then raise exception 'Review payment reservation guard'; end if;
 execute replace(d,marker,$guard$
 if tg_table_name='rentals' and tg_op='UPDATE' and oldj->>'user_id'=auth.uid()::text
    and coalesce((oldj->>'agreement_signed')::boolean,false)=false
    and newj->>'agreement_signed'='true' and newj->>'agreement_signed_at' is not null
    and not exists (
      select from jsonb_each(newj) c where oldj->c.key is distinct from c.value
      and c.key not in ('updated_at','agreement_signed','agreement_signed_at','agreement_version',
        'agreement_snapshot','agreement_hash','agreement_signature_name','agreement_ip','agreement_user_agent')
    ) then return new; end if;
 $guard$ || marker);
end $$;

-- A request is not a payment reservation. Keep the staff-selected amount and
-- allocations private until the renter finishes the checklist.
create table public.booking_payment_requests (
 id uuid primary key, rental_id uuid not null unique references public.rentals on delete cascade,
 user_id uuid not null, actor_id uuid not null, request jsonb not null,
 created_at timestamptz not null default now(),
 check (request->>'collectionMode'='checkout' and request->>'funding'='stripe')
);
alter table public.booking_payment_requests enable row level security;
revoke all on public.booking_payment_requests from public,anon,authenticated;
grant select,insert,update,delete on public.booking_payment_requests to service_role;

create function public.booking_payment_checklist(p_rental_id uuid) returns text[]
language plpgsql stable security definer set search_path=public as $$
declare r rentals; p profiles; missing text[]:='{}';
begin
 select * into strict r from rentals where id=p_rental_id;
 if auth.role() is distinct from 'service_role' then
   if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('payment.collect'),false) then raise exception 'Staff permission required.'; end if;
 end if;
 if r.status='cancelled' then raise exception 'This reservation was cancelled.'; end if;
 if r.status not in ('pending','documents_needed','document_review','approved','ready_for_pickup')
   then return missing; end if;
 select * into strict p from profiles where id=r.user_id;
 if r.vehicle_id is null or r.pickup_date is null or r.return_date is null then missing:=array_append(missing,'trip details'); end if;
 if not coalesce(p.phone_verified or p.phone_verified_at is not null,false)
   or (p.phone_verification_method='admin_in_person' and r.booking_source is distinct from 'admin_manual')
   then missing:=array_append(missing,'phone verification'); end if;
 if not coalesce(case when r.merchant_id is null then p.identity_verification_status='verified'
    else (get_customer_merchant_verification(r.id)->>'verified')::boolean end,false)
   then missing:=array_append(missing,'identity verification'); end if;
 if not coalesce((select status in ('pending_review','approved') from rental_documents
   where user_id=r.user_id and document_type='license' order by created_at desc,id desc limit 1),false)
   then missing:=array_append(missing,'driver license'); end if;
 if not coalesce(rentmect_insurance_packet_complete(r.id,null,false),false)
   then missing:=array_append(missing,'insurance'); end if;
 if not coalesce(r.agreement_signed,false) then missing:=array_append(missing,'signed agreement'); end if;
 return missing;
end $$;
revoke all on function public.booking_payment_checklist(uuid) from public,anon;
grant execute on function public.booking_payment_checklist(uuid) to authenticated,service_role;

-- Close the race between reading the checklist and reserving standard checkout.
do $$
declare d text:=pg_get_functiondef('public.service_reserve_booking_checkout(uuid,uuid,integer,uuid,text)'::regprocedure);
 marker text:='return service_reserve_initial_checkout(';
begin
 if strpos(d,marker)=0 then raise exception 'Review standard checkout reservation'; end if;
 execute replace(d,marker,$guard$
  if cardinality(public.booking_payment_checklist(p_rental_id))>0 then
    raise exception 'Complete the booking steps before collecting payment.';
  end if;
  $guard$ || marker);
end $$;

-- Include direct staff Stripe collections, without affecting settlement of
-- existing receipts, offline bookkeeping or charge-only collections.
create function public.check_initial_stripe_receipt() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.funding_kind='stripe' and new.rental_amount_cents>0 and new.status='pending' then
   if cardinality(booking_payment_checklist(new.rental_id))>0 then
     raise exception 'Complete the booking steps before collecting payment.';
   end if;
   delete from booking_payment_requests where rental_id=new.rental_id;
 end if;
 return new;
end $$;
revoke all on function public.check_initial_stripe_receipt() from public,anon,authenticated;
create trigger booking_receipt_check before insert on public.external_payment_receipts
 for each row execute function public.check_initial_stripe_receipt();

-- Recheck under the rental lock when reserving funds. A changed or cancelled
-- request must never silently turn into a standard checkout.
create function public.prepare_booking_payment_request(p_id uuid,p_rental_id uuid,p_user_id uuid,p_request jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare b booking_payment_requests; result jsonb;
begin
 perform 1 from rentals where id=p_rental_id and user_id=p_user_id and payment_status is distinct from 'paid'
   and status in ('pending','documents_needed','document_review','approved','ready_for_pickup')
   and coalesce(payment_due_at,checkout_expires_at,'infinity')>now() for update;
 if not found or cardinality(booking_payment_checklist(p_rental_id))>0 then raise exception 'Refresh and complete your booking steps first.'; end if;
 select * into strict b from booking_payment_requests where id=p_id and rental_id=p_rental_id
   and user_id=p_user_id and request=p_request and created_at>now()-interval '24 hours' for update;
 perform require_external_payment_actor(b.actor_id,'payment.collect');
 result:=service_prepare_external_payment(b.id,b.rental_id,b.actor_id,b.request);
 delete from booking_payment_requests where id=b.id;
 return result;
end $$;
revoke all on function public.prepare_booking_payment_request(uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.prepare_booking_payment_request(uuid,uuid,uuid,jsonb) to service_role;

create function public.my_booking_payment_status(p_rental_id uuid) returns jsonb
language sql stable security definer set search_path=public as $$
 select jsonb_build_object('payment',r.payment_status,'signed',r.agreement_signed,
   'pending',e.id is not null,'resumable',e.stripe_checkout_session_id is not null,
   'amount',coalesce(e.amount_cents,(b.request->>'amountCents')::integer),
   'requestId',coalesce(e.id,b.id))
 from rentals r left join external_payment_receipts e on e.rental_id=r.id and e.status='pending' and e.rental_amount_cents>0
 left join booking_payment_requests b on b.rental_id=r.id and b.user_id=r.user_id and b.created_at>now()-interval '24 hours'
 where r.id=p_rental_id and r.user_id=auth.uid()
$$;
revoke all on function public.my_booking_payment_status(uuid) from public,anon;
grant execute on function public.my_booking_payment_status(uuid) to authenticated;
commit;
