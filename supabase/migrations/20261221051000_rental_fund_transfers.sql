begin;
set local lock_timeout='4s';
set local search_path=public;
create table rental_fund_transfers(
 id uuid primary key, source uuid references rentals, target uuid references rentals,
 actor uuid not null, reason text not null, deposit numeric not null, rent numeric not null,
 quote jsonb not null, created_at timestamptz default now(), check(source<>target),
 check(deposit>=0 and rent>=0 and deposit+rent>0));
create unique index one_deposit_transfer on rental_fund_transfers(source) where deposit>0;
create unique index one_rent_transfer on rental_fund_transfers(source) where rent>0;

create index rental_transfer_target on rental_fund_transfers(target);
alter table rental_fund_transfers enable row level security;
revoke all on rental_fund_transfers from public,anon,authenticated,service_role;
grant select on rental_fund_transfers to service_role;

-- Existing net paid already accounts for deposit_carried_amount. Add only rent on arrival.
-- Offset the invoice and paid amount together on departure to avoid reopening a balance.
-- Preserve existing function OIDs and grants, including references in database views.
do $$ begin
 execute replace(pg_get_functiondef('rentmect_rental_net_paid_amount(uuid)'::regprocedure),'FUNCTION public.rentmect_rental_net_paid_amount(', 'FUNCTION public.pre_transfer_paid(');
 execute replace(pg_get_functiondef('rentmect_rental_invoice_total(uuid)'::regprocedure),'FUNCTION public.rentmect_rental_invoice_total(', 'FUNCTION public.pre_transfer_invoice(');
end $$;
revoke all on function pre_transfer_paid(uuid),pre_transfer_invoice(uuid) from public,anon,authenticated,service_role;
create or replace function rentmect_rental_net_paid_amount(p_rental_id uuid) returns numeric language sql stable security definer set search_path=public as $$
 select pre_transfer_paid(p_rental_id)+coalesce(sum(case when target=p_rental_id then rent else -rent-deposit end),0)
 from rental_fund_transfers where p_rental_id in(source,target)
$$;
create or replace function rentmect_rental_invoice_total(p_rental_id uuid) returns numeric language sql stable security definer set search_path=public as $$
 select pre_transfer_invoice(p_rental_id)-coalesce(sum(deposit+rent),0) from rental_fund_transfers where source=p_rental_id
$$;

