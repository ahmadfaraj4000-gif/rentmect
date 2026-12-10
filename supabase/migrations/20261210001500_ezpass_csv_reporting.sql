begin;

-- Imported observations are reporting records. Only the existing provider workflow bills renters.
create table public.ezpass_crossings (
  lane_id text primary key,
  source_row jsonb not null,
  occurred_at timestamptz not null,
  posted_date date not null,
  amount numeric(10,2) not null check (amount > 0),
  vehicle_id uuid references public.vehicles(id) on delete set null,
  rental_id uuid references public.rentals(id) on delete set null,
  reason text not null,
  imported_at timestamptz not null default now(),
  imported_by uuid default auth.uid()
);
alter table public.ezpass_crossings enable row level security;
revoke all on public.ezpass_crossings from public, anon, authenticated;
create index ezpass_crossings_posted on public.ezpass_crossings(posted_date desc, lane_id);

create function public.ezpass_provider_overlap(p_time timestamptz, p_row jsonb, p_amount numeric)
returns text language sql stable set search_path = public as $$
  select case when count(*) = 1 and bool_and(
    t.occurred_at = p_time and t.toll_amount = p_amount
    and upper(t.agency) = upper(p_row->>'Agency')
    and upper(trim(split_part(t.exit_location,' - ',1))) = upper(p_row->>'Exit Plaza')
    and upper(p_row->>'Tag/Plate #') in (upper(t.transponder_number),
      upper(concat_ws(' ', t.license_plate_state, t.license_plate)))
  ) then 'Already in TollSpot' when count(*) > 0 then 'Possible TollSpot overlap' end
  from public.tollspot_transactions t
  where t.occurred_at between p_time - interval '1 minute' and p_time + interval '1 minute'
    and upper(coalesce(t.transaction_type,'TOLLS'))='TOLLS'
    and (upper(t.agency)=upper(p_row->>'Agency') or t.toll_amount=p_amount);
$$;
revoke all on function public.ezpass_provider_overlap(timestamptz,jsonb,numeric) from public,anon,authenticated;

create function public.admin_ezpass_import(p_rows jsonb, p_save boolean default false)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  item jsonb; lane text; tag text; amt numeric; crossing timestamp; instant timestamptz; posted date;
  vehicle_ids uuid[]; rental_ids uuid[]; vehicle uuid; rental uuid; result text; overlap text;
  prior jsonb; seen jsonb := '{}'; output jsonb := '[]'; location_name text; customer text; n int := 0;
