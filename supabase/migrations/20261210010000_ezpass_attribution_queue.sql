begin;

-- Serialize imports and provider arrivals while establishing crossing identity.
-- A later provider reference is retained even when its crossing is already in the queue.
create table public.ezpass_queue_aliases (
  source_id text primary key,
  queue_id uuid not null references public.tollspot_transactions(id),
  amount numeric not null,
  occurred_at timestamptz not null,
  identifiers jsonb not null
);
alter table public.ezpass_queue_aliases enable row level security;
revoke all on public.ezpass_queue_aliases from public,anon,authenticated;

create function public.reconcile_ezpass_queue_insert() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare
  imported boolean := starts_with(new.tollspot_transaction_id,'ezpass-ny-');
  identifiers jsonb := jsonb_build_array(new.agency,new.exit_location,new.transponder_number,new.license_plate_state,new.license_plate);
  equivalent uuid[]; candidates text[]; prior public.ezpass_queue_aliases%rowtype;
begin
  if coalesce(new.transaction_type,'TOLLS') <> 'TOLLS' then return new; end if;
  perform pg_advisory_xact_lock(99887301);
  if exists(select 1 from public.tollspot_transactions where tollspot_transaction_id=new.tollspot_transaction_id)
  then return new; end if;
  select * into prior from public.ezpass_queue_aliases where source_id=new.tollspot_transaction_id;
  if found and new.toll_amount=prior.amount and new.occurred_at=prior.occurred_at and prior.identifiers=identifiers then return null; end if;
  select array_agg(t.tollspot_transaction_id order by t.tollspot_transaction_id),
    array_agg(t.id) filter(where t.occurred_at=new.occurred_at and t.toll_amount=new.toll_amount
      and upper(t.agency)=upper(new.agency)
      and upper(trim(split_part(t.exit_location,' - ',1)))=upper(trim(split_part(new.exit_location,' - ',1)))
      and (nullif(t.transponder_number,'')=new.transponder_number or
        (nullif(upper(t.license_plate),'')=upper(new.license_plate) and upper(t.license_plate_state)=upper(new.license_plate_state))))
  into candidates,equivalent from public.tollspot_transactions t
  where starts_with(t.tollspot_transaction_id,'ezpass-ny-') <> imported
    and coalesce(t.transaction_type,'TOLLS')='TOLLS'
    and t.occurred_at between new.occurred_at-interval '1 minute' and new.occurred_at+interval '1 minute'
    and (upper(t.agency)=upper(new.agency) or t.toll_amount=new.toll_amount);
  if prior.queue_id is null and cardinality(candidates)=1 and cardinality(equivalent)=1 then
    insert into public.ezpass_queue_aliases values(new.tollspot_transaction_id,equivalent[1],new.toll_amount,new.occurred_at,identifiers);
    return null;
  end if;
  if cardinality(candidates)>0 or prior.queue_id is not null then
    new.status := 'ignored';
    new.ignored_reason := 'Duplicate review: ' || coalesce(array_to_string(candidates,', '),prior.source_id);
    new.review_reason := 'Compare the reference, crossing time, vehicle and amount before releasing this toll.';
    new.rental_id := null;
  end if;
  return new;
end $$;
revoke all on function public.reconcile_ezpass_queue_insert() from public,anon,authenticated;
create trigger reconcile_ezpass_queue_insert before insert on public.tollspot_transactions
for each row execute function public.reconcile_ezpass_queue_insert();

create function public.enqueue_ezpass_crossing(c public.ezpass_crossings) returns void
language sql security definer set search_path=public,pg_temp as $$
  insert into public.tollspot_transactions(
    tollspot_transaction_id,transaction_type,occurred_at,posted_at,agency,entry_location,exit_location,
    transponder_number,license_plate,license_plate_state,toll_amount,vehicle_id,rental_id,status,match_method,
    match_candidate_count,review_reason,tollspot_vehicle_id,raw_transaction)
  select 'ezpass-ny-'||c.lane_id,'TOLLS',c.occurred_at,c.posted_date::timestamp at time zone 'America/New_York',
    c.source_row->>'Agency',nullif(c.source_row->>'Entry Plaza',''),c.source_row->>'Exit Plaza',
    case when tag ~ '^[0-9]+$' then tag end,
    case when tag ~ '^[A-Z]{2,3} +[^ ]+$' then split_part(tag,' ',2) end,
    case when tag ~ '^[A-Z]{2,3} +[^ ]+$' then split_part(tag,' ',1) end,
    c.amount,c.vehicle_id,c.rental_id,case when c.rental_id is null then 'needs_review' else 'matched' end,
    case when c.rental_id is not null then 'ezpass_possession' end,case when c.rental_id is null then 0 else 1 end,
    case when c.rental_id is null then c.reason end,
    (select m.tollspot_vehicle_id from public.tollspot_vehicle_mappings m where m.vehicle_id=c.vehicle_id and m.active limit 1),
    jsonb_build_object('source','ezpass_ny','lane_id',c.lane_id)
  from (select upper(regexp_replace(trim(c.source_row->>'Tag/Plate #'),' +',' ','g')) as tag) tags
  on conflict(tollspot_transaction_id) do nothing;
