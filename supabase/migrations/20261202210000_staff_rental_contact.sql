begin;

alter table public.sms_consent_events add column recorded_by uuid references auth.users(id) on delete set null;

create function public.admin_confirm_contact_phone(p_customer_id uuid, p_phone text, p_opt_in boolean)
returns jsonb language plpgsql security definer set search_path=public as $$
declare p profiles%rowtype; normalized text; disclosure constant text :=
'I agree to receive automated transactional SMS messages from Rent Me CT about bookings, payments, documents, pickup, returns, extensions, and customer support. Message frequency varies. Message and data rates may apply. Reply STOP to unsubscribe or HELP for help. Consent is not a condition of purchase.';
begin
 if auth.uid() is null or not coalesce(is_admin() and (rentmect_has_permission('booking.create') or rentmect_has_permission('communications.send')),false)
 then raise exception 'Staff access required' using errcode='42501'; end if;
 select * into strict p from profiles where id=p_customer_id for update;
 normalized:=rentmect_normalize_phone(p.phone);
 if normalized is null or normalized is distinct from rentmect_normalize_phone(p_phone) then raise exception 'Phone changed. Reopen Contact and confirm the current mobile number.'; end if;
 if p_opt_in and not p.sms_transactional_opt_in and
 (select status='opted_out' and source<>'phone_changed' from sms_consent_events
 where user_id=p.id and rentmect_normalize_phone(phone)=normalized
 order by occurred_at desc,(status='opted_out') desc,id desc limit 1) then raise exception 'Customer opted out. Ask them to reply START and opt in through the client portal.'; end if;
 if not coalesce(p.phone_verified,false) then
  update profiles set phone_verified=true,phone_verified_at=now(),phone_verification_method='admin_in_person',phone_verification_updated_at=now() where id=p.id;
  perform record_admin_audit_event('customer.phone.confirmed','profile',p.id::text,jsonb_build_object('method','admin_in_person'));
 end if;
 if p_opt_in and not p.sms_transactional_opt_in then
  update profiles set sms_transactional_opt_in=true,sms_transactional_opted_in_at=now(),sms_transactional_opted_out_at=null,
   sms_transactional_consent_source='staff_recorded',sms_transactional_consent_version='2026-07-26',sms_transactional_consent_text=disclosure where id=p.id;
  insert into sms_consent_events(user_id,phone,status,source,consent_version,consent_text,recorded_by)
   values(p.id,p.phone,'opted_in','staff_recorded','2026-07-26',disclosure,auth.uid());
 end if;
 return (select jsonb_build_object('phone',phone,'phone_verified',phone_verified,'sms_transactional_opt_in',sms_transactional_opt_in) from profiles where id=p.id);
end $$;
revoke all on function public.admin_confirm_contact_phone(uuid,text,boolean) from public,anon;
grant execute on function public.admin_confirm_contact_phone(uuid,text,boolean) to authenticated;

create function public.admin_book_with_contact(p_customer_id uuid,p_vehicle_id uuid,p_pickup_date date,p_return_date date,p_pickup_time text,p_return_time text,p_phone text,p_opt_in boolean)
returns public.rentals language plpgsql security definer set search_path=public as $$
declare r rentals; normalized text:=rentmect_normalize_phone(p_phone);
begin
 if not coalesce(is_admin() and rentmect_has_permission('booking.create'),false) then
  raise exception 'Booking permission required' using errcode='42501';
 end if;
 if nullif(trim(p_phone),'') is not null and normalized is null then raise exception 'Enter a valid US mobile number.'; end if;
 if normalized is not null then
  update profiles set phone=normalized,phone_verified=false,phone_verified_at=null,
   phone_verification_method=null,phone_verification_updated_at=null
  where id=p_customer_id and rentmect_normalize_phone(phone) is distinct from normalized;
 end if;
 r:=admin_create_manual_rental(p_customer_id,p_vehicle_id,p_pickup_date,p_return_date,p_pickup_time,p_return_time);
 if nullif(trim(p_phone),'') is not null then perform admin_confirm_contact_phone(p_customer_id,p_phone,p_opt_in);
 elsif p_opt_in then raise exception 'A mobile number is required to record consent.'; end if;
 return r;
end $$;
revoke all on function public.admin_book_with_contact(uuid,uuid,date,date,text,text,text,boolean) from public,anon;
grant execute on function public.admin_book_with_contact(uuid,uuid,date,date,text,text,text,boolean) to authenticated;

create function public.require_customer_phone_for_self_service_signature() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if auth.uid()=new.user_id and not is_admin() and exists(
   select 1 from rentals r join profiles p on p.id=r.user_id where r.id=new.rental_id
   and r.booking_source='customer_portal' and p.phone_verification_method='admin_in_person'
 ) then raise exception 'Verify your phone with a code before signing this online rental.'; end if;
 return new;
end $$;
create trigger customer_phone_for_self_service_signature before insert on public.rental_signatures
 for each row execute function public.require_customer_phone_for_self_service_signature();

create function public.record_twilio_contact_opt_out(p_customer_id uuid,p_phone text) returns void
language plpgsql security definer set search_path=public as $$
begin
 update profiles set sms_transactional_opt_in=false,sms_transactional_opted_out_at=now()
 where id=p_customer_id and phone=p_phone and sms_transactional_opt_in;
 if found then
  insert into sms_consent_events(user_id,phone,status,source,consent_version,consent_text)
  values(p_customer_id,p_phone,'opted_out','twilio_stop','2026-07-26','Twilio reported this number unsubscribed.');
 end if;
end $$;
revoke all on function public.record_twilio_contact_opt_out(uuid,text) from public,anon,authenticated;
grant execute on function public.record_twilio_contact_opt_out(uuid,text) to service_role;

insert into public.email_templates(template_key,name,category,subject,html_body,text_body) values
('manual_custom_contact','Custom email','manual','Rent Me CT · Rental {{booking_number}}','<p>Hi {{customer_first_name}},</p><p style="white-space:pre-wrap">{{custom_body}}</p><p>Rental {{booking_number}} · {{vehicle_name}}<br>Pickup: {{pickup_date}} {{pickup_time}} ET<br>Return: {{return_date}} {{return_time}} ET</p>','Hi {{customer_first_name}},' || chr(10)||chr(10)||'{{custom_body}}'||chr(10)||chr(10)||'Rental {{booking_number}} · {{vehicle_name}} · {{pickup_date}} {{pickup_time}} to {{return_date}} {{return_time}} ET'),
('manual_contact_invoice','Send invoice','manual','Rent Me CT invoice · {{booking_number}}','<p>Hi {{customer_first_name}},</p><p>Your invoice for {{vehicle_name}} is attached.</p>{{statement}}','Hi {{customer_first_name}}, your invoice for {{vehicle_name}} is attached.')
on conflict(template_key) do nothing;
insert into public.sms_templates(template_key,name,category,body) values
('manual_custom_contact','Custom text','manual','Rent Me CT: Hi {{customer_first_name}}, {{custom_body}}'||chr(10)||'Rental {{booking_number}} · {{vehicle_name}} · {{pickup_date}} {{pickup_time}} to {{return_date}} {{return_time}} ET. Reply STOP to unsubscribe or HELP for help.')
on conflict(template_key) do nothing;
commit;
