begin;
set local lock_timeout='4s';
alter table public.toll_credit_usage add column excess numeric not null default 0 check(excess>=0);
update public.toll_credit_usage u set excess=greatest(0,t.toll_amount-u.credit)
from public.tollspot_transactions t where t.tollspot_transaction_id=u.crossing;
CREATE OR REPLACE FUNCTION public.rental_toll_plan(rid uuid, choice text DEFAULT NULL::text, expected numeric DEFAULT NULL::numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare r public.rentals; days int; prices jsonb; cost numeric; c public.rental_charge_items; eligible boolean; used numeric; excess numeric; fees numeric; crossings int;
begin
 if not public.rental_service_access(rid,false) then raise exception 'Permission denied'; end if;
 if choice is not null then perform from public.rentals where id=rid for update; end if;
 select * into r from public.rentals where id=rid;
 days:=greatest(1,coalesce(r.billable_days,r.return_date-r.pickup_date));
 prices:=jsonb_build_object('Daily',9.99*days,'Weekly',case when days=7 then 24.99 end,'Whole rental',99.99);
 select * into c from public.rental_charge_items where rental_id=rid and charge_type='toll_package' and status<>'waived';
 eligible:=r.status in ('pending','documents_needed','document_review','approved','ready_for_pickup')
 and (r.user_id=auth.uid() or public.rentmect_has_permission('charge.manage') is true)
 and (coalesce(r.payment_status,'pending') in ('pending','not_due','unpaid') or public.rentmect_has_permission('charge.manage') is true)
 and r.checkout_creation_token is null and coalesce(r.payment_status,'')<>'checkout_open'
 and not exists(select from public.rental_charge_items where rental_id=rid and status='checkout_open');
 if choice is not null then
  if choice='Weekly' and days<>7 then
   raise exception 'Weekly requires exactly 7 rental days. Choose Daily or Whole rental.';
  end if;
  cost:=(prices->>choice)::numeric;
  if eligible is not true or cost is null or cost is distinct from expected or c.id is not null then raise exception 'Rental or price changed. Refresh before adding a package.'; end if;
  insert into public.rental_charge_items(rental_id,user_id,name,charge_type,description,amount,taxable,tax_amount,total_amount,included_in_initial_payment,status,created_by)
  values(rid,r.user_id,choice||' toll package','toll_package',case when choice='Daily' then '$9.99/day × '||days||' days. ' else '' end||'Prepaid toll credit for '||days||' booked days. Excess tolls plus one $9.99 administration fee.',cost,false,0,cost,false,'pending',auth.uid()) returning * into c;
 end if;
 if c.id is not null then
  select count(*),coalesce(sum(u.credit),0),coalesce(sum(u.excess),0),coalesce(sum(u.fee),0)
    into crossings,used,excess,fees from public.toll_credit_usage u where u.package=c.id;
 end if;
 return jsonb_build_object('balance',case when c.id is not null then jsonb_build_object(
   'used',used,'remaining',case when c.status='paid' and coalesce(c.external_refunded_amount,0)=0 then greatest(0,c.total_amount-used) end,
   'crossings',crossings,'excess',excess,'fees',fees,'refunded',coalesce(c.external_refunded_amount,0)>0) end,
   'eligible',eligible,'days',days,'prices',prices,'name',c.name,'amount',c.total_amount,'status',c.status);
end $function$;
CREATE OR REPLACE FUNCTION public.apply_toll_credit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare p public.rental_charge_items; toll numeric; available numeric; applied numeric; fee numeric; excess numeric;
begin
 select * into p from public.rental_charge_items where rental_id=new.rental_id and charge_type='toll_package' and status='paid' and user_id=new.user_id for update;
 if not found or exists(select from public.rental_charge_items where source_type='tollspot' and source_reference=new.source_reference) then return new; end if;
 select toll_amount into toll from public.tollspot_transactions where tollspot_transaction_id=new.source_reference and rental_id=new.rental_id;
 if toll is null or toll<=0 or p.external_refunded_amount>0 then raise exception 'Review toll and package before posting'; end if;
 select greatest(0,p.total_amount-coalesce(sum(u.credit),0)),case when coalesce(sum(u.fee),0)=0 then 9.99 else 0 end into available,fee from public.toll_credit_usage u where package=p.id;
 applied:=least(toll,available); excess:=toll-applied;
 if excess=0 then new.status:='waived'; fee:=0; new.amount:=toll; new.total_amount:=toll;
 else new.amount:=excess+fee; new.total_amount:=new.amount; end if;
 new.description:=coalesce(new.description,'')||' • Toll $'||toll||', package credit $'||applied||', fee $'||fee;
 insert into public.toll_credit_usage(crossing,package,credit,fee,excess) values(new.source_reference,p.id,applied,fee,excess);
 return new;
end $function$;
CREATE OR REPLACE FUNCTION public.admin_assign_tollspot_transaction_to_rental(p_transaction_id uuid, p_rental_id uuid, p_verification_note text)
 RETURNS tollspot_transactions
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_admin public.profiles%rowtype;
  v_transaction public.tollspot_transactions%rowtype;
  v_rental public.rentals%rowtype;
  v_charge public.rental_charge_items%rowtype;
  v_vehicle_id uuid;
  v_vehicle_matches boolean := false;
  v_inside_possession boolean := false;
  v_note text := trim(coalesce(p_verification_note, ''));
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'Admin access is required.';
  end if;
  if not public.rentmect_has_permission('charge.manage') then
    raise exception 'Rental charge permission is required.';
  end if;
  if length(v_note) < 1 then
    raise exception 'Explain how you verified the customer and rental.';
  end if;

  select * into v_admin
  from public.profiles
  where id = auth.uid();

  select * into v_transaction
  from public.tollspot_transactions
  where id = p_transaction_id
  for update;
  if not found then raise exception 'TollSpot transaction not found.'; end if;
  if v_transaction.status in ('charge_created', 'paid', 'ignored') then
    if v_transaction.rental_id = p_rental_id then
      return v_transaction;
    end if;
    raise exception 'This toll has already been finalized for a different rental. No change was made.';
  end if;
  if upper(coalesce(v_transaction.transaction_type, 'TOLLS')) <> 'TOLLS' then
    raise exception 'Only toll transactions can be assigned to customer rentals.';
  end if;

  select * into v_rental
  from public.rentals
  where id = p_rental_id
  for update;
  if not found then raise exception 'Rental not found.'; end if;
  if v_rental.user_id is null then
    raise exception 'The selected rental has no customer account.';
  end if;
  if lower(coalesce(v_rental.status, '')) = 'cancelled' then
    raise exception 'A toll cannot be assigned to a cancelled rental.';
  end if;
  if v_rental.vehicle_id is null then
    raise exception 'The selected rental has no fleet vehicle.';
  end if;

  -- When the provider already identified a car, do not let a manual review
  -- silently move that car's toll to an unrelated rental. Vehicle switches are
  -- accepted through the possession ledger.
  if v_transaction.vehicle_id is not null then
    select (
      v_rental.vehicle_id = v_transaction.vehicle_id
      or exists (
        select 1
        from public.rental_vehicle_assignments assignment
        where assignment.rental_id = v_rental.id
          and assignment.vehicle_id = v_transaction.vehicle_id
      )
    ) into v_vehicle_matches;
    if not v_vehicle_matches then
      raise exception 'The selected rental never possessed the vehicle identified on this toll. Verify the car first.';
    end if;
    v_vehicle_id := v_transaction.vehicle_id;
  else
    -- An explicit rental selection also identifies the otherwise anonymous car.
    v_vehicle_id := v_rental.vehicle_id;
    v_vehicle_matches := true;
  end if;

  v_inside_possession := public.rental_vehicle_possession_contains(
    v_rental.id, v_vehicle_id, v_transaction.occurred_at
  );

  select * into v_charge
  from public.rental_charge_items
  where source_type = 'tollspot'
    and source_reference = v_transaction.tollspot_transaction_id
  limit 1
  for update;

  if found and v_charge.rental_id is distinct from v_rental.id then
    raise exception 'This TollSpot transaction already belongs to a different rental charge. No change was made.';
  end if;

  if not found then
    -- Link the locked, verified crossing first so the credit trigger sees the rental.
    -- Any failure rolls back both writes. Preserve the ordinary non-package path.
    if v_transaction.rental_id is distinct from v_rental.id and exists (
      select 1 from public.rental_charge_items where rental_id=v_rental.id
      and charge_type='toll_package' and status='paid'
    ) then
      update public.tollspot_transactions set rental_id=v_rental.id, vehicle_id=v_vehicle_id
        where id=v_transaction.id;
    end if;
    insert into public.rental_charge_items (
      rental_id, user_id, name, charge_type, description, amount, taxable,
      tax_amount, total_amount, included_in_initial_payment, status,
      created_by, source_type, source_reference
    ) values (
      v_rental.id,
      v_rental.user_id,
      coalesce(nullif(trim(v_transaction.exit_location), ''),
        nullif(trim(v_transaction.road_or_plaza), ''), 'Toll charge'),
      'toll',
      concat_ws(' • ', nullif(trim(v_transaction.agency), ''),
        'TollSpot transaction ' || v_transaction.tollspot_transaction_id,
        'Manually verified: ' || v_note),
      round(v_transaction.total_amount, 2),
      false,
      0,
      round(v_transaction.total_amount, 2),
      false,
      'pending',
      auth.uid(),
      'tollspot',
      v_transaction.tollspot_transaction_id
    )
    returning * into v_charge;
  end if;

  update public.tollspot_transactions
  set vehicle_id = v_vehicle_id,
      rental_id = v_rental.id,
      status = case
        when lower(coalesce(v_charge.status, '')) = 'paid' then 'paid'
        when lower(coalesce(v_charge.status, '')) = 'waived' then 'ignored'
        else 'charge_created'
      end,
      match_method = 'admin_verified_rental',
      match_candidate_count = 1,
      review_reason = null,
      ignored_reason = null,
      rental_charge_item_id = v_charge.id,
      reviewed_by = auth.uid(),
      reviewed_at = now(),
      updated_at = now()
  where id = v_transaction.id
  returning * into v_transaction;

  insert into public.rental_audit_events (
    rental_id, user_id, actor_id, event_type, event_payload
  ) values (
    v_rental.id,
    v_rental.user_id,
    auth.uid(),
    'admin_tollspot_rental_assigned',
    jsonb_build_object(
      'charge_id', v_charge.id,
      'tollspot_transaction_id', v_transaction.tollspot_transaction_id,
      'vehicle_id', v_vehicle_id,
      'amount', case when v_charge.status='waived' then 0 else v_charge.total_amount end,
      'occurred_at', v_transaction.occurred_at,
      'transponder_number', v_transaction.transponder_number,
      'license_plate', v_transaction.license_plate,
      'verification_note', v_note,
      'inside_recorded_possession', v_inside_possession,
      'actor_email', v_admin.email
    )
  );

  insert into public.admin_audit_logs (
    actor_user_id, actor_email, actor_role, action, entity_type, entity_id, metadata
  ) values (
    auth.uid(), v_admin.email, v_admin.role,
    'tollspot.rental_assigned', 'rental', v_rental.id::text,
    jsonb_build_object(
      'tollspot_transaction_id', v_transaction.tollspot_transaction_id,
      'charge_id', v_charge.id,
      'vehicle_id', v_vehicle_id,
      'amount', case when v_charge.status='waived' then 0 else v_charge.total_amount end,
      'occurred_at', v_transaction.occurred_at,
      'inside_recorded_possession', v_inside_possession,
      'verification_note', v_note
    )
  );

  return v_transaction;
end;
$function$;

-- Price changes must go through a new quote, never through the generic charge editor.
create function public.protect_toll_plan_price() returns trigger language plpgsql set search_path='' as $$
begin
 if old.charge_type='toll_package' and
    (old.amount,old.total_amount,old.tax_amount,old.charge_type) is distinct from
    (new.amount,new.total_amount,new.tax_amount,new.charge_type) then
   raise exception 'Waive the unpaid toll package and choose another package.';
 end if;
 return new;
end $$;
revoke all on function public.protect_toll_plan_price() from public,anon,authenticated;
create trigger protect_toll_plan_price before update of amount,total_amount,tax_amount,charge_type on public.rental_charge_items
for each row execute function public.protect_toll_plan_price();
notify pgrst,'reload schema';
commit;
