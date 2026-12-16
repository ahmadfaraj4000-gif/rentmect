begin;
set local lock_timeout='4s';
create table public.agreement_field_revisions(
 rental_id uuid not null references public.rentals(id) on delete cascade,
 source_key text not null,
 revision integer not null,
 answers jsonb not null,
 staff text not null,
 author uuid not null,
 saved_at timestamptz not null default now(),
 primary key(rental_id,source_key,revision)
);
alter table public.agreement_field_revisions enable row level security;
revoke all on public.agreement_field_revisions from public,anon,authenticated;

create function public.agreement_fields(rid uuid, expected_key text default null, expected_revision integer default null, changes jsonb default null, attest boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.rentals%rowtype; rec public.agreement_field_revisions%rowtype;
 actor text:=public.rental_operations_staff_name(); k text; v text; src text;
begin
 if actor is null or public.rentmect_has_permission('rental.edit') is not true then raise exception 'Rental staff access required'; end if;
 select * into r from public.rentals where id=rid for update;
 if not found or r.merchant_id is not null or (r.status in ('cancelled','completed') and not public.rentmect_needs_deposit_review(r)) or coalesce(r.agreement_version,'') like 'paper:%' then raise exception 'Agreement unavailable'; end if;
 src:=md5(jsonb_build_array(r.user_id,r.vehicle_id,r.pickup_date,r.return_date,r.agreement_signed,r.agreement_signed_at,r.agreement_snapshot)::text);
 select * into rec from public.agreement_field_revisions a where a.rental_id=rid and a.source_key=src order by revision desc limit 1;
 if changes is not null then
  if expected_key is distinct from src or expected_revision is distinct from coalesce(rec.revision,0) then raise exception 'Agreement changed. Reopen Documents before saving.'; end if;
  if r.agreement_signed and attest is not true then raise exception 'Confirm your signature on the supplement'; end if;
  if jsonb_typeof(changes)<>'object' or octet_length(changes::text)>8000 then raise exception 'Invalid answers'; end if;
  for k,v in select * from jsonb_each_text(changes) loop
   if jsonb_typeof(changes->k)<>'string' or length(trim(v)) not between 1 and 160 or v ~ '[[:cntrl:]]'
    or k not in ('travel','unlimited','unlimitedFee','delivery','odometer','city','license','licenseState','expiry','insurance','policy','rate','address','phone','email','make','model','year','vin','plate','driver1','driver2','license1','license2','young','deposit','location','name','pickup','return')
    or (k='unlimited' and v not in ('Yes','No')) or (k='travel' and v not in ('Permitted','Prohibited'))
    or (k='odometer' and v !~ '^[0-9]{1,8}$')
    or (k in ('delivery','unlimitedFee','rate','young','deposit') and v !~ '^[0-9]{1,8}([.][0-9]{1,2})?$')
    then raise exception 'Check the value for %',k; end if;
  end loop;
  insert into public.agreement_field_revisions(rental_id,source_key,revision,answers,staff,author)
   values(rid,src,coalesce(rec.revision,0)+1,changes,actor,auth.uid()) returning * into rec;
 end if;
 return jsonb_build_object('key',src,'revision',coalesce(rec.revision,0),'answers',coalesce(rec.answers,'{}'::jsonb),
 'staff',rec.staff,'saved',rec.saved_at,'actor',actor,'signed',coalesce(r.agreement_signed,false),'signedAt',r.agreement_signed_at);
end $$;
revoke all on function public.agreement_fields(uuid,text,integer,jsonb,boolean) from public,anon;
grant execute on function public.agreement_fields(uuid,text,integer,jsonb,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
