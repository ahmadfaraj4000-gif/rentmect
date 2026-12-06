begin;
create or replace function public.admin_change_additional_charge(
  p_id uuid, p_updated_at timestamptz, p_action text,
  p_name text default null, p_amount numeric default null, p_taxable boolean default null
) returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  c rental_charge_items%rowtype;
  tax numeric;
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
  if p_action='edit' then
    if nullif(trim(p_name),'') is null or length(trim(p_name))>120 or p_amount is null
       or not (p_amount between 0.01 and 99999999.99) or p_amount<>round(p_amount,2) or p_taxable is null then
      raise exception 'Enter a charge name and a positive amount with at most two decimal places.';
    end if;
    tax := case when p_taxable then round(p_amount*0.0635,2) else 0 end;
    update rental_charge_items set name=trim(p_name), amount=p_amount, taxable=p_taxable,
      tax_amount=tax, total_amount=p_amount+tax, updated_at=clock_timestamp() where id=p_id;
    update email_outbox set payload=payload || jsonb_build_object('charge_name',trim(p_name),
      'charge_total',to_char(p_amount+tax,'FM$999,999,990.00')), updated_at=now()
      where event_key='additional_charge_due:'||p_id and status in ('pending','failed');
  elsif p_action='delete' then
    delete from rental_charge_items where id=p_id;
    update email_outbox set status='cancelled',updated_at=now()
      where event_key='additional_charge_due:'||p_id and status in ('pending','failed');
  else
    raise exception 'Unknown additional charge action.';
  end if;
  insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
    values(c.rental_id,c.user_id,auth.uid(),case p_action when 'edit' then 'additional_charge_edited' else 'additional_charge_deleted' end,
      jsonb_build_object('charge_id',p_id,'previous_name',c.name,'previous_amount',c.amount,'previous_tax',c.tax_amount,
        'name',trim(p_name),'amount',p_amount,'tax',tax));
end $$;
revoke all on function public.admin_change_additional_charge(uuid,timestamptz,text,text,numeric,boolean) from public,anon;
grant execute on function public.admin_change_additional_charge(uuid,timestamptz,text,text,numeric,boolean) to authenticated;
commit;
