begin;
set local lock_timeout='2s';
create table public.customer_pickup_reports(
 assignment_id uuid primary key references public.rental_vehicle_assignments,
 rental_id uuid not null references public.rentals,
 customer_id uuid not null references public.profiles,
 revision integer not null,
 report jsonb not null,
 signed_at timestamptz,
 updated_at timestamptz not null default now()
);
create index customer_pickup_rental on public.customer_pickup_reports(rental_id,customer_id);
alter table public.customer_pickup_reports enable row level security;
revoke all on public.customer_pickup_reports from public,anon,authenticated;
grant select on public.customer_pickup_reports to service_role;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('customer-pickup','customer-pickup',false,10485760,array['image/jpeg','image/png','image/webp']);

create function public.pickup_assignment(p_rental uuid,p_customer uuid)
returns uuid language sql stable security definer set search_path='' as $$
 select a.id from public.rentals r join public.rental_vehicle_assignments a
 on a.rental_id=r.id and a.vehicle_id=r.vehicle_id
 where r.id=p_rental and r.user_id=p_customer and r.merchant_id is null
 and r.agreement_signed and r.payment_status='paid' and r.status in ('approved','ready_for_pickup')
 and (a.assigned_until is null or a.assigned_until>now())
 order by a.assigned_from desc,a.id limit 1
$$;
revoke all on function public.pickup_assignment(uuid,uuid) from public,anon,authenticated;
grant execute on function public.pickup_assignment(uuid,uuid) to service_role;

create function public.pickup_file_allowed(p_path text,p_write boolean)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare rid uuid; aid uuid;
begin
 if p_path !~ '^[a-f0-9-]{36}/[a-f0-9-]{36}/[a-f0-9-]{36}\.(jpg|webp|png)$' then return false;end if;
 rid:=split_part(p_path,'/',1)::uuid; aid:=split_part(p_path,'/',2)::uuid;
 if not p_write and public.rental_operations_staff_name() is not null then
  return exists(select 1 from public.customer_pickup_reports where rental_id=rid and assignment_id=aid);
 end if;
 return coalesce(public.pickup_assignment(rid,auth.uid())=aid,false) and
 (not p_write or not exists(select 1 from public.customer_pickup_reports where assignment_id=aid and signed_at is not null));
exception when invalid_text_representation then return false;
end $$;
revoke all on function public.pickup_file_allowed(text,boolean) from public,anon;
grant execute on function public.pickup_file_allowed(text,boolean) to authenticated;
create policy customer_pickup_insert on storage.objects for insert to authenticated
 with check(bucket_id='customer-pickup' and public.pickup_file_allowed(name,true));
create policy customer_pickup_read on storage.objects for select to authenticated
 using(bucket_id='customer-pickup' and public.pickup_file_allowed(name,false));

