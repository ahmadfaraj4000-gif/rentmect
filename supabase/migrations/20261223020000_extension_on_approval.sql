begin;
set local lock_timeout='3s';
-- Approved same-car requests are billed on the rental. The request is never a
-- second receivable. Keep the old lifecycle for actual replacement vehicles.
alter table public.rental_extension_requests drop constraint rental_extension_request_status_check,
 add constraint rental_extension_request_status_check check(status in
 ('pending','approved','approved_pending_payment','activated','rejected','cancelled'));

create function public.apply_approved_rental_dates(p_id uuid,p_note text)
returns public.rental_extension_requests language plpgsql security definer set search_path=public,pg_temp as $$
declare e rental_extension_requests; r rentals; q jsonb; result jsonb; reason text:='Approved customer extension';
begin
 if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('rental.edit'),false)
 then raise exception 'Rental editing permission is required.'; end if;
 select * into strict e from rental_extension_requests where id=p_id for update;
 select * into strict r from rentals where id=e.rental_id for update;
 if e.request_kind is distinct from 'same_vehicle_extension' or e.user_id is distinct from r.user_id
   or (e.original_return_date,e.original_return_time) is distinct from (r.return_date,r.return_time)
   or e.status not in ('pending','approved_pending_payment') or e.agreed_daily_rate is null
   or e.agreed_markup_percentage is distinct from coalesce(r.under_25_markup_percentage,0)
   then raise exception 'The rental or extension quote changed. Review it again.'; end if;
 if e.payment_status='paid' or coalesce(e.payment_amount_cents,0)<>0 or e.stripe_payment_intent_id is not null
    or e.stripe_checkout_session_id is not null or exists(select from external_payment_receipts
       where rental_id=r.id and status='pending') then raise exception 'Resolve the existing payment attempt first.'; end if;
 if rentmect_insurance_packet_complete(r.id,e.id,true) is not true then
   raise exception 'Approve the complete extension insurance packet first.'; end if;
 perform pg_advisory_xact_lock(hashtext(r.vehicle_id::text));
 if e.status='approved_pending_payment' then
   perform release_extension_calendar_hold(e.id);
 end if;
 -- Resolve only this request inside the transaction so the ordinary admin
 -- extension checks still catch another request, booking, checkout or block.
 update rental_extension_requests set status='approved',payment_status='not_due',payment_due_at=null,
   decided_at=coalesce(decided_at,now()),decided_by=coalesce(decided_by,auth.uid()),
   admin_note=coalesce(nullif(trim(p_note),''),admin_note),updated_at=now() where id=e.id;
 perform set_config('rentmect.approval_request',e.id::text,true);
 q:=admin_preview_rental_extension(r.id,e.requested_return_date,e.requested_return_time,e.agreed_daily_rate,reason);
 if e.status='approved_pending_payment' and e.extension_total_amount is distinct from (q->>'extension_total')::numeric
 then raise exception 'The approved price changed.'; end if;
 result:=admin_apply_rental_extension(r.id,e.requested_return_date,e.requested_return_time,e.agreed_daily_rate,reason,e.id,q->>'revision');
 perform set_config('rentmect.approval_request','',true);
 if (result->>'idempotent_replay')::boolean then raise exception 'Extension reference already used.'; end if;
 update rental_extension_requests set extension_days=(q->>'extension_days')::int,
  extension_rental_amount=(q->>'rental_amount')::numeric,extension_tax_amount=(q->>'tax_amount')::numeric,
  extension_total_amount=(q->>'extension_total')::numeric where id=e.id returning * into e;
 insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
 values(r.id,r.user_id,auth.uid(),'rental_extension_approved',jsonb_build_object('extension_request_id',e.id,
   'return_date',e.requested_return_date,'return_time',e.requested_return_time,'extension_total_amount',e.extension_total_amount));
 return e;
end $$;
revoke all on function public.apply_approved_rental_dates(uuid,text) from public,anon,authenticated,service_role;

create function public.approved_period_amounts(eid uuid,rid uuid,base numeric,vat numeric)
returns table(price numeric,sales_tax numeric) language plpgsql stable security definer set search_path=public,pg_temp as $$
declare original jsonb; accepted jsonb;
begin
 select c.original_quote,c.accepted_quote into original,accepted
 from trip_coupon_reservations c join rental_extension_requests e on e.id=c.request_id
 where e.id=eid and e.rental_id=rid and not c.released;
 if not found then return query select base,vat; return; end if;
 if (original->>'extension_rental_amount')::numeric is distinct from base
 or (original->>'extension_tax_amount')::numeric is distinct from vat then raise exception 'The accepted coupon quote changed.'; end if;
 return query select (accepted->>'extension_rental_amount')::numeric,(accepted->>'extension_tax_amount')::numeric;
