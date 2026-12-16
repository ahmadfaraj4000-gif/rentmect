begin;
set local lock_timeout='4s';
create table public.rental_services(
 id uuid primary key default gen_random_uuid(), rental_id uuid not null references public.rentals(id) on delete cascade,
 kind text not null check(kind in ('driver','invoice','agreement','affidavit')),
 details jsonb not null, actor uuid not null, created_at timestamptz not null default now(),
 reviewed_by uuid, reviewed_at timestamptz, status text not null default 'pending'
);
create index rental_services_lookup on public.rental_services(rental_id,kind);
alter table public.rental_services enable row level security;
revoke all on public.rental_services from public,anon,authenticated;
grant select on public.rental_services to authenticated;
create function public.rental_service_access(rid uuid,staff_only boolean) returns boolean
language sql stable security definer set search_path='' as $$
select exists(select from public.rentals r where r.id=rid and r.merchant_id is null and
 ((not staff_only and r.user_id=auth.uid()) or public.rentmect_has_permission('tab.rentals')))
$$;
revoke all on function public.rental_service_access from public,anon;
grant execute on function public.rental_service_access to authenticated;
create policy service_read on public.rental_services for select to authenticated using(public.rental_service_access(rental_id,kind<>'driver'));
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('rental-services','rental-services',false,15728640,array['image/png','image/jpeg','image/webp','application/pdf']);
create policy service_upload on storage.objects for insert to authenticated with check(
 bucket_id='rental-services' and split_part(name,'/',2)=auth.uid()::text and
 public.rental_service_access(case when bucket_id='rental-services' then split_part(name,'/',1)::uuid end,split_part(name,'/',3)<>'driver'));
create policy service_download on storage.objects for select to authenticated using(
 bucket_id='rental-services' and public.rental_service_access(case when bucket_id='rental-services' then split_part(name,'/',1)::uuid end,split_part(name,'/',3)<>'driver'));
create function public.save_rental_service(rid uuid, item text, d jsonb) returns uuid language plpgsql security definer set search_path='' as $$
declare r public.rentals; result uuid; f text; prefix text:=rid::text||'/'||auth.uid()::text||'/'||item||'/';
begin
 select * into r from public.rentals where id=rid for update;
 if not found or r.status in ('cancelled','completed') or not public.rental_service_access(rid,item<>'driver')
 or (r.user_id is distinct from auth.uid() or item<>'driver') and public.rentmect_has_permission('rental.edit') is not true
 or length(d::text)>12000 then raise exception 'Rental unavailable or permission denied'; end if;
 if item='driver' then
  if exists(select from public.rental_services where rental_id=rid and kind='driver' and status<>'rejected'
    and lower(details->>'license')=lower(d->>'license') and lower(details->>'state')=lower(d->>'state'))
  or (select count(*) from public.rental_services where rental_id=rid and kind='driver' and status<>'rejected')>=2 then raise exception 'Duplicate driver or two drivers already on file'; end if;
  if exists(select from unnest(array['name','license','birth','phone','state','expiry','policy']) k where nullif(trim(d->>k),'') is null)
   or (d->>'birth')::date>=current_date or (d->>'expiry')::date<greatest(r.return_date,current_date) then raise exception 'Check driver information and expiration date'; end if;
 elsif item not in ('agreement','invoice','affidavit') or length(coalesce(trim(d->>'representative'),''))<2 then raise exception 'Signature required'; end if;
 foreach f in array (case when item='driver' then array['licenseFile','insuranceFile'] else array['pdf'] end) loop
  if not exists(select from storage.objects where bucket_id='rental-services' and name=d->>f and starts_with(name,prefix)) then raise exception 'Upload missing'; end if;
 end loop;
 insert into public.rental_services(rental_id,kind,details,actor,status) values(rid,item,d,auth.uid(),case when item='driver' then 'pending' else 'signed' end) returning id into result;
 return result;
