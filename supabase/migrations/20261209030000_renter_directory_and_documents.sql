-- Rental contact information is independent of the Auth sign-in identifiers.
create function public.renter_directory_metadata(p public.profiles) returns jsonb
language sql immutable set search_path='' as $$
 select jsonb_strip_nulls(jsonb_build_object('full_name',nullif(trim(p.full_name),''),
   'display_name',nullif(trim(p.full_name),''),'contact_phone',nullif(trim(p.phone),'')))
$$;
create function public.sync_renter_directory_metadata() returns trigger
language plpgsql security definer set search_path='' as $$
declare fields jsonb := public.renter_directory_metadata(new);
begin
  update auth.users set raw_user_meta_data=coalesce(raw_user_meta_data,'{}')||fields
  where id=new.id and not coalesce(raw_user_meta_data,'{}') @> fields;
  return new;
end $$;
create trigger renter_profile_directory after insert or update of full_name,phone on public.profiles
for each row when (new.role='client') execute function public.sync_renter_directory_metadata();

create function public.sync_confirmed_renter_contacts() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  update public.profiles set
    email=case when new.email_confirmed_at is not null then coalesce(nullif(new.email,''),email) else email end,
    phone=case when new.phone_confirmed_at is not null then coalesce(nullif(phone,''),public.rentmect_normalize_phone(new.phone)) else phone end
  where id=new.id and role='client' and (
    (new.email_confirmed_at is not null and nullif(new.email,'') is not null and email is distinct from new.email)
    or (new.phone_confirmed_at is not null and nullif(phone,'') is null and public.rentmect_normalize_phone(new.phone) is not null));
  return new;
end $$;
create trigger renter_confirmed_contacts after update of email,email_confirmed_at,phone,phone_confirmed_at on auth.users
for each row execute function public.sync_confirmed_renter_contacts();

update public.profiles p set phone=public.rentmect_normalize_phone(u.phone) from auth.users u
where u.id=p.id and p.role='client' and nullif(p.phone,'') is null and u.phone_confirmed_at is not null
  and public.rentmect_normalize_phone(u.phone) is not null;
update public.profiles p set email=u.email from auth.users u where u.id=p.id and p.role='client'
  and nullif(p.email,'') is null and nullif(u.email,'') is not null and u.email_confirmed_at is not null;
update auth.users u set raw_user_meta_data=coalesce(u.raw_user_meta_data,'{}')||public.renter_directory_metadata(p)
from public.profiles p where p.id=u.id and p.role='client' and not coalesce(u.raw_user_meta_data,'{}') @> public.renter_directory_metadata(p);

insert into public.email_templates(template_key,name,category,subject,html_body,text_body)
values ('signed_renter_copy','Signed agreement copy','automated','Your signed Rent Me CT agreement · {{booking_number}}',
 '<h1>Your signed rental agreement</h1><p>Reservation {{booking_number}} · Signed by {{signer}} on {{signed_at}} ET.</p><pre style="white-space:pre-wrap;font-family:Georgia,serif">{{snapshot}}</pre><p><a href="{{agreement_url}}">Open your signed agreement</a></p>',
 'Reservation {{booking_number}}. Signed by {{signer}} on {{signed_at}} ET. {{snapshot}} Open agreement: {{agreement_url}}'),
 ('booking_paid_receipt','Paid booking receipt and pickup details','automated','Your Rent Me CT receipt and pickup details · {{booking_number}}',
 '<h1>Your booking receipt</h1><p><strong>Amount paid: {{amount}}</strong></p><p>Refundable deposit held: {{held}}<br>Remaining rental balance: {{remaining}}</p><h2>{{vehicle_name}}</h2><p>Plate: {{plate}}<br>Booking: {{booking_number}}<br>Pickup: {{pickup_date}} at {{pickup_time}} ET<br>Return: {{return_date}} at {{return_time}} ET</p><h2>Pickup directions</h2><p>Meet us at {{business_address}} at your scheduled pickup time. <a href="https://www.google.com/maps/search/?api=1&amp;query=12+Holmes+Circle+Farmington+CT">Get directions</a> · <a href="tel:+18605586031">Call (860) 558-6031</a></p>',
 'Amount paid: {{amount}}. Refundable deposit held: {{held}}. Remaining rental balance: {{remaining}}. Booking {{booking_number}}. {{vehicle_name}}, plate {{plate}}. Pickup {{pickup_date}} {{pickup_time}} ET. Return {{return_date}} {{return_time}} ET. Meet us at {{business_address}}. Directions: https://www.google.com/maps/search/?api=1&query=12+Holmes+Circle+Farmington+CT . Office: (860) 558-6031.');

create function public.queue_signed_renter_copy() returns trigger language plpgsql security definer set search_path='' as $$
declare recipient text;
begin
 select email into recipient from auth.users where id=new.user_id and email_confirmed_at is not null;
 if nullif(recipient,'') is null then
   if auth.uid()=new.user_id then raise exception 'Confirm your booking email before signing.'; end if;
   return new;
 end if;
 insert into public.email_outbox(event_key,email_type,template_id,rental_id,user_id,recipient_email,recipient_name,payload)
 select 'signed_renter_copy:'||new.id,'signed_renter_copy',t.id,new.rental_id,new.user_id,recipient,new.signature_name,
 jsonb_build_object('signer',new.signature_name,'signed_at',to_char(new.signed_at at time zone 'America/New_York','Mon DD, YYYY HH12:MI AM'),
 'booking_number',upper(left(replace(new.rental_id::text,'-',''),10)),
 'snapshot',regexp_replace(new.agreement_snapshot,'Drawn Signature Image: [^\n]*','','g'),
 'agreement_url','https://login.rentmect.com/?preview=1&agreement=1&resumeRental='||new.rental_id||'&rental='||new.rental_id)
 from public.email_templates t where t.template_key='signed_renter_copy' and t.enabled on conflict(event_key) do nothing;
 return new;
