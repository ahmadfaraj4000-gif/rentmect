begin;

-- Only the service worker can read customer phone numbers through this view.
create or replace view public.due_return_sms_candidates with (security_invoker=true) as
select r.id as rental_id, r.user_id, p.phone as customer_phone, p.full_name as customer_name,
       v.name as vehicle_name, r.return_date, r.return_time, due.due_at,
       w.reminder_type, w.target_send_at
from public.rentals r
join public.profiles p on p.id = r.user_id
left join public.vehicles v on v.id = r.vehicle_id
cross join lateral (select public.rentmect_rental_timestamp(r.return_date,r.return_time)
                     at time zone 'America/New_York' as due_at) due
cross join lateral (values
  ('return_due_previous_morning_sms',public.rentmect_pre_due_customer_message_time(due.due_at - interval '24 hours',due.due_at)),
  ('return_due_3h_sms',public.rentmect_pre_due_customer_message_time(due.due_at - interval '3 hours',due.due_at)),
  ('return_overdue_3h_sms',public.rentmect_next_visible_customer_message_time(due.due_at + interval '2 hours'))
) as w(reminder_type,target_send_at)
where r.return_date is not null and lower(r.payment_status) = 'paid'
  and lower(r.status) in ('active','rented','overdue')
  and r.return_initiated_at is null and r.cancelled_before_pickup_at is null
  and p.phone_verified and p.sms_transactional_opt_in and nullif(trim(p.phone),'') is not null
  and (now() at time zone 'America/New_York')::time between time '08:00' and time '21:00:59'
  and w.target_send_at between now() - interval '15 minutes' and now()
  and case when w.reminder_type = 'return_overdue_3h_sms'
           then public.rentmect_is_rental_overdue(r.status,r.return_date,r.return_time)
           else now() < due.due_at end;

revoke all on public.due_return_sms_candidates from public, anon, authenticated;
grant select on public.due_return_sms_candidates to service_role;

create unique index if not exists rental_return_reminders_per_due_time
  on public.rental_return_reminders(rental_id,reminder_type,due_at);
drop index if exists public.rental_return_reminders_one_per_type;

create or replace function public.claim_due_rental_return_sms_reminders(
  p_send_after timestamptz default now() - interval '15 minutes',
  p_send_before timestamptz default now(), p_limit integer default 100
) returns table(reminder_id uuid, reminder_type text, rental_id uuid, user_id uuid,
                customer_phone text, customer_name text, vehicle_name text, return_date date, return_time text)
language sql security definer set search_path=public as $$
  with candidates as materialized (
    select c.* from public.due_return_sms_candidates c
    where c.target_send_at between p_send_after and p_send_before
      and not exists (select 1 from public.rental_return_reminders log
                      where (log.rental_id,log.reminder_type,log.due_at)=(c.rental_id,c.reminder_type,c.due_at)
                        and (log.status <> 'failed' or log.updated_at >= now() - interval '4 minutes'))
    order by c.target_send_at,c.rental_id limit greatest(1,least(p_limit,300))
  ), claimed as (
    insert into public.rental_return_reminders as log(rental_id,user_id,reminder_type,due_at,target_send_at)
    select c.rental_id,c.user_id,c.reminder_type,c.due_at,c.target_send_at from candidates c
    on conflict (rental_id,reminder_type,due_at) do update set
      status='pending',attempt_count=log.attempt_count+1,updated_at=now(),last_error=null
    where log.status='failed' and log.updated_at < now() - interval '4 minutes'
    returning log.id,log.rental_id,log.reminder_type,log.due_at
  )
  select l.id,c.reminder_type,c.rental_id,c.user_id,c.customer_phone,c.customer_name,
         c.vehicle_name,c.return_date,c.return_time
  from candidates c join claimed l using(rental_id,reminder_type,due_at);
$$;
revoke all on function public.claim_due_rental_return_sms_reminders(timestamptz,timestamptz,integer) from public,anon,authenticated;
grant execute on function public.claim_due_rental_return_sms_reminders(timestamptz,timestamptz,integer) to service_role;
comment on function public.claim_due_rental_return_sms_reminders(timestamptz,timestamptz,integer)
  is 'Claims opted-in in-possession return reminders once per scheduled return and message type.';

do $$
declare
  definition text := pg_get_functiondef('public.queue_due_rental_return_email_reminders(timestamptz,timestamptz,integer)'::regprocedure);
  old_target text := E'rentmect_next_visible_customer_message_time(\n            rentals_due.due_at\n';
  new_target text := replace(old_target,'rentals_due.due_at','rentals_due.due_at + interval ''2 hours''');
begin
  if strpos(definition,old_target)>0 then execute replace(definition,old_target,new_target);
  elsif strpos(definition,new_target)=0 then raise exception 'Unexpected overdue email schedule'; end if;
end $$;
update public.sms_templates
set body = replace(body, 'Reply STOP', 'Review your rental: {{manage_booking_url}}. Reply STOP'),
    version = version + 1, updated_at = now()
where template_key in ('manual_return_due_warning','manual_return_due_3h','manual_overdue','manual_pickup_ready')
  and body like '%Reply STOP%' and body not like '%{{manage_booking_url}}%';

notify pgrst,'reload schema';
commit;