create function public.read_pickup_report(p_rental uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare aid uuid; saved public.customer_pickup_reports;
begin
 aid:=public.pickup_assignment(p_rental,auth.uid());
 if aid is null and public.rental_operations_staff_name() is not null then
  select assignment_id into aid from public.customer_pickup_reports where rental_id=p_rental order by updated_at desc limit 1;
 end if;
 if aid is null then return null;end if;
 select * into saved from public.customer_pickup_reports where assignment_id=aid and rental_id=p_rental;
 return jsonb_build_object('assignment',aid,'revision',coalesce(saved.revision,0),'report',saved.report,'signedAt',saved.signed_at);
end $$;
revoke all on function public.read_pickup_report(uuid) from public,anon;
grant execute on function public.read_pickup_report(uuid) to authenticated;

create function public.save_pickup_report(p_rental uuid,p_assignment uuid,p_revision integer,p_report jsonb,p_sign boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare aid uuid; prior public.customer_pickup_reports; mark jsonb; n integer; signed timestamptz;
 views text[]:=array['Front','Rear','Driver side','Passenger side','Front seats','Rear seats','Mileage & fuel','Wheels & tires'];
begin
 perform 1 from public.rentals where id=p_rental and user_id=auth.uid() for update;
 aid:=public.pickup_assignment(p_rental,auth.uid());
 if aid is null or aid is distinct from p_assignment then raise exception 'Pickup unavailable';end if;
 select * into prior from public.customer_pickup_reports where assignment_id=aid;
 if prior.signed_at is not null or coalesce(prior.revision,0) is distinct from p_revision then raise exception 'Report changed. Reopen pickup.';end if;
 if p_report is null or length(p_report::text)>50000 or jsonb_typeof(p_report->'photos') is distinct from 'object'
 or jsonb_typeof(p_report->'marks') is distinct from 'array' or jsonb_typeof(p_report->'clear') is distinct from 'boolean'
 or (p_report-array['photos','marks','clear','mileage','fuel','signer'])<>'{}'::jsonb
 then raise exception 'Invalid report';end if;
 select count(distinct value) into n from jsonb_each_text(p_report->'photos') p
 where p.key=any(views) and p.value like p_rental::text||'/'||aid::text||'/%'
 and exists(select 1 from storage.objects where bucket_id='customer-pickup' and name=p.value);
 if n<>(select count(*) from jsonb_object_keys(p_report->'photos')) then raise exception 'Invalid pickup photos';end if;
 for mark in select value from jsonb_array_elements(p_report->'marks') loop
  if not coalesce((mark->>'side') in ('Interior','Exterior') and (mark->>'severity') in ('Minor','Moderate','Major')
   and length(trim(mark->>'area')) between 1 and 80 and length(trim(mark->>'note')) between 1 and 500
   and (mark->>'x')::numeric between 0 and 100 and (mark->>'y')::numeric between 0 and 100,false)
   then raise exception 'Invalid damage marker';end if;
 end loop;
 if p_sign then
  if n<>8 or not coalesce((p_report->>'clear')::boolean=(jsonb_array_length(p_report->'marks')=0)
   and length(trim(p_report->>'signer')) between 2 and 160 and (p_report->>'mileage')::integer>0
   and p_report->>'fuel' in ('Full','¾','½','¼','Empty'),false)
   then raise exception 'Complete all photos, damage review and signature';end if;
  signed:=clock_timestamp();
  p_report:=(p_report-'signer')||jsonb_build_object('signature',jsonb_build_object('name',p_report->>'signer','at',signed,'role','customer'));
 else p_report:=p_report-array['signer','mileage','fuel'];end if;
 insert into public.customer_pickup_reports values(aid,p_rental,auth.uid(),p_revision+1,p_report,signed,now())
 on conflict(assignment_id) do update set revision=excluded.revision,report=excluded.report,signed_at=signed,updated_at=now();
 return jsonb_build_object('assignment',aid,'revision',p_revision+1,'report',p_report,'signedAt',signed);
end $$;
revoke all on function public.save_pickup_report(uuid,uuid,integer,jsonb,boolean) from public,anon;
grant execute on function public.save_pickup_report(uuid,uuid,integer,jsonb,boolean) to authenticated;

-- No rows until rollout. A future cutoff protects every reservation already in progress.
create table public.pickup_rollout (
 singleton boolean primary key default true check(singleton),
 new_rentals_from timestamptz not null
);
alter table public.pickup_rollout enable row level security;
revoke all on public.pickup_rollout from public,anon,authenticated;
create function public.guard_customer_pickup()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 if old.merchant_id is null and exists(
  select 1 from public.pickup_rollout where new_rentals_from<=old.created_at
 ) and not exists (
  select 1 from public.customer_pickup_reports pr
  where pr.rental_id=old.id and pr.customer_id=old.user_id and pr.signed_at is not null
    and pr.assignment_id=public.pickup_assignment(old.id,old.user_id)
    and new.user_id=old.user_id and new.vehicle_id=old.vehicle_id
    and new.payment_status='paid' and new.agreement_signed
 ) then
  raise exception 'Customer pickup photos and signature are required. Send the pickup inspection from Contact.';
 end if;
 return new;
end $$;
revoke all on function public.guard_customer_pickup() from public,anon,authenticated;
create trigger require_customer_pickup before update of status on public.rentals
 for each row when (new.status='active' and old.status in ('pending','documents_needed','document_review','approved','ready_for_pickup'))
 execute function public.guard_customer_pickup();

insert into public.sms_templates(template_key,name,category,body,enabled)
values('manual_pickup_inspection','Pickup inspection','manual','Rent Me CT: Before leaving, photograph {{vehicle_name}}, mark any damage and sign your pickup report: {{pickup_inspection_url}} Reply STOP to unsubscribe or HELP for help.',false);
commit;
