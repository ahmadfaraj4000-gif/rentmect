begin;
create table public.cancelled_rental_cleanup (
  id uuid primary key default gen_random_uuid(),
  rental_id uuid not null,
  session_id text,
  files jsonb not null default '[]',
  last_attempt_at timestamptz not null default '-infinity',
  unique(rental_id,session_id)
);
alter table public.cancelled_rental_cleanup enable row level security;
revoke all on public.cancelled_rental_cleanup from public,anon,authenticated;
grant select,delete on public.cancelled_rental_cleanup to service_role;

create function public.release_cancelled_checkout() returns trigger
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if tg_op='UPDATE' then
    new.checkout_expires_at:=null;
    new.payment_due_at:=null;
    if new.stripe_checkout_session_id is not null and new.payment_status in ('pending','unpaid','not_due','cancelled') then
      insert into public.cancelled_rental_cleanup(rental_id,session_id) values(new.id,new.stripe_checkout_session_id)
      on conflict(rental_id,session_id) do nothing;
    end if;
  end if;
  update public.pending_bookings set status='expired', expires_at=least(now(),expires_at)
    where id=old.source_pending_booking_id and status in ('pending','converted');
  update public.vehicles set status='available' where id=old.vehicle_id and status='reserved'
    and not exists(select from public.rentals x where x.vehicle_id=old.vehicle_id and x.id<>old.id
      and x.status in ('approved','ready_for_pickup','active','overdue','return_initiated'));
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function public.release_cancelled_checkout() from public,anon,authenticated;
create trigger release_cancelled_checkout before update of status on public.rentals
  for each row when(new.status='cancelled' and old.status is distinct from new.status)
  execute function public.release_cancelled_checkout();
create trigger release_deleted_checkout before delete on public.rentals
  for each row when(old.status in ('pending','documents_needed','document_review','approved','ready_for_pickup','cancelled'))
  execute function public.release_cancelled_checkout();

