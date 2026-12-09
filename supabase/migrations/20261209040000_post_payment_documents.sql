-- Keep the recipient decision and deferred delivery atomic across payment and email confirmation.
create table public.deferred_renter_documents (
  rental_id uuid primary key references public.rentals(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade
);
create index deferred_renter_documents_user on public.deferred_renter_documents(user_id);
alter table public.deferred_renter_documents enable row level security;
revoke all on public.deferred_renter_documents from public,anon,authenticated;

create function public.enqueue_renter_receipt(r public.rentals, recipient text) returns void
language plpgsql security definer set search_path='' as $$
declare v_template public.email_templates; v_profile public.profiles; v_vehicle public.vehicles;
begin
  select * into v_template from public.email_templates
    where template_key = 'booking_confirmation' and category = 'automated' and enabled limit 1;
  if not found then return; end if;
  select * into v_profile from public.profiles where id = r.user_id;
  select * into v_vehicle from public.vehicles where id = r.vehicle_id;

  insert into public.email_outbox (
    event_key, email_type, template_id, rental_id, user_id,
    recipient_email, recipient_name, payload
  ) values (
    'booking_confirmation:' || r.id::text, 'booking_confirmation', v_template.id,
    r.id, r.user_id, lower(trim(recipient)), v_profile.full_name,
    jsonb_build_object(
      'customer_name', coalesce(v_profile.full_name, 'Customer'),
      'customer_first_name', split_part(coalesce(v_profile.full_name, 'Customer'), ' ', 1),
      'booking_number', upper(left(replace(r.id::text, '-', ''), 10)),
      'vehicle_name', coalesce(v_vehicle.name, 'Your rental vehicle'),
      'pickup_date', coalesce(to_char(r.pickup_date, 'Mon FMDD, YYYY'), 'To be confirmed'),
      'pickup_time', coalesce(r.pickup_time, 'To be confirmed'),
      'return_date', coalesce(to_char(r.return_date, 'Mon FMDD, YYYY'), 'To be confirmed'),
      'return_time', coalesce(r.return_time, 'To be confirmed'),
      'rental_total', to_char(coalesce(r.rental_total, 0), 'FM$999,999,990.00'),
      'service_fee_total', to_char(coalesce(r.service_fee_total, 0), 'FM$999,999,990.00'),
      'tax_amount', to_char(coalesce(r.tax_amount, 0), 'FM$999,999,990.00'),
      'deposit_amount', to_char(coalesce(r.security_deposit, 0), 'FM$999,999,990.00'),
      'total_paid', to_char(coalesce(r.rental_total, 0) + coalesce(r.service_fee_total, 0) + coalesce(r.tax_amount, 0) + coalesce(r.security_deposit, 0), 'FM$999,999,990.00'),
      'manage_booking_url', 'https://login.rentmect.com',
      'business_address', '12 Holmes Circle, Farmington, CT'
    )
  ) on conflict (event_key) do nothing;

end $$;

create function public.enqueue_renter_agreement(s public.rental_signatures, recipient text) returns void
language plpgsql security definer set search_path='' as $$
begin
 insert into public.email_outbox(event_key,email_type,template_id,rental_id,user_id,recipient_email,recipient_name,payload)
 select 'signed_renter_copy:'||s.id,'signed_renter_copy',t.id,s.rental_id,s.user_id,recipient,s.signature_name,
 jsonb_build_object('signer',s.signature_name,'signed_at',to_char(s.signed_at at time zone 'America/New_York','Mon DD, YYYY HH12:MI AM'),
 'booking_number',upper(left(replace(s.rental_id::text,'-',''),10)),
 'snapshot',regexp_replace(s.agreement_snapshot,'Drawn Signature Image: [^\n]*','','g'),
 'agreement_url','https://login.rentmect.com/?preview=1&agreement=1&resumeRental='||s.rental_id||'&rental='||s.rental_id)
 from public.email_templates t where t.template_key='signed_renter_copy' and t.enabled on conflict(event_key) do nothing;

end $$;

create or replace function public.queue_signed_renter_copy() returns trigger
language plpgsql security definer set search_path='' as $$
declare recipient text;
begin
 perform pg_advisory_xact_lock(hashtextextended(new.user_id::text,4321));
 select email into recipient from auth.users where id=new.user_id and email_confirmed_at is not null;
 if nullif(recipient,'') is not null then perform public.enqueue_renter_agreement(new,recipient);
 else insert into public.deferred_renter_documents values(new.rental_id,new.user_id) on conflict do nothing; end if;
 return new;
end $$;

create or replace function public.queue_booking_confirmation_email() returns trigger
language plpgsql security definer set search_path='' as $$
declare u auth.users; recipient text; s public.rental_signatures;
begin
 if new.payment_status is distinct from 'paid' or old.payment_status='paid' then return new; end if;
 perform pg_advisory_xact_lock(hashtextextended(new.user_id::text,4321));
 select * into u from auth.users where id=new.user_id;
 if u.phone_confirmed_at is not null and (u.email_confirmed_at is null or nullif(u.email,'') is null) then
   insert into public.deferred_renter_documents values(new.id,new.user_id) on conflict do nothing;
   return new;
 end if;
 select case when u.phone_confirmed_at is not null then u.email else p.email end into recipient
 from public.profiles p where p.id=new.user_id;
 if nullif(recipient,'') is not null then
   perform public.enqueue_renter_receipt(new,recipient);
   if exists(select from public.deferred_renter_documents where rental_id=new.id) then
     for s in select * from public.rental_signatures where rental_id=new.id and user_id=new.user_id loop
       perform public.enqueue_renter_agreement(s,recipient);
     end loop;
     delete from public.deferred_renter_documents where rental_id=new.id;
   end if;
 end if;
 return new;
end $$;

create function public.deliver_deferred_renter_documents() returns trigger language plpgsql security definer set search_path='' as $$
declare r public.rentals; s public.rental_signatures;
begin
 perform pg_advisory_xact_lock(hashtextextended(new.id::text,4321));
 for r in select b.* from public.deferred_renter_documents d join public.rentals b on b.id=d.rental_id
   where d.user_id=new.id and b.user_id=new.id and b.payment_status='paid' loop
   perform public.enqueue_renter_receipt(r,new.email);
   for s in select * from public.rental_signatures where rental_id=r.id and user_id=new.id loop
     perform public.enqueue_renter_agreement(s,new.email);
   end loop;
   delete from public.deferred_renter_documents where rental_id=r.id;
 end loop;
 return new;
end $$;
create trigger renter_verified_document_delivery after update of email,email_confirmed_at on auth.users
for each row when (new.email_confirmed_at is not null and nullif(new.email,'') is not null
 and (old.email,old.email_confirmed_at) is distinct from (new.email,new.email_confirmed_at))
execute function public.deliver_deferred_renter_documents();
revoke all on function public.enqueue_renter_receipt(public.rentals,text),public.enqueue_renter_agreement(public.rental_signatures,text),
public.deliver_deferred_renter_documents() from public,anon,authenticated;
