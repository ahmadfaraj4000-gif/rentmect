-- The address supplied for booking documents is not an account identifier.
create table public.rental_receipt_destinations (
 rental_id uuid primary key references public.rentals(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade,
 email text not null,
 created_at timestamptz not null default now()
);
alter table public.rental_receipt_destinations enable row level security;
revoke all on public.rental_receipt_destinations from public,anon,authenticated;
grant select on public.rental_receipt_destinations to authenticated,service_role;
create policy renter_reads_document_destination on public.rental_receipt_destinations for select to authenticated using (user_id=auth.uid());

create function public.save_paid_booking_receipt_email(p_rental_id uuid,p_email text) returns text
language plpgsql security definer set search_path='' as $$
declare r public.rentals; s public.rental_signatures; dest text:=lower(trim(p_email)); saved text;
 original_key text; doc_keys text[]:='{}'; job public.email_outbox;
begin
 if auth.uid() is null then raise exception 'Sign in to send booking documents.'; end if;
 if dest is null or length(dest)>254 or dest !~ '^[^[:space:]@<>]+@[^[:space:]@<>]+\.[^[:space:]@<>]+$' then
   raise exception 'Enter a valid email address.'; end if;
 select * into r from public.rentals where id=p_rental_id and user_id=auth.uid() for update;
 if not found or r.payment_status is distinct from 'paid' then raise exception 'Payment must be recorded first.'; end if;
 perform pg_advisory_xact_lock(hashtextextended(r.user_id::text,4321));
 select email into saved from public.rental_receipt_destinations where rental_id=r.id;
 if saved is not null then
   if saved<>dest then raise exception 'Documents have already been requested for this booking.'; end if;
   return saved;
 end if;
 insert into public.rental_receipt_destinations(rental_id,user_id,email) values(r.id,r.user_id,dest);
 perform public.enqueue_renter_receipt(r,dest);
 doc_keys:=array_append(doc_keys,'booking_confirmation:'||r.id);
 for s in select * from public.rental_signatures where rental_id=r.id and user_id=r.user_id loop
   perform public.enqueue_renter_agreement(s,dest);
   doc_keys:=array_append(doc_keys,'signed_renter_copy:'||s.id);
 end loop;
 -- A returning renter may request their copy at a different address than the original delivery.
 foreach original_key in array doc_keys loop
   select * into strict job from public.email_outbox where event_key=original_key;
   if lower(trim(job.recipient_email))<>dest or job.status in ('cancelled','failed') then
     insert into public.email_outbox(event_key,email_type,template_id,rental_id,user_id,recipient_email,recipient_name,payload)
     values('receipt_destination:'||original_key,job.email_type,job.template_id,r.id,r.user_id,dest,job.recipient_name,job.payload)
     on conflict(event_key) do nothing;
   end if;
 end loop;
 delete from public.deferred_renter_documents where rental_id=r.id;
 return dest;
end $$;
revoke all on function public.save_paid_booking_receipt_email(uuid,text) from public,anon;
grant execute on function public.save_paid_booking_receipt_email(uuid,text) to authenticated;