end $$;
create function public.review_rental_driver(driver uuid, approve boolean) returns void language plpgsql security definer set search_path='' as $$
begin
 if public.rentmect_has_permission('rental.edit') is not true then raise exception 'Permission denied'; end if;
 update public.rental_services s set status=case when approve then 'approved' else 'rejected' end,reviewed_by=auth.uid(),reviewed_at=now()
 where id=driver and kind='driver' and status='pending' and public.rental_service_access(rental_id,true)
 and exists(select from public.rentals r where r.id=s.rental_id and r.status not in ('completed','cancelled') and (not approve or (s.details->>'expiry')::date>=greatest(current_date,r.return_date)));
 if not found then raise exception 'Review unavailable. Refresh the rental.'; end if;
end $$;
create table public.rental_upload_requests(
 digest text primary key, rental_id uuid not null references public.rentals(id) on delete cascade,
 user_id uuid not null, sender uuid not null, expires_at timestamptz not null default now()+interval '24 hours',
 used boolean not null default false
);
alter table public.rental_upload_requests enable row level security;
revoke all on public.rental_upload_requests from public,anon,authenticated;
grant select,insert,update on public.rental_upload_requests to service_role;
create index rental_request_idx on public.rental_upload_requests(rental_id);
create function public.issue_document_link(rid uuid,customer uuid,sender_id uuid,token_hash text) returns void language plpgsql security definer set search_path='' as $$
begin
 perform from public.rentals where id=rid and user_id=customer and merchant_id is null and status not in ('cancelled','completed') for update;
 if not found then raise exception 'Select an open rental'; end if;
 update public.rental_upload_requests set used=true where rental_id=rid and not used;
 insert into public.rental_upload_requests(digest,rental_id,user_id,sender) values(token_hash,rid,customer,sender_id);
end $$;
create function public.submit_document_pair(token_hash text,license_path text,insurance_path text) returns void language plpgsql security definer set search_path='' as $$
declare a public.rental_upload_requests;
begin
 update public.rental_upload_requests set used=true where digest=token_hash and not used and expires_at>now() returning * into a;
 if not found or not exists(select from public.rentals where id=a.rental_id and user_id=a.user_id and status not in ('cancelled','completed') and merchant_id is null) then raise exception 'Link unavailable'; end if;
 insert into public.rental_documents(rental_id,user_id,document_type,file_path,status,insurance_packet_id,insurance_coverage_type)
 values(a.rental_id,a.user_id,'license',license_path,'pending_review',null,null),(a.rental_id,a.user_id,'insurance',insurance_path,'pending_review',gen_random_uuid(),'combined');
