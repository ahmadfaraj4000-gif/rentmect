begin;
set local lock_timeout = '4s';

-- Older admin builds submit true even on unrelated deposit settings saves.
alter table public.billing_automation_settings alter column tollspot_auto_create_charges set default false;
create function public.keep_tollspot_matching_only() returns trigger
language plpgsql set search_path='' as $$
begin
  new.tollspot_auto_create_charges := false;
  return new;
end $$;
revoke all on function public.keep_tollspot_matching_only() from public,anon,authenticated;
create trigger keep_tollspot_matching_only before insert or update of tollspot_auto_create_charges
on public.billing_automation_settings for each row execute function public.keep_tollspot_matching_only();
update public.billing_automation_settings set tollspot_auto_create_charges=false
where id=true and tollspot_auto_create_charges is distinct from false;

-- Legacy single-crossing sync calls this after matching. Return the match unchanged.
create or replace function public.service_create_tollspot_charge(p_transaction_id uuid)
returns public.tollspot_transactions language plpgsql security definer set search_path='' as $$
declare t public.tollspot_transactions;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required.'; end if;
  select * into strict t from public.tollspot_transactions where id=p_transaction_id;
  return t;
end $$;

-- Sync and reprocessing only resolve vehicle and rental. No charge or package write.
CREATE OR REPLACE FUNCTION public.service_match_tollspot_transactions(p_transaction_ids uuid[])
 RETURNS SETOF public.tollspot_transactions
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_ids uuid[];
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Service role required.';
  end if;

  select coalesce(array_agg(distinct value), '{}'::uuid[])
  into v_ids
  from unnest(coalesce(p_transaction_ids, '{}'::uuid[])) as input(value)
  where value is not null;

  if cardinality(v_ids) > 1000 then
    raise exception 'A TollSpot match batch cannot exceed 1000 transactions.';
  end if;
  if cardinality(v_ids) = 0 then return; end if;

  perform 1
  from public.tollspot_transactions transaction
  where transaction.id = any(v_ids)
  order by transaction.id
  for update;

  with eligible as (
    select transaction.*
    from public.tollspot_transactions transaction
    where transaction.id = any(v_ids)
      and transaction.status not in ('charge_created', 'paid', 'ignored')
  ), resolved as (
    select
      transaction.id,
      vehicle_match.vehicle_id,
      vehicle_match.match_method,
      coalesce(rental_match.candidate_count, 0)::integer as candidate_count,
      rental_match.rental_id
    from eligible transaction
    left join lateral (
      select candidate.vehicle_id, candidate.match_method
      from (
        select mapping.vehicle_id, 'provider_vehicle_id'::text as match_method, 1 as priority
        from public.tollspot_vehicle_mappings mapping
        join public.vehicles vehicle on vehicle.id = mapping.vehicle_id
        where mapping.active
          and vehicle.tollspot_enabled
          and mapping.tollspot_vehicle_id = transaction.tollspot_vehicle_id
        union all
        select assignment.vehicle_id, 'plate_assignment'::text, 2
        from public.tollspot_plate_assignments assignment
        join public.vehicles vehicle on vehicle.id = assignment.vehicle_id
        where vehicle.tollspot_enabled
          and upper(assignment.plate_number) = upper(coalesce(transaction.license_plate, ''))
          and (nullif(transaction.license_plate_state, '') is null
            or upper(coalesce(assignment.plate_state, '')) = upper(transaction.license_plate_state))
          and (nullif(transaction.license_plate_country, '') is null
            or upper(coalesce(assignment.plate_country, '')) = upper(transaction.license_plate_country))
          and transaction.occurred_at >= assignment.assigned_at
          and (assignment.removed_at is null or transaction.occurred_at < assignment.removed_at)
      ) candidate
      order by candidate.priority
      limit 1
    ) vehicle_match on true
    left join lateral (
      select count(*) as candidate_count, min(candidate.id::text)::uuid as rental_id
      from (
        select rental.id
        from public.rentals rental
        where lower(coalesce(rental.status, '')) <> 'cancelled'
          and (
            rental.vehicle_id = vehicle_match.vehicle_id
            or exists (
              select 1
              from public.rental_vehicle_assignments assignment
              where assignment.rental_id = rental.id
                and assignment.vehicle_id = vehicle_match.vehicle_id
            )
          )
          and public.rental_vehicle_possession_contains(
            rental.id, vehicle_match.vehicle_id, transaction.occurred_at
          )
      ) candidate
    ) rental_match on vehicle_match.vehicle_id is not null
  )
    update public.tollspot_transactions transaction
    set
      vehicle_id = resolved.vehicle_id,
      rental_id = case when resolved.candidate_count = 1 then resolved.rental_id else null end,
      status = case
        when resolved.vehicle_id is not null
          and resolved.candidate_count = 1
          and upper(coalesce(transaction.transaction_type, 'TOLLS')) = 'TOLLS'
          then 'matched'
        else 'needs_review'
      end,
      match_method = resolved.match_method,
      match_candidate_count = resolved.candidate_count,
      review_reason = case
        when resolved.vehicle_id is null
          then 'No Rent Me CT vehicle mapping matched the provider transaction.'
        when upper(coalesce(transaction.transaction_type, 'TOLLS')) <> 'TOLLS'
          then 'The provider record is not a toll transaction.'
        when resolved.candidate_count = 0
          then 'No Rent Me CT rental possession interval contains the toll time.'
        when resolved.candidate_count > 1
          then 'More than one Rent Me CT rental possession interval contains the toll time.'
        else null
      end,
      updated_at = now()
    from resolved
    where transaction.id = resolved.id;

  return query
  select transaction.*
  from public.tollspot_transactions transaction
  where transaction.id = any(v_ids)
  order by transaction.occurred_at, transaction.id;
end;
$function$;
comment on function public.service_match_tollspot_transactions(uuid[]) is
'Import matching only. Staff must confirm a charge in the toll queue.';
comment on function public.service_create_tollspot_charge(uuid) is
'Legacy service callback. Returns the matched crossing without posting a charge.';

-- Keep the existing staff permission, possession, amount and rental checks.
-- Repeating a covered toll should be as safe as repeating a pending charge.
CREATE OR REPLACE FUNCTION public.admin_charge_matched_toll(p_id uuid, p_expected_rental uuid, p_expected_amount numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare t public.tollspot_transactions%rowtype;
begin
  if auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('charge.manage'),false)
    then raise exception 'Charge management permission required.'; end if;
  select * into strict t from public.tollspot_transactions where id=p_id for update;
  if t.rental_id is distinct from p_expected_rental or t.total_amount is distinct from p_expected_amount then
    raise exception 'The rental or toll amount changed. Refresh and review the crossing again.'; end if;
  if t.rental_charge_item_id is not null and t.status in ('charge_created','paid','ignored') then return; end if;
  if t.status <> 'matched' or t.vehicle_id is null or t.rental_id is null or
    not coalesce(public.rental_vehicle_possession_contains(t.rental_id,t.vehicle_id,t.occurred_at),false) then
    raise exception 'This toll needs rental review before a charge can be created.'; end if;
  perform public.admin_assign_tollspot_transaction_to_rental(t.id,t.rental_id,'Administrator confirmed the recorded vehicle possession match and toll amount.');
end $function$;
commit;
