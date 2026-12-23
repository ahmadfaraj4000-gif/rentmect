begin;
set local lock_timeout='3s';
set local search_path=public;

-- Keep the installed agreement list and tax calculation. Only a confirmed
-- staff request can bypass the grace check for this one rental.
do $patch$
declare
 d text:=pg_get_functiondef('public.guard_new_agreement_late_charge()'::regprocedure);
 old_check text:=$old$raise exception 'The two-hour return grace period had not elapsed.';$old$;
begin
 if strpos(d,old_check)=0 then raise exception 'Unexpected late charge guard'; end if;
 execute replace(d,old_check,$new$
    if not coalesce(new.created_by=auth.uid() and public.is_admin()
        and public.rentmect_has_permission('charge.manage')
        and current_setting('rentmect.manual_grace_approval',true)=new.rental_id::text,false) then
      raise exception using errcode='P6501',
        message='The two-hour grace period requires an administrator override for this charge.',
        detail='Scheduled return: '||to_char((cutoff - interval '2 hours') at time zone 'America/New_York','Mon DD, YYYY FMHH12:MI AM')||' Eastern.';
    end if;
 $new$);
end $patch$;

create function public.admin_override_return_grace(p_rental_id uuid,p_name text,p_charge_type text,
 p_amount numeric,p_taxable boolean,p_description text) returns public.rental_charge_items
language plpgsql security definer set search_path=public as $$
declare item public.rental_charge_items;
begin
 if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('charge.manage'),false) then
   raise exception 'You need permission to manage rental charges to override the grace period.';
 end if;
 if p_charge_type is null or p_charge_type not in ('late_fee','late_rental_day') then
   raise exception 'Only a late return charge can override the grace period.';
 end if;
 perform set_config('rentmect.manual_grace_approval',p_rental_id::text,true);
 item:=public.admin_add_rental_charge(p_rental_id,p_name,p_charge_type,p_amount,p_taxable,p_description);
 perform set_config('rentmect.manual_grace_approval','',true);
 insert into public.rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
 values(p_rental_id,item.user_id,auth.uid(),'admin_return_grace_override',
   jsonb_build_object('charge_id',item.id,'charge_type',item.charge_type,'amount',item.amount));
 return item;
end $$;
revoke all on function public.admin_override_return_grace(uuid,text,text,numeric,boolean,text) from public,anon;
grant execute on function public.admin_override_return_grace(uuid,text,text,numeric,boolean,text) to authenticated;

-- The same reader protects public searches and locked booking writes.
-- Evaluate elapsed time independently of the requested booking window.
do $patch$
declare d text:=pg_get_functiondef('public.rentmect_vehicle_conflicts(uuid,timestamptz,timestamptz,uuid,uuid)'::regprocedure);
 a int:=strpos(d,'  select ''return_grace'',r.id');
 b int:=strpos(d,'  select ''reservation'',a.rental_id');
begin
 if a=0 or b<=a then raise exception 'Unexpected conflict reader'; end if;
 execute left(d,a-1)||$body$
  select case when now()>=t.cutoff then 'physical_return' else 'return_grace' end,r.id,
    t.due,case when now()<t.cutoff then t.cutoff end,
    case when now()>=t.cutoff then 'Awaiting physical return and inspection' else 'Two-hour return grace period' end
  from rentals r cross join lateral (select rentmect_rental_timestamp(r.return_date,r.return_time)
    at time zone 'America/New_York' as due) scheduled
  cross join lateral (select scheduled.due,scheduled.due+interval '2 hours' as cutoff) t
  where r.vehicle_id=p_vehicle_id and r.id is distinct from p_rental_id
    and rentmect_requires_physical_return_lock(r.status,r.return_date,r.return_time)
    and (now()>=t.cutoff or (p_from<t.cutoff and p_until>t.due))
  union all
$body$||substr(d,b);
end $patch$;
commit;