end $$;
revoke all on function public.approved_period_amounts(uuid,uuid,numeric,numeric) from public,anon,authenticated,service_role;

do $patch$
declare d text; needle text;
begin
 -- Preserve a customer's accepted coupon on both previews and on the
 -- actual pricing period. A changed base price requires a new quote.
 d:=pg_get_functiondef('public.admin_preview_extension_rate(uuid,numeric)'::regprocedure);
 needle:='  if e.request_kind=''switch_car_continuation'' then';
 if strpos(d,needle)=0 then raise exception 'Unexpected rate preview'; end if;
 execute replace(d,needle,$body$
  if e.request_kind='same_vehicle_extension' then
   select x.price,x.sales_tax into amount,tax from public.approved_period_amounts(e.id,r.id,amount,tax) x;
  end if;
$body$||needle);
 d:=pg_get_functiondef('public.admin_preview_rental_extension(uuid,date,text,numeric,text)'::regprocedure);
 needle:='  a:=public.get_rental_account(r.id);';
 if strpos(d,needle)=0 then raise exception 'Unexpected period preview'; end if;
 execute replace(d,needle,$body$
  if nullif(current_setting('rentmect.approval_request',true),'') is not null then
   select x.price,x.sales_tax into amount,tax from public.approved_period_amounts(
    current_setting('rentmect.approval_request')::uuid,r.id,amount,tax) x;
  end if;
$body$||needle);
 d:=pg_get_functiondef('public.decide_admin_rental_extension(uuid,boolean,text)'::regprocedure);
 needle:='  perform pg_advisory_xact_lock(hashtext(v_rental.vehicle_id::text));';
 if strpos(d,needle)=0 or strpos(d,'if not p_approve then')=0 then raise exception 'Unexpected decision function'; end if;
 execute replace(d,needle,$body$
  if p_approve is true and v_request.request_kind='same_vehicle_extension' then
    return public.apply_approved_rental_dates(v_request.id,p_admin_note);
  end if;
$body$||needle);
 -- A revision may undo just the latest approved period even when the former
 -- due time passed while staff reviewed the request.
 d:=pg_get_functiondef('public.admin_preview_rental_extension_revision(uuid,date,text,numeric,text)'::regprocedure);
 needle:='if ends<p.starts_at or ends<=now() then';
 if strpos(d,needle)=0 then raise exception 'Unexpected revision guard'; end if;
 execute replace(d,needle,$body$if ends<p.starts_at or (ends<=now() and not (
    ends=p.starts_at and current_setting('rentmect.undo_approval',true) is not distinct from p.admin_extension_id::text
    and exists(select from rental_extension_requests where id=p.admin_extension_id and rental_id=r.id and status='approved')
 )) then$body$);
 d:=pg_get_functiondef('public.cancel_admin_approved_extension(uuid)'::regprocedure);
 needle:='  update public.rental_extension_requests';
 if strpos(d,needle)=0 then raise exception 'Unexpected cancellation function'; end if;
 execute replace(d,needle,$body$
  select * into strict v_request from rental_extension_requests where id=p_extension_request_id for update;
  if v_request.status='approved' then
   declare q jsonb; r rentals; reason text:='Cancel approved customer extension';
   begin
    select * into strict r from rentals where id=v_request.rental_id for update;
    if r.user_id is distinct from v_request.user_id or
       (r.return_date,r.return_time) is distinct from (v_request.requested_return_date,v_request.requested_return_time)
       or exists(select from external_payment_receipts where rental_id=r.id and status='pending')
       or rentmect_rental_invoice_total(r.id)-rentmect_rental_net_paid_amount(r.id)<v_request.extension_total_amount
    then raise exception 'The return or balance changed. Review the rental before revising it.'; end if;
    perform set_config('rentmect.undo_approval',v_request.id::text,true);
    q:=admin_preview_rental_extension_revision(r.id,v_request.original_return_date,v_request.original_return_time,
       v_request.agreed_daily_rate,reason);
    if (q->>'extension_id')::uuid is distinct from v_request.id or (q->>'extension_days')::int<>0
       or (q->>'total_delta')::numeric is distinct from -v_request.extension_total_amount
    then raise exception 'Only the latest unchanged extension can be cancelled.'; end if;
    perform admin_apply_rental_extension_revision(r.id,v_request.original_return_date,v_request.original_return_time,
       v_request.agreed_daily_rate,reason,gen_random_uuid(),q->>'revision');
    perform set_config('rentmect.undo_approval','',true);
    update rental_extension_requests set status='cancelled',updated_at=now() where id=v_request.id returning * into v_request;
    return v_request;
   end;
  end if;
$body$||needle);
end $patch$;
commit;