create function admin_preview_rental_transfer(src uuid,dst uuid) returns jsonb language plpgsql security definer set search_path=public as $$
declare s rentals; d rentals; held numeric; unused numeric; parts jsonb; blocked text; funds jsonb; bad boolean; cutoff timestamptz; captures jsonb;
begin
 if auth.role() is distinct from 'service_role' and not coalesce(is_admin() and rentmect_has_permission('payment.collect') and rentmect_has_permission('deposit.resolve')
  and rentmect_has_permission('payment.refund'),false) then raise exception 'Transfer permission required.'; end if;
 select * into strict s from rentals where id=src;
 select * into strict d from rentals where id=dst;
 select max(assigned_until) into cutoff from rental_vehicle_assignments where rental_id=src;
 select coalesce(sum(amount_held),0),jsonb_agg(jsonb_build_object('id',a.id,'method',payment_provider,'amount',amount_held,
 'receipt',flex_payment_receipt_id,'label',coalesce((select request->>'paymentMethod' from external_payment_receipts where id=a.flex_payment_receipt_id),'External')) order by a.created_at,a.id),
 bool_or(a.status not in ('held','refund_due_inspection') or amount_applied+amount_released+external_receipt_refunded_amount>0
  or (payment_provider='stripe' and nullif(stripe_payment_intent_id,'') is null) or payment_provider not in ('local','stripe'))
 into held,funds,bad from rental_deposit_allocations a where holder_rental_id=src;
 if src=dst or s.user_id is null or s.user_id is distinct from d.user_id then blocked:='Different customer. Select a reservation for the original renter.';
 elsif s.merchant_id is distinct from d.merchant_id or coalesce(lower(s.payment_currency),'usd')<>coalesce(lower(d.payment_currency),'usd') or coalesce(lower(s.payment_currency),'usd')<>'usd' then blocked:='Merchant and currency must match.';
 elsif s.status<>'completed' or s.inspection_completed_at is null or cutoff is null then blocked:='Complete the return and inspection first.';
 elsif d.status not in ('documents_needed','ready_for_pickup','approved','document_review','pending') or d.cancelled_at is not null then blocked:='Reservation is no longer eligible.';
 elsif d.deposit_transferred_to_rental_id is not null or d.damage_deposit_hold or d.manual_deposit_hold or d.deposit_status in ('released','release_pending','transferred') or d.deposit_release_attempted_at is not null
 or (s.deposit_transferred_to_rental_id is not null and s.deposit_transferred_to_rental_id<>dst)
 or exists(select from rental_fund_transfers where source=src and target<>dst)
 then blocked:='Review the existing deposit or transfer first.';
 elsif d.deposit_held_amount>0 and d.deposit_held_amount is distinct from (select sum(amount_held) from rental_deposit_allocations where holder_rental_id=dst) then blocked:='Reconcile the destination deposit first.';
 elsif s.damage_deposit_hold or s.manual_deposit_hold or s.deposit_review_approved_at is not null or s.deposit_review_follow_up_at is not null or s.deposit_release_attempted_at is not null or s.deposit_status in ('release_pending','released') then blocked:='Review the deposit hold or release first.';
 elsif bad or held<>s.deposit_held_amount then blocked:='Deposit unavailable. Check the original payment or expired authorization.';
 elsif exists(select from booking_payment_requests where rental_id in(src,dst) and created_at>now()-interval '24 hours')
 or (d.stripe_checkout_session_id is not null and d.payment_status<>'paid') or d.checkout_creation_token is not null
 or exists(select from rental_extension_requests where rental_id in(src,dst) and status in ('pending','approved_pending_payment'))
 or exists(select from deposit_review_settlements where rental_id in(src,dst))
 or exists(select from vehicle_reports where rental_id=src and deposit_hold_active) or exists(select from external_payment_receipts where rental_id in(src,dst) and status='pending')
 or exists(select from rental_payment_refunds where rental_id in(src,dst) and status in ('processing','pending'))
 or exists(select from rental_charge_items where rental_id in(src,dst) and status in ('pending','checkout_open','failed') and (rental_id=src or status='checkout_open' or stripe_checkout_session_id is not null or checkout_creation_token is not null or admin_charge_attempted_at is not null or stripe_payment_intent_id is not null or charge_type='rental_installment')) then blocked:='Resolve open checkout, charges or refunds before transferring.';
 end if;
 if blocked is null and exists(select from rental_deposit_allocations where holder_rental_id=dst and status<>'held') then blocked:='Destination deposit needs review.'; end if;
 parts:=rentmect_payment_due_parts(dst);
 select coalesce(sum(round(rental_amount*f,2)+round(tax_amount*f,2)),0) into unused
 from jsonb_populate_recordset(null::rental_pricing_periods,rentmect_pricing_snapshot(src)) p
 cross join lateral (select 1-rentmect_pricing_fraction(p.starts_at,p.ends_at,cutoff) f) t;
 unused:=greatest(0,unused-greatest(0,pre_transfer_invoice(src)-pre_transfer_paid(src)));
 if exists(select from rental_fund_transfers where source=src and rent>0) then unused:=0; end if;
 -- Include all captured Stripe rental receipts and deposit allocations in the locked snapshot.
 select coalesce(jsonb_agg(jsonb_build_object('intent',intent,'cents',amount) order by intent),'[]') into captures
 from (select intent,max(cents) amount from (
   select stripe_payment_intent_id intent,round(sum(amount_held)*100) cents from rental_deposit_allocations
    where holder_rental_id=src and payment_provider='stripe' group by stripe_payment_intent_id
   union all select stripe_payment_intent_id,amount_cents from external_payment_receipts
    where rental_id=src and funding_kind='stripe' and status='posted'
   union all select stripe_payment_intent_id,coalesce(payment_amount_cents,round(total_amount*100)) from rental_charge_items
    where rental_id=src and charge_type='rental_amendment' and status='paid' and payment_provider='stripe'
   union all select s.stripe_payment_intent_id,s.payment_amount_cents where s.paid_at is not null and s.payment_provider='stripe'
 ) x group by intent) y;
 return jsonb_build_object('captures',captures,'owner',s.user_id,'cutoff',extract(epoch from cutoff),'toVehicle',d.vehicle_id,'fromVehicle',s.vehicle_id,
 'additional',coalesce((select sum(rentmect_charge_remaining_amount(c)) from rental_charge_items c where c.rental_id=dst and c.charge_type not in ('rental_amendment','rental_installment') and not c.included_in_initial_payment and c.status in ('pending','failed')),0),
 'targetHeld',coalesce(d.deposit_held_amount,0),'required',d.security_deposit,'source',src,'target',dst,'blocked',blocked,'held',held,'funds',coalesce(funds,'[]'),
 'unused',unused,'rentDue',(parts->>'rentalDueCents')::numeric/100,'depositDue',(parts->>'depositDueCents')::numeric/100,
 'depositAvailable',case when s.deposit_transferred_to_rental_id is null and d.deposit_source_rental_id is null and s.deposit_status='held' then held else 0 end);
