begin;
set local lock_timeout='3s';

-- Bind the admin's selection to the existing checkout-aware discount action.
create table public.manual_discount_change_requests (
  request_id uuid primary key,
  rental_id uuid not null references public.rentals(id) on delete cascade,
  actor_id uuid not null,
  expected_discount numeric not null,
  undo_entry_id uuid references public.rental_amendments(id) on delete cascade,
  reason text not null,
  created_at timestamptz not null default now()
);
alter table public.manual_discount_change_requests enable row level security;
revoke all on public.manual_discount_change_requests from public,anon,authenticated;

create function public.rentmect_current_discount_entries(p_rental_id uuid)
returns table(entry_id uuid, amount numeric, reason text, applied_at timestamptz, adjusted_balance boolean)
language sql stable security definer set search_path=public as $$
  with changes as (
    select m.id, m.reason, m.created_at,
      coalesce((m.new_values->>'manual_discount_amount')::numeric,0) as new_amount,
      coalesce((m.old_values->>'manual_discount_amount')::numeric,0) as old_amount,
      m.new_values->>'reverses_discount_id' as reversed_id
    from rental_amendments m
    where m.rental_id=p_rental_id and exists (
      select 1 from rental_audit_events e where e.rental_id=m.rental_id
      and e.event_type in ('admin_manual_discount_applied','admin_manual_discount_removed')
      and e.event_payload->>'amendment_id'=m.id::text
    )
  ), entries as (
    -- An older unitemized reduction established a new aggregate balance.
    -- Preserve it as one labeled entry; later additions are individually attributable.
    select c.*, case when new_amount<old_amount then new_amount else new_amount-old_amount end as amount
    from changes c where c.reversed_id is null and not exists (
      select 1 from changes later where later.reversed_id=c.id::text
        or (later.new_amount<later.old_amount and later.reversed_id is null
            and (later.created_at,later.id)>(c.created_at,c.id))
    )
  )
  select id,amount,reason,created_at,new_amount<old_amount from entries where amount>0 order by created_at desc,id desc;
$$;
revoke all on function public.rentmect_current_discount_entries(uuid) from public,anon,authenticated;
create function public.admin_current_discount_entries(p_rental_id uuid)
returns table(entry_id uuid, amount numeric, reason text, applied_at timestamptz, adjusted_balance boolean)
language plpgsql stable security definer set search_path=public as $$
begin
  if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('rental.discount'),false) then
    raise exception 'Rental discount permission required.';
  end if;
  return query select * from rentmect_current_discount_entries(p_rental_id);
end $$;

create function public.admin_prepare_discount_change(p_rental_id uuid,p_request_id uuid,
  p_expected_discount numeric,p_undo_entry_id uuid,p_reason text)
returns void language plpgsql security definer set search_path=public as $$
declare current_amount numeric; selected numeric; prior manual_discount_change_requests%rowtype;
begin
  if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('rental.discount'),false) then
    raise exception 'Rental discount permission required.';
  end if;
  if nullif(trim(p_reason),'') is null then raise exception 'Enter a fresh internal reason.'; end if;
  select coalesce(manual_discount_amount,0) into strict current_amount from rentals where id=p_rental_id for update;
  select * into prior from manual_discount_change_requests where request_id=p_request_id;
  if found then
    if (prior.rental_id,prior.actor_id,prior.expected_discount,prior.undo_entry_id,prior.reason)
       is distinct from (p_rental_id,auth.uid(),p_expected_discount,p_undo_entry_id,trim(p_reason)) then
      raise exception 'This request was already used for another discount action.';
    end if;
    if exists(select 1 from rental_amendments where idempotency_key=p_request_id) then return; end if;
  end if;
  if p_expected_discount is distinct from current_amount then
    raise exception 'The discount changed. Reopen Add Discount and review the updated entries.';
  end if;
  if p_undo_entry_id is not null then
    select amount into selected from admin_current_discount_entries(p_rental_id) where entry_id=p_undo_entry_id;
    if selected is null or selected>current_amount then raise exception 'This discount is no longer available to undo.'; end if;
  end if;
  insert into manual_discount_change_requests(request_id,rental_id,actor_id,expected_discount,undo_entry_id,reason)
    values(p_request_id,p_rental_id,auth.uid(),current_amount,p_undo_entry_id,trim(p_reason))
    on conflict(request_id) do nothing;
end $$;

-- The existing apply function already holds the rental lock when it writes the amendment.
-- Recheck the exact change here so simultaneous saves cannot undo the same entry twice.
create function public.bind_manual_discount_change() returns trigger
language plpgsql security definer set search_path=public as $$
declare req manual_discount_change_requests%rowtype; amount numeric;
begin
  select * into req from manual_discount_change_requests where request_id=new.idempotency_key;
  if not found then return new; end if;
  if not (new.new_values ? 'discount_request') or new.rental_id<>req.rental_id
    or new.actor_id is distinct from req.actor_id or new.reason is distinct from req.reason
    or coalesce((new.old_values->>'manual_discount_amount')::numeric,0)<>req.expected_discount then
    raise exception 'Discount details changed. Reopen Add Discount and review the updated entries.';
  end if;
  if req.undo_entry_id is not null then
    select e.amount into amount from rentmect_current_discount_entries(req.rental_id) e where e.entry_id=req.undo_entry_id;
    if amount is null or (new.new_values->>'manual_discount_amount')::numeric is distinct from req.expected_discount-amount then
      raise exception 'This discount changed or was already undone. Reopen Add Discount.';
    end if;
    new.new_values:=new.new_values||jsonb_build_object('reverses_discount_id',req.undo_entry_id);
  end if;
  return new;
end $$;
create trigger bind_manual_discount_change before insert on public.rental_amendments
for each row when (new.idempotency_key is not null) execute function public.bind_manual_discount_change();
create unique index rental_discount_reversal_once on public.rental_amendments ((new_values->>'reverses_discount_id'))
where new_values ? 'reverses_discount_id';

revoke all on function public.bind_manual_discount_change() from public,anon,authenticated;
revoke all on function public.admin_current_discount_entries(uuid),public.admin_prepare_discount_change(uuid,uuid,numeric,uuid,text) from public,anon;
grant execute on function public.admin_current_discount_entries(uuid),public.admin_prepare_discount_change(uuid,uuid,numeric,uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