begin
  if current_setting('role',true) is distinct from 'service_role' and
     (auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('tab.tolls'),false))
  then raise exception 'Admin toll access required.' using errcode='42501'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 3000
  then raise exception 'Select a CSV with 1 to 3,000 rows. Split larger exports by date.'; end if;
  if p_save then perform pg_advisory_xact_lock(99887301); end if;
  for item in select value from jsonb_array_elements(p_rows) loop
    n := n+1; vehicle := null; rental := null; amt := null; customer := null; location_name := null;
    lane := trim(coalesce(item->>'Lane Txn ID','')); tag := upper(trim(coalesce(item->>'Tag/Plate #','')));
    if not (item ?& array['Lane Txn ID','Tag/Plate #','Posted Date','Agency','Entry Plaza','Exit Plaza','Class','Date','Time','Amount','Post Txn Balance'])
    then raise exception 'Missing E-ZPass columns at data row %.', n; end if;
    if lane='' and upper(trim(item->>'Exit Plaza')) in ('PAYMENT','TAG LEASING FEE','REPLENISHMENT') then
      result := 'Skipped account activity';
    elsif lane !~ '^[0-9]+$' or trim(coalesce(item->>'Agency',''))='' or trim(coalesce(item->>'Exit Plaza',''))=''
       or coalesce(item->>'Amount','') !~ '^\$?-[0-9]+(\.[0-9]{1,2})?$'
       or coalesce(item->>'Date','') !~ '^[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}$'
       or coalesce(item->>'Posted Date','') !~ '^[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}$'
       or coalesce(item->>'Time','') !~* '^(0?[1-9]|1[012]):[0-5][0-9](:[0-5][0-9])? (AM|PM)$' then
      result := 'Review source row (excluded)';
    else
      begin
        amt := abs(replace(item->>'Amount','$','')::numeric);
        posted := (item->>'Posted Date')::date;
        crossing := ((item->>'Date') || ' ' || (item->>'Time'))::timestamp;
      exception when data_exception then raise exception 'Invalid date, time or amount at data row %.', n; end;
      instant := crossing at time zone 'America/New_York';
      select c.source_row into prior from public.ezpass_crossings c where c.lane_id=lane;
      prior := coalesce(prior, seen->lane);
      if prior is not null then
        result := case when prior - 'Post Txn Balance' = item - 'Post Txn Balance' then 'Already imported or repeated' else 'Conflicting lane ID (excluded)' end;
      elsif amt<=0 then result := 'Review source row (excluded)';
      else
        overlap := public.ezpass_provider_overlap(instant,item,amt);
        select array_agg(distinct v.id) into vehicle_ids from public.vehicles v where v.tollspot_enabled and (
          exists(select 1 from public.tollspot_transponder_mappings m where m.active and m.transponder_number=tag
            and m.vehicle_id=v.id and coalesce(m.first_seen_at,m.verified_at)<=instant)
          or exists(select 1 from public.tollspot_plate_assignments p where p.vehicle_id=v.id and
            upper(concat_ws(' ',p.plate_state,p.plate_number))=tag and p.assigned_at<=instant and (p.removed_at is null or p.removed_at>instant)));
        if cardinality(vehicle_ids)=1 then vehicle := vehicle_ids[1]; end if;
        if vehicle is not null then
          select array_agg(r.id) into rental_ids from public.rentals r where
            (r.vehicle_id=vehicle or exists(select 1 from public.rental_vehicle_assignments a where a.rental_id=r.id and a.vehicle_id=vehicle))
            and public.rental_vehicle_possession_contains(r.id,vehicle,instant);
        else rental_ids := null; end if;
        result := case when overlap is not null then overlap
          when instant at time zone 'America/New_York' <> crossing or (instant - interval '1 hour') at time zone 'America/New_York'=crossing then 'Unassigned: clock change'
          when vehicle is null then 'Unassigned: no unique vehicle'
          when cardinality(rental_ids)=1 then 'Assigned'
          when cardinality(rental_ids)>1 then 'Unassigned: overlapping rentals'
          else 'Unassigned: no rental at crossing time' end;
        if result='Assigned' then rental := rental_ids[1]; end if;
        if p_save and result <> 'Already in TollSpot' then
          insert into public.ezpass_crossings(lane_id,source_row,occurred_at,posted_date,amount,vehicle_id,rental_id,reason)
            values(lane,item,instant,posted,amt,vehicle,rental,result);
        end if;
        seen := seen || jsonb_build_object(lane,item);
      end if;
    end if;
    select v.name into location_name from public.vehicles v where v.id=vehicle;
    select p.full_name into customer from public.rentals r join public.profiles p on p.id=r.user_id where r.id=rental;
    output := output || jsonb_build_array(jsonb_build_object('source',item,'row',n,'lane',lane,'tag',tag,'crossing',concat_ws(' ',item->>'Date',item->>'Time'),
      'posted',item->>'Posted Date','plaza',item->>'Exit Plaza','amount',item->>'Amount','status',result,'vehicle',location_name,'rental',rental,'customer',customer));
  end loop;
  return output;
end $$;
alter function public.admin_ezpass_import(jsonb,boolean) set datestyle = 'ISO, MDY';
revoke all on function public.admin_ezpass_import(jsonb,boolean) from public,anon;
grant execute on function public.admin_ezpass_import(jsonb,boolean) to authenticated,service_role;

create function public.admin_ezpass_history(p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path=public as $$
begin
  if current_setting('role',true) is distinct from 'service_role' and
     (auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('tab.tolls'),false))
  then raise exception 'Admin toll access required.' using errcode='42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(entries)) from (
    select c.source_row as source,c.lane_id as lane, c.source_row->>'Tag/Plate #' as tag, c.source_row->>'Posted Date' as posted,
      concat_ws(' ',c.source_row->>'Date',c.source_row->>'Time') as crossing, c.source_row->>'Exit Plaza' as plaza,
      c.source_row->>'Amount' as amount, coalesce(public.ezpass_provider_overlap(c.occurred_at,c.source_row,c.amount),c.reason) as status,
      v.name as vehicle,c.rental_id as rental,p.full_name as customer
    from public.ezpass_crossings c left join public.vehicles v on v.id=c.vehicle_id
    left join public.rentals r on r.id=c.rental_id left join public.profiles p on p.id=r.user_id
    order by c.posted_date desc,c.occurred_at desc,c.lane_id limit 50 offset greatest(0,p_offset)
  ) entries),'[]'::jsonb);
end $$;
revoke all on function public.admin_ezpass_history(integer) from public,anon;
grant execute on function public.admin_ezpass_history(integer) to authenticated,service_role;
notify pgrst,'reload schema';
commit;