create function public.delete_cancelled_checkout(p_rental_id uuid, p_confirm boolean default false)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare r public.rentals; paths jsonb; cleanup_id uuid;
begin
  if public.rental_operations_staff_name() is null then raise exception 'Rental operations access required.' using errcode='42501'; end if;
  select * into strict r from public.rentals where id=p_rental_id for update;
  if r.status <> 'cancelled' or r.starting_mileage is not null or r.inspection_completed_at is not null then
    raise exception 'Only a cancelled, never-picked-up rental can be deleted here.'; end if;
  if coalesce(r.payment_status,'pending') not in ('pending','unpaid','not_due','cancelled')
    or r.paid_at is not null or coalesce(r.payment_amount_cents,0)<>0 or coalesce(r.deposit_held_amount,0)<>0
    or r.stripe_payment_intent_id is not null or r.stripe_deposit_intent_id is not null or r.checkout_creation_token is not null
    or exists(select from public.rental_charge_items where rental_id=r.id and (status='checkout_open' or stripe_checkout_session_id is not null))
  then raise exception 'This rental has a payment, deposit, or collection in progress.'; end if;
  perform 1 from public.external_payment_receipts where rental_id=r.id for update;
  if exists(select from public.external_payment_receipts where rental_id=r.id
            and (status <> 'cancelled' or posted_at is not null or refunded_at is not null))
     or exists(select from public.rental_payments where rental_id=r.id)
     or exists(select from public.rental_payment_refunds where rental_id=r.id)
     or exists(select from public.rental_deposit_allocations where r.id in (source_rental_id,holder_rental_id))
     or exists(select from public.rental_charge_items where rental_id=r.id and
            (paid_at is not null or status='paid' or allocated_payment_cents>0 or allocated_deposit_cents>0))
     or exists(select from public.stripe_webhook_events where rental_id=r.id)
     or exists(select from public.rentals where deposit_source_rental_id=r.id or deposit_transferred_to_rental_id=r.id)
  then raise exception 'This rental has a payment or deposit record. Only unused rentals without collected funds can be deleted.'; end if;
  if exists(select from public.rental_return_inspections where rental_id=r.id)
     or exists(select from public.rental_vehicle_assignments where rental_id=r.id and (starting_mileage is not null or ending_mileage is not null))
     or exists(select from public.rental_extension_requests where replacement_rental_id=r.id)
     or exists(select from public.ticket_cases where rental_id=r.id)
     or exists(select from public.tollspot_transactions where rental_id=r.id)
     or exists(select from public.vehicle_reports where rental_id=r.id)
  then raise exception 'This rental has trip, incident, or linked rental activity and cannot be deleted as unused.'; end if;

  if not coalesce(p_confirm,false) then return jsonb_build_object('sessionId',r.stripe_checkout_session_id); end if;
  if r.stripe_checkout_session_id is not null then raise exception 'Close the unpaid checkout before deleting.'; end if;
  -- Customer licenses remain reusable after their originating rental is removed.
  update public.rental_documents set rental_id=null where rental_id=r.id and document_type='license';
  select coalesce(jsonb_agg(jsonb_build_object('bucket',bucket,'path',path)),'[]') into paths from (
    select 'rental-documents' as bucket,d.file_path as path from public.rental_documents d
      where d.rental_id=r.id and (split_part(d.file_path,'/',1)=r.user_id::text or
        exists(select from storage.objects o where o.bucket_id='rental-documents' and o.name=d.file_path and o.owner=r.user_id))
        and not exists(select from public.rental_documents s
        where s.file_path=d.file_path and s.rental_id is distinct from r.id)
    union select 'rental-photos',p.file_path from public.rental_photos p
      where p.rental_id=r.id and (split_part(p.file_path,'/',1) in (r.user_id::text,r.id::text) or
        exists(select from storage.objects o where o.bucket_id='rental-photos' and o.name=p.file_path and o.owner=r.user_id))
        and not exists(select from public.rental_photos s
        where s.file_path=p.file_path and s.rental_id is distinct from r.id)
    union select 'rental-inspections',name from storage.objects
      where bucket_id='rental-inspections' and name like r.id::text||'/%'
  ) f;
  if jsonb_array_length(paths)>0 then
    insert into public.cancelled_rental_cleanup(rental_id,files) values(r.id,paths) returning id into cleanup_id;
  end if;
  delete from public.external_payment_allocations a using public.external_payment_receipts e
    where a.receipt_id=e.id and e.rental_id=r.id and e.status='cancelled';
  delete from public.customer_credit_applications a using public.external_payment_receipts e
    where a.receipt_id=e.id and e.rental_id=r.id and e.status='cancelled';
  delete from public.external_payment_cancellations where rental_id=r.id;
  delete from public.external_payment_receipts where rental_id=r.id and status='cancelled';
  delete from public.email_delivery_events d using public.email_outbox o where d.outbox_id=o.id and o.rental_id=r.id;
  delete from public.rental_messages where rental_id=r.id;
  delete from public.admin_customer_messages where rental_id=r.id;
  delete from public.rental_pricing_periods where rental_id=r.id;
  delete from public.merchant_booking_details where rental_id=r.id;
  update public.pending_bookings set status='expired', expires_at=least(expires_at,now())
    where id=r.source_pending_booking_id and status in ('pending','converted');
  -- Rental-owned signatures, audit events, outbox, steps, and initial assignments
  -- cascade with this row. Customer identity and the fleet record are shared.
  delete from public.rentals where id=r.id;
  return jsonb_build_object('deleted',true,'cleanupId',cleanup_id);
end $$;
revoke all on function public.delete_cancelled_checkout(uuid,boolean) from public,anon;
grant execute on function public.delete_cancelled_checkout(uuid,boolean) to authenticated;

-- The opaque job ID only authorizes processing its own server-created cleanup manifest.
select cron.schedule('cancelled-rental-cleanup','* * * * *',$job$
  with attempts as (
    update public.cancelled_rental_cleanup set last_attempt_at=now() where id in (
      select id from public.cancelled_rental_cleanup order by last_attempt_at,id limit 25 for update skip locked
    ) returning id
  ) select net.http_post(
    url:=(select decrypted_secret from vault.decrypted_secrets where name='project_url')||'/functions/v1/cancelled-rental-cleanup',
    headers:=jsonb_build_object('Content-Type','application/json','apikey',(select decrypted_secret from vault.decrypted_secrets where name='project_anon_key')),
    body:=jsonb_build_object('job',q.id))
  from attempts q;
$job$);
notify pgrst,'reload schema';
commit;