$$;
revoke all on function public.enqueue_ezpass_crossing(public.ezpass_crossings) from public,anon,authenticated;
create function public.on_ezpass_crossing_insert() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
begin perform public.enqueue_ezpass_crossing(new); return new; end $$;
revoke all on function public.on_ezpass_crossing_insert() from public,anon,authenticated;
create trigger enqueue_ezpass_after_import after insert on public.ezpass_crossings
for each row execute function public.on_ezpass_crossing_insert();

-- The CSV preview compares independently numbered E-ZPass lanes only against the other provider.
create or replace function public.ezpass_provider_overlap(p_time timestamptz,p_row jsonb,p_amount numeric)
returns text language sql stable set search_path=public as $$
  select case when count(*)=1 and bool_and(t.occurred_at=p_time and t.toll_amount=p_amount
    and upper(t.agency)=upper(p_row->>'Agency')
    and upper(trim(split_part(t.exit_location,' - ',1)))=upper(p_row->>'Exit Plaza')
    and upper(p_row->>'Tag/Plate #') in (upper(t.transponder_number),upper(concat_ws(' ',t.license_plate_state,t.license_plate))))
    then 'Already in TollSpot' when count(*)>0 then 'Possible TollSpot overlap' end
  from public.tollspot_transactions t where not starts_with(t.tollspot_transaction_id,'ezpass-ny-')
    and t.occurred_at between p_time-interval '1 minute' and p_time+interval '1 minute'
    and upper(coalesce(t.transaction_type,'TOLLS'))='TOLLS' and (upper(t.agency)=upper(p_row->>'Agency') or t.toll_amount=p_amount);
$$;
select public.enqueue_ezpass_crossing(c) from public.ezpass_crossings c order by c.lane_id;

create function public.admin_resolve_toll_overlap(p_id uuid,p_distinct boolean,p_note text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('charge.manage'),false)
    then raise exception 'Charge management permission required.'; end if;
  if length(trim(coalesce(p_note,'')))<10 then raise exception 'Describe the evidence in at least 10 characters.'; end if;
  update public.tollspot_transactions set status=case when p_distinct then 'needs_review' else 'ignored' end,
    ignored_reason=case when not p_distinct then 'Duplicate confirmed: '||ignored_reason||' — '||trim(p_note) end,
    review_reason=case when p_distinct then 'Verified separate crossing: '||ignored_reason||' — '||trim(p_note) end,
    reviewed_by=auth.uid(),reviewed_at=now(),updated_at=now()
    where id=p_id and status='ignored' and starts_with(ignored_reason,'Duplicate review:') and rental_charge_item_id is null;
  if not found then raise exception 'This crossing is no longer awaiting duplicate review.'; end if;
end $$;
revoke all on function public.admin_resolve_toll_overlap(uuid,boolean,text) from public,anon;
grant execute on function public.admin_resolve_toll_overlap(uuid,boolean,text) to authenticated;
create function public.admin_charge_matched_toll(p_id uuid,p_expected_rental uuid,p_expected_amount numeric)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare t public.tollspot_transactions%rowtype;
begin
  if auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('charge.manage'),false)
    then raise exception 'Charge management permission required.'; end if;
  select * into strict t from public.tollspot_transactions where id=p_id for update;
  if t.rental_id is distinct from p_expected_rental or t.total_amount is distinct from p_expected_amount then
    raise exception 'The rental or toll amount changed. Refresh and review the crossing again.'; end if;
  if t.status in ('charge_created','paid') and t.rental_charge_item_id is not null then return; end if;
  if t.status <> 'matched' or t.vehicle_id is null or t.rental_id is null or
    not coalesce(public.rental_vehicle_possession_contains(t.rental_id,t.vehicle_id,t.occurred_at),false) then
    raise exception 'This toll needs rental review before a charge can be created.'; end if;
  perform public.admin_assign_tollspot_transaction_to_rental(t.id,t.rental_id,'Administrator confirmed the recorded vehicle possession match and toll amount.');
end $$;
revoke all on function public.admin_charge_matched_toll(uuid,uuid,numeric) from public,anon;
grant execute on function public.admin_charge_matched_toll(uuid,uuid,numeric) to authenticated;
notify pgrst,'reload schema';
commit;
