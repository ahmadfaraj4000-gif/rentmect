begin;
create function public.build_rental_balance_statement(p_rental_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  r rentals; c rental_charge_items; recipient text; invoice numeric; paid numeric;
  remaining numeric; due numeric; rows text[]; targets jsonb := '[]';
  tourism numeric; charge_total numeric := 0; balance_charge uuid;
begin
  select * into r from rentals where id=p_rental_id;
  select trim(email) into recipient from profiles where id=r.user_id;
  invoice := rentmect_rental_invoice_total(r.id);
  paid := rentmect_rental_net_paid_amount(r.id);
  due := greatest(0,invoice-paid);
  tourism := least(coalesce(r.service_fee_total,0),coalesce((to_jsonb(r)->>'tourism_surcharge')::numeric,0));
  rows := array[format('Rental period: %s %s through %s %s ET',r.pickup_date,r.pickup_time,r.return_date,r.return_time),
    format('Rental after discounts: $%s',round(r.rental_total,2)),
    format('Rental service fees: $%s',round(coalesce(r.service_fee_total,0)-tourism,2)),
    format('Connecticut tourism surcharge: $%s',round(tourism,2)),
    format('Rental sales tax: $%s',round(coalesce(r.tax_amount,0),2)),
    format('Security deposit on invoice: $%s',round(coalesce(r.security_deposit,0),2))];
  if coalesce(r.cancellation_credit_amount,0)>0 then
    rows:=array_append(rows,format('Cancellation credit: $%s',r.cancellation_credit_amount)); end if;
  rows:=rows || array[format('Rental invoice: $%s',round(invoice,2)),format('Net payments and credits on invoice: $%s',round(paid,2)),
      format('Remaining rental invoice: $%s',round(due,2))];
  if due>0 then
    select id into balance_charge from rental_charge_items where rental_id=r.id and charge_type='rental_amendment'
    and status in ('pending','failed','checkout_open') and rentmect_charge_remaining_amount(rental_charge_items)=due order by created_at desc limit 1;
    targets:=jsonb_build_array(jsonb_build_object('type',case when balance_charge is null then 'rental' else 'charge' end,
      'id',coalesce(balance_charge,r.id),'label','Rental balance','amount',due));
  end if;
  for c in select * from rental_charge_items where rental_id=r.id and not included_in_initial_payment
    and charge_type not in ('rental_amendment','rental_installment') and status in ('pending','failed','checkout_open','paid','waived')
    order by created_at,id loop
    remaining:=rentmect_charge_remaining_amount(c);
    rows:=array_append(rows,format('%s%s — $%s including $%s tax. %s. Remaining $%s.',c.name,
      case when nullif(c.description,'') is null then '' else ' ('||c.description||')' end,c.total_amount,coalesce(c.tax_amount,0),
      case when c.allocated_deposit_cents>0 then format('Deposit applied $%s',round(c.allocated_deposit_cents/100.0,2))
      else initcap(replace(c.status,'_',' ')) end,round(remaining,2)));
    if remaining>0 then
      charge_total:=charge_total+remaining;
      targets:=targets||jsonb_build_array(jsonb_build_object('type','charge','id',c.id,'label',c.name,'amount',remaining));
    end if;
  end loop;
  due:=round(due+charge_total,2);
  rows:=array_append(rows,case when due=0 then 'Paid in full' else format('Total still owed: $%s',due) end);
  return jsonb_build_object('recipient',recipient,'statement',array_to_string(rows,E'\n'),'due',due,'targets',targets);
end $$;
revoke all on function public.build_rental_balance_statement(uuid) from public, anon, authenticated;

create or replace function public.rental_balance_statement(p_rental_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r rentals;
begin
  select * into r from rentals where id=p_rental_id;
  if auth.uid() is null or r.id is null or
     (r.user_id is distinct from auth.uid() and rental_operations_staff_name() is null)
  then raise exception 'Statement unavailable.' using errcode='42501'; end if;
  return build_rental_balance_statement(p_rental_id);
end $$;

create or replace function public.admin_change_additional_charge(
  p_id uuid, p_updated_at timestamptz, p_action text,
  p_name text, p_amount numeric, p_taxable boolean, p_description text
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c rental_charge_items%rowtype;
  tax numeric;
  statement jsonb;
begin
  if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('charge.manage'), false) then
    raise exception 'Charge management permission required.';
  end if;
  perform 1 from rentals where id=(select rental_id from rental_charge_items where id=p_id) for update;
  select * into c from rental_charge_items where id=p_id for update;
  if not found or c.updated_at is distinct from p_updated_at then
    raise exception 'This charge changed. Refresh the rental before continuing.';
  end if;
  if c.included_in_initial_payment or c.charge_type in ('rental_amendment','rental_installment')
     or coalesce(c.source_type,'') not in ('','manual') or c.status not in ('pending','failed')
     or c.paid_at is not null or coalesce(c.payment_amount_cents,0)>0 or c.allocation_managed
     or c.allocated_payment_cents+c.allocated_deposit_cents+c.allocated_waiver_cents>0
     or c.payment_receipt_id is not null or c.flex_payment_receipt_id is not null or c.external_toll_receipt_id is not null
     or c.stripe_payment_intent_id is not null or c.stripe_checkout_session_id is not null
     or c.checkout_creation_token is not null or c.admin_charge_attempted_at is not null then
    raise exception 'Only unpaid manual charges without a collection in progress can be changed.';
  end if;
  -- Serialize a correction with delivery of any email that quotes this charge.
  perform 1 from email_outbox where rental_id=c.rental_id
    and (email_type='renter_balance_statement' or event_key='additional_charge_due:'||p_id)
    and status in ('pending','failed','processing') order by id for update;
  if exists(select 1 from email_outbox where rental_id=c.rental_id and status='processing'
    and (email_type='renter_balance_statement' or event_key='additional_charge_due:'||p_id)) then
    raise exception 'A billing email is being sent. Retry the change after it finishes.';
  end if;
  if p_action='edit' then
    if nullif(trim(p_name),'') is null or length(trim(p_name))>120 or p_amount is null
       or not (p_amount between 0.01 and 99999999.99) or p_amount<>round(p_amount,2) or p_taxable is null then
      raise exception 'Enter a charge name and a positive amount with at most two decimal places.';
    end if;
    tax := case when p_taxable then round(p_amount*0.0635,2) else 0 end;
    update rental_charge_items set name=trim(p_name), description=nullif(trim(p_description),''), amount=p_amount, taxable=p_taxable,
      tax_amount=tax, total_amount=p_amount+tax, updated_at=clock_timestamp() where id=p_id;
    update email_outbox set payload=payload || jsonb_build_object('charge_name',trim(p_name), 'charge_description',coalesce(trim(p_description),''),
      'charge_total',to_char(p_amount+tax,'FM$999,999,990.00')), updated_at=now()
      where event_key='additional_charge_due:'||p_id and status in ('pending','failed');
  elsif p_action='delete' then
    delete from rental_charge_items where id=p_id;
    update email_outbox set status='cancelled',payload='{}'::jsonb,updated_at=now()
      where event_key='additional_charge_due:'||p_id and status in ('pending','failed');
  else
    raise exception 'Unknown additional charge action.';
  end if;
  if exists(select 1 from email_outbox where rental_id=c.rental_id and email_type='renter_balance_statement' and status in ('pending','failed')) then
    statement := build_rental_balance_statement(c.rental_id);
    update email_outbox set payload=payload || jsonb_build_object('statement',statement->>'statement'),
      status=case when (statement->>'due')::numeric<=0 then 'cancelled' else status end, updated_at=now()
      where rental_id=c.rental_id and email_type='renter_balance_statement' and status in ('pending','failed');
  end if;
  insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
    values(c.rental_id,c.user_id,auth.uid(),case p_action when 'edit' then 'additional_charge_edited' else 'additional_charge_deleted' end,
      jsonb_build_object('charge_id',p_id,'previous_name',c.name,'previous_amount',c.amount,'previous_tax',c.tax_amount,
        'name',trim(p_name),'amount',p_amount,'tax',tax));
end $$;
revoke all on function public.admin_change_additional_charge(uuid,timestamptz,text,text,numeric,boolean,text) from public,anon;
grant execute on function public.admin_change_additional_charge(uuid,timestamptz,text,text,numeric,boolean,text) to authenticated;

-- Cached portals omit the description. Preserve it when they submit the original six arguments.
create or replace function public.admin_change_additional_charge(
  p_id uuid, p_updated_at timestamptz, p_action text, p_name text default null,
  p_amount numeric default null, p_taxable boolean default null
) returns void language sql security invoker set search_path=public,pg_temp as $$
  select admin_change_additional_charge(p_id,p_updated_at,p_action,p_name,p_amount,p_taxable,
    (select description from rental_charge_items where id=p_id));
$$;
-- Refresh unsent snapshots for corrections made before this migration.
with revised as materialized (
  select queues.rental_id, public.build_rental_balance_statement(queues.rental_id) as statement
  from (select distinct q.rental_id from public.email_outbox q
    where q.email_type='renter_balance_statement' and q.status in ('pending','failed')
    and exists(select 1 from public.rental_audit_events e where e.rental_id=q.rental_id
      and e.event_type in ('additional_charge_edited','additional_charge_deleted') and e.created_at>=q.created_at)
  ) queues
)
update public.email_outbox q set payload=q.payload || jsonb_build_object('statement',r.statement->>'statement'),
  status=case when (r.statement->>'due')::numeric<=0 then 'cancelled' else q.status end, updated_at=now()
from revised r where q.rental_id=r.rental_id and q.email_type='renter_balance_statement'
  and q.status in ('pending','failed') and q.payload->>'statement' is distinct from r.statement->>'statement';
commit;