end $$;
revoke all on function public.issue_document_link,public.submit_document_pair from public,anon,authenticated;
grant execute on function public.issue_document_link,public.submit_document_pair to service_role;
insert into public.sms_templates(template_key,name,category,body,enabled) values('manual_document_upload','Upload license and insurance','manual','Rent Me CT: Upload your license and insurance for booking {{booking_number}} within 24 hours. Private one-use link: {{document_upload_url}} Reply STOP to unsubscribe or HELP for help.',false);
create unique index rental_one_toll_plan on public.rental_charge_items(rental_id) where charge_type='toll_package' and status<>'waived';
create function public.rental_toll_plan(rid uuid, choice text default null, expected numeric default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.rentals; days int; prices jsonb; cost numeric; c public.rental_charge_items; eligible boolean;
begin
 if not public.rental_service_access(rid,false) then raise exception 'Permission denied'; end if;
 if choice is not null then perform from public.rentals where id=rid for update; end if;
 select * into r from public.rentals where id=rid;
 days:=greatest(1,coalesce(r.billable_days,r.return_date-r.pickup_date));
 prices:=jsonb_build_object('Daily',9.99*days,'Weekly',24.99*ceil(days/7.0),'Whole rental',99.99);
 select * into c from public.rental_charge_items where rental_id=rid and charge_type='toll_package' and status<>'waived';
 eligible:=r.status in ('pending','documents_needed','document_review','approved','ready_for_pickup')
 and (r.user_id=auth.uid() or public.rentmect_has_permission('charge.manage') is true)
 and (coalesce(r.payment_status,'pending') in ('pending','not_due','unpaid') or public.rentmect_has_permission('charge.manage') is true)
 and r.checkout_creation_token is null and coalesce(r.payment_status,'')<>'checkout_open'
 and not exists(select from public.rental_charge_items where rental_id=rid and status='checkout_open');
 if choice is not null then
  cost:=(prices->>choice)::numeric;
  if eligible is not true or cost is null or cost is distinct from expected or c.id is not null then raise exception 'Rental or price changed. Refresh before adding a package.'; end if;
  insert into public.rental_charge_items(rental_id,user_id,name,charge_type,description,amount,taxable,tax_amount,total_amount,included_in_initial_payment,status,created_by)
  values(rid,r.user_id,choice||' toll package','toll_package','Prepaid toll credit for '||days||' booked days. Excess tolls plus one $9.99 administration fee.',cost,false,0,cost,false,'pending',auth.uid()) returning * into c;
 end if;
 return jsonb_build_object('eligible',eligible,'days',days,'prices',prices,'name',c.name,'amount',c.total_amount,'status',c.status);
end $$;
revoke all on function public.save_rental_service,public.review_rental_driver,public.rental_toll_plan from public,anon;
grant execute on function public.save_rental_service,public.review_rental_driver,public.rental_toll_plan to authenticated;
create table public.toll_credit_usage(
 crossing text primary key, package uuid not null references public.rental_charge_items(id), credit numeric not null, fee numeric not null, created_at timestamptz default now()
);
create index toll_usage_package on public.toll_credit_usage(package);
alter table public.toll_credit_usage enable row level security;
revoke all on public.toll_credit_usage from public,anon,authenticated;
create function public.apply_toll_credit() returns trigger language plpgsql security definer set search_path='' as $$
declare p public.rental_charge_items; toll numeric; available numeric; applied numeric; fee numeric; excess numeric;
begin
 select * into p from public.rental_charge_items where rental_id=new.rental_id and charge_type='toll_package' and status='paid' and user_id=new.user_id for update;
 if not found or exists(select from public.rental_charge_items where source_type='tollspot' and source_reference=new.source_reference) then return new; end if;
 select toll_amount into toll from public.tollspot_transactions where tollspot_transaction_id=new.source_reference and rental_id=new.rental_id;
 if toll is null or toll<=0 or p.external_refunded_amount>0 then raise exception 'Review toll and package before posting'; end if;
 select greatest(0,p.total_amount-coalesce(sum(u.credit),0)),case when coalesce(sum(u.fee),0)=0 then 9.99 else 0 end into available,fee from public.toll_credit_usage u where package=p.id;
 applied:=least(toll,available); excess:=toll-applied;
 if excess=0 then new.status:='waived'; fee:=0;
 else new.amount:=excess+fee; new.total_amount:=new.amount; end if;
 new.description:=new.description||' • Toll $'||toll||', package credit $'||applied||', fee $'||fee;
 insert into public.toll_credit_usage values(new.source_reference,p.id,applied,fee,now());
 return new;
end $$;
create trigger use_package_credit before insert on public.rental_charge_items for each row when(new.source_type='tollspot' and new.charge_type='toll' and new.status='pending') execute function public.apply_toll_credit();
do $$
declare def text:=pg_get_functiondef('public.queue_additional_charge_email()'::regprocedure);
begin
 if strpos(def,'if new.included_in_initial_payment')=0 then raise exception 'Review notification trigger'; end if;
 execute replace(def,'if new.included_in_initial_payment','if new.status=''waived'' or new.included_in_initial_payment');
end $$;
commit;