end $$;
create trigger queue_signed_renter_copy after insert on public.rental_signatures for each row execute function public.queue_signed_renter_copy();

-- Enrich the existing payment-confirmation job in the same transaction. Older queued templates stay intact.
create function public.enrich_booking_receipt() returns trigger language plpgsql security definer set search_path='' as $$
declare r public.rentals; v public.vehicles; paid numeric; template uuid;
begin
 select id into template from public.email_templates where template_key='booking_paid_receipt' and enabled;
 if template is null then return new; end if;
 select * into strict r from public.rentals where id=new.rental_id;
 select * into v from public.vehicles where id=r.vehicle_id;
 paid:=case when r.payment_provider='deposit' then 0 else coalesce(r.payment_amount_cents/100.0,r.external_payment_amount) end;
 new.template_id:=template;
 new.payload:=new.payload||jsonb_build_object('amount',coalesce(to_char(paid,'FM$999,999,990.00'),'See payment record'),
   'held',to_char(coalesce(r.deposit_held_amount,0),'FM$999,999,990.00'),
   'remaining',to_char(greatest(0,public.rentmect_rental_invoice_total(r.id)-public.rentmect_rental_net_paid_amount(r.id)),'FM$999,999,990.00'),
   'vehicle_name',concat_ws(' ',v.model_year,v.name),'plate',case when nullif(trim(v.plate_number),'') is null then 'Pending assignment' else concat_ws(' ',nullif(v.plate_state,''),v.plate_number) end);
 return new;
end $$;
create trigger enrich_booking_receipt before insert on public.email_outbox
for each row when (new.email_type='booking_confirmation') execute function public.enrich_booking_receipt();
revoke all on function public.sync_renter_directory_metadata(),public.sync_confirmed_renter_contacts(),public.queue_signed_renter_copy(),public.enrich_booking_receipt() from public,anon,authenticated;

insert into public.email_templates(template_key,name,category,subject,html_body,text_body)
values ('updated_pickup_details','Updated trip details','automated','Updated Rent Me CT trip details · {{booking_number}}',
 '<h1>Your updated rental details</h1><p>{{vehicle_name}} · Plate {{plate}}</p><p>Pickup: {{pickup}} ET<br>Return: {{dropoff}} ET</p><p>Meet us at 12 Holmes Circle, Farmington, CT. <a href="https://www.google.com/maps/search/?api=1&amp;query=12+Holmes+Circle+Farmington+CT">Pickup directions</a> · (860) 558-6031</p>',
 'Updated rental {{booking_number}}: {{vehicle_name}}, plate {{plate}}. Pickup {{pickup}} ET. Return {{dropoff}} ET. 12 Holmes Circle, Farmington, CT. Office (860) 558-6031.');

create function public.queue_updated_pickup_details() returns trigger language plpgsql security definer set search_path='' as $$
declare rental_target uuid; vehicle_target uuid;
begin
 if tg_table_name='vehicles' then vehicle_target:=new.id; else rental_target:=new.id; end if;
 insert into public.email_outbox(event_key,email_type,template_id,rental_id,user_id,recipient_email,recipient_name,payload)
 select 'updated_pickup:'||r.id||':'||txid_current(),'updated_pickup_details',t.id,r.id,r.user_id,u.email,p.full_name,jsonb_build_object(
 'booking_number',upper(left(replace(r.id::text,'-',''),10)), 'vehicle_name',concat_ws(' ',v.model_year,v.name),
 'plate',case when nullif(trim(v.plate_number),'') is null then 'Pending assignment' else concat_ws(' ',nullif(v.plate_state,''),v.plate_number) end,
 'pickup',concat_ws(' ',r.pickup_date,r.pickup_time),'dropoff',concat_ws(' ',r.return_date,r.return_time))
 from public.rentals r join auth.users u on u.id=r.user_id join public.profiles p on p.id=u.id
 join public.vehicles v on v.id=r.vehicle_id join public.email_templates t on t.template_key='updated_pickup_details' and t.enabled
 where (r.id=rental_target or r.vehicle_id=vehicle_target) and r.payment_status='paid' and r.status not in ('completed','cancelled')
 and r.return_date>=(now() at time zone 'America/New_York')::date and u.email_confirmed_at is not null and nullif(u.email,'') is not null
 on conflict(event_key) do update set payload=excluded.payload;
 return new;
end $$;
create trigger updated_rental_pickup_details after update of vehicle_id,pickup_date,pickup_time,return_date,return_time on public.rentals
for each row when ((old.vehicle_id,old.pickup_date,old.pickup_time,old.return_date,old.return_time) is distinct from
(new.vehicle_id,new.pickup_date,new.pickup_time,new.return_date,new.return_time)) execute function public.queue_updated_pickup_details();
create trigger updated_vehicle_plate_details after update of plate_number,plate_state on public.vehicles for each row
when ((old.plate_number,old.plate_state) is distinct from (new.plate_number,new.plate_state)) execute function public.queue_updated_pickup_details();
revoke all on function public.queue_updated_pickup_details() from public,anon,authenticated;