end $$;

create function admin_apply_rental_transfer(src uuid,dst uuid,move_deposit boolean,move_rent boolean,why text,k uuid,expected jsonb,staff uuid)
returns uuid language plpgsql security definer set search_path=public as $$
declare q jsonb; a rental_deposit_allocations; dep numeric:=0; credit numeric:=0; remaining numeric; piece numeric; old rental_fund_transfers;
begin
 perform require_external_payment_actor(staff,'payment.collect');
 perform require_external_payment_actor(staff,'deposit.resolve');
 perform require_external_payment_actor(staff,'payment.refund');
 if move_rent is null or move_deposit is null or length(why)>240 then raise exception 'Invalid transfer details.'; end if;
 perform 1 from rentals where id in(src,dst) order by id for update;
 perform 1 from rental_deposit_allocations where holder_rental_id in(src,dst) order by id for update;
 perform 1 from rental_charge_items where rental_id in(src,dst) and status in ('pending','checkout_open','failed') order by id for update;
 q:=admin_preview_rental_transfer(src,dst);
 select * into old from rental_fund_transfers where id=k;
 if found then
  if old.actor=staff and old.source=src and old.target=dst and old.quote=expected and old.reason=why and (old.deposit>0)=move_deposit and (old.rent>0)=move_rent then return k; end if;
  raise exception 'Transfer request changed.';
 end if;
 if q->>'blocked' is not null then raise exception '%',q->>'blocked'; end if;
 if q is distinct from expected then raise exception 'Balance changed. Refresh and review again.'; end if;
 if move_deposit then dep:=least((q->>'depositAvailable')::numeric,(q->>'depositDue')::numeric); end if;
 if move_rent then credit:=least((q->>'unused')::numeric,(q->>'rentDue')::numeric); end if;
 if dep+credit<=0 or (move_rent and credit=0) or (move_deposit and dep=0) or nullif(trim(why),'') is null then raise exception 'No eligible transfer or missing reason.'; end if;
 insert into rental_fund_transfers(id,source,target,actor,reason,deposit,rent,quote) values(k,src,dst,staff,why,dep,credit,q);
 remaining:=dep;
 if dep>0 then
  for a in select * from rental_deposit_allocations where holder_rental_id=src order by created_at,id loop
   piece:=least(remaining,a.amount_held);
   if piece=a.amount_held then
    update rental_deposit_allocations set holder_rental_id=dst,updated_at=now() where id=a.id;
   else
    update rental_deposit_allocations set amount_held=amount_held-piece,status='refund_due_inspection',updated_at=now() where id=a.id;
    if piece>0 then
     perform set_config('rentmect.external_payment_write','on',true);
     insert into rental_deposit_allocations(holder_rental_id,source_rental_id,source_kind,payment_provider,stripe_payment_intent_id,amount_held,flex_payment_receipt_id)
     values(dst,a.source_rental_id,a.source_kind,a.payment_provider,a.stripe_payment_intent_id,piece,a.flex_payment_receipt_id);
     perform set_config('rentmect.external_payment_write','off',true);
    end if;
   end if;
   remaining:=remaining-piece;
  end loop;
  if remaining<>0 then raise exception 'Allocation mismatch'; end if;
  update rentals set deposit_held_amount=deposit_held_amount-dep,deposit_status=case when deposit_held_amount=dep then 'transferred' else 'adjustment_refund_due' end,
   deposit_decrease_refund_due=deposit_held_amount-dep,deposit_transferred_to_rental_id=dst where id=src;
  update rentals set deposit_source_rental_id=src,deposit_carried_amount=dep,deposit_held_amount=coalesce(deposit_held_amount,0)+dep,
   deposit_status=case when dep=(q->>'depositDue')::numeric then 'held' else 'pending' end where id=dst;
 end if;
 perform sync_rental_remaining_balance(dst,staff);
 if dep>0 and not exists(select 1 from rentals where id=dst and deposit_held_amount=(q->>'targetHeld')::numeric+dep
   and (deposit_held_amount<security_deposit or deposit_status='held')) then raise exception 'Deposit reconciliation failed.'; end if;
 if (rentmect_payment_due_parts(dst)->>'bookingDueCents')::numeric<>round(((q->>'rentDue')::numeric+(q->>'depositDue')::numeric-dep-credit)*100)
 then raise exception 'Payment reconciliation failed.'; end if;
 perform sync_deposit_action_task(src);
 insert into rental_audit_events(rental_id,actor_id,event_type,event_payload)
 select rid,staff,'rental_funds_transferred',jsonb_build_object('source',src,'target',dst,'deposit',dep,'rent',credit,'reason',why,'transferId',k)
 from unnest(array[src,dst]) as ids(rid);
 return k;
