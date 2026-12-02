begin;
create or replace function public.rentmect_current_discount_entries(p_rental_id uuid)
returns table(entry_id uuid, amount numeric, reason text, applied_at timestamptz, adjusted_balance boolean)
language sql stable security definer set search_path=public as $$
  with snapshots as (
    select m.id, m.reason, m.created_at,
      (m.new_values->>'manual_discount_amount')::numeric as new_amount,
      (m.old_values->>'manual_discount_amount')::numeric as recorded_old_amount,
      m.new_values->>'reverses_discount_id' as reversed_id,
      exists (
        select 1 from rental_audit_events e where e.rental_id=m.rental_id
          and e.event_type in ('admin_manual_discount_applied','admin_manual_discount_removed')
          and e.event_payload->>'amendment_id'=m.id::text
      ) as manual
    from rental_amendments m where m.rental_id=p_rental_id and m.new_values->>'manual_discount_amount' is not null
  ), amounts as (
    select s.*, coalesce(recorded_old_amount,lag(new_amount) over(order by created_at,id),0) as old_amount
    from snapshots s
  ), changes as (
    -- A historical repricing can recalculate the discount itself. Its saved
    -- aggregate is the new baseline, and subsequent manual additions remain separate.
    select a.*, reversed_id is null and (not manual or new_amount<old_amount) as resets_balance
    from amounts a where new_amount<>old_amount
  )
  select c.id,case when c.resets_balance then c.new_amount else c.new_amount-c.old_amount end,
    c.reason,c.created_at,c.resets_balance
  from changes c where c.reversed_id is null and c.new_amount>0 and not exists (
    select 1 from changes later where later.reversed_id=c.id::text
      or (later.resets_balance and (later.created_at,later.id)>(c.created_at,c.id))
  ) order by c.created_at desc,c.id desc;
$$;
commit;