end $$;

create function admin_rental_transfer_workspace(rid uuid) returns jsonb language plpgsql security definer set search_path=public as $$
declare r rentals; options jsonb;
begin
 if not coalesce(is_admin() and rentmect_has_permission('payment.collect') and rentmect_has_permission('deposit.resolve')
   and rentmect_has_permission('payment.refund'),false) then raise exception 'Transfer permission required.'; end if;
 select * into strict r from rentals where id=rid;
 if r.status='completed' then
  select jsonb_agg(jsonb_build_object('id',d.id,'customer',coalesce(nullif(trim(p.full_name),''),d.customer_name_snapshot,'Verified customer'),'name',v.name,'dates',d.pickup_date||' – '||d.return_date,
    'quote',admin_preview_rental_transfer(rid,d.id)) order by d.pickup_date,d.id) into options
  from rentals d join profiles p on p.id=d.user_id join vehicles v on v.id=d.vehicle_id where d.user_id=r.user_id and d.id<>rid
    and d.status in ('documents_needed','ready_for_pickup','approved','document_review','pending') and d.cancelled_at is null
    and d.merchant_id is not distinct from r.merchant_id and d.return_date>=r.pickup_date;
 end if;
 return jsonb_build_object('targets',coalesce(options,'[]'),'history',coalesce((
  select jsonb_agg(jsonb_build_object('id',t.id,'incoming',t.target=rid,'vehicle',v.name,'reason',reason,'rent',rent,
    'deposit',deposit,'at',t.created_at,'other',b.id,'status',b.status,'review',rentmect_needs_deposit_review(b),
    'unapplied',case when t.rent>0 then (quote->>'unused')::numeric-t.rent else 0 end) order by t.created_at)
  from rental_fund_transfers t join rentals b on b.id=case when t.source=rid then t.target else t.source end
  join vehicles v on v.id=b.vehicle_id where rid in(t.source,t.target)),'[]'));
end $$;

-- Reserve transferred value against later refunds. Deposit returns remain allocation-based.
create function protect_transferred_rent() returns trigger language plpgsql security definer set search_path=public as $$
declare amount_out numeric; original numeric;
begin
 if tg_table_name='rental_payment_refunds' then
  if new.source_type='security_deposit' or new.status not in ('processing','pending') then return new; end if;
  amount_out:=new.amount;
 else
  if new.action_type<>'refund' then return new; end if;
  amount_out:=new.amount;
 end if;
 perform 1 from rentals where id=new.rental_id and status='completed' for update;
 if exists(select from rental_fund_transfers where source=new.rental_id and rent>0) then
  select pre_transfer_paid(r.id)-r.security_deposit-coalesce((select sum(rent) from rental_fund_transfers where source=r.id),0)
  into original from rentals r where r.id=new.rental_id;
  if original<amount_out then raise exception 'This refund would return funds already transferred to another rental.'; end if;
 end if;
 return new;
end $$;
create trigger protect_transferred_card before insert on rental_payment_refunds for each row execute function protect_transferred_rent();
create trigger protect_transferred_external before insert on rental_external_payment_actions for each row execute function protect_transferred_rent();

revoke all on function admin_preview_rental_transfer(uuid,uuid),admin_apply_rental_transfer(uuid,uuid,boolean,boolean,text,uuid,jsonb,uuid),
 admin_rental_transfer_workspace(uuid),protect_transferred_rent() from public,anon,authenticated,service_role;
grant execute on function admin_rental_transfer_workspace(uuid) to authenticated;
grant execute on function admin_preview_rental_transfer(uuid,uuid),admin_apply_rental_transfer(uuid,uuid,boolean,boolean,text,uuid,jsonb,uuid) to service_role;
notify pgrst,'reload schema';
commit;
