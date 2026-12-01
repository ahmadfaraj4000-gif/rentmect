begin;

-- Both portals can continue signing during rollout. Earlier signatures never
-- acquire the extension clause through a version conversion or a backfill.
do $migration$
declare
 d text := pg_get_functiondef('public.require_current_rental_agreement()'::regprocedure);
 old_check text := 'new.agreement_version <> ''rentmect-master-v2026-11-23-speed-incidents''';
 old_list text := '(''rentmect-master-v2026-11-23-speed-incidents'',''rentmect-master-v2026-11-24-citation-processing'',''rentmect-master-v2026-11-24-excessive-speeding'')';
 expanded_list text := replace(old_list,')',',''rentmect-master-v2026-12-01-extensions'')');
begin
 if strpos(d,old_check)=0 or strpos(d,old_list)=0 then raise exception 'Unexpected signature guard'; end if;
 d := replace(d,old_list,expanded_list);
 execute replace(d,old_check,$check$new.agreement_version not in ('rentmect-master-v2026-11-23-speed-incidents','rentmect-master-v2026-12-01-extensions')
 or (new.agreement_version='rentmect-master-v2026-12-01-extensions' and
 strpos(coalesce(new.agreement_snapshot,''),'When you request or agree to a rental extension and Rent Me CT approves it, you accept the revised return date and time. Your existing signature on this agreement continues to apply to the rental through the approved return date and time. You do not need to sign again solely because of that extension.')=0)$check$);
 d:=pg_get_functiondef('public.guard_new_agreement_late_charge()'::regprocedure);
 if strpos(d,old_list)=0 then raise exception 'Unexpected late charge guard'; end if;
 execute replace(d,old_list,expanded_list);
end $migration$;

-- Approval alone does not change the booked dates. Keep the agreement valid
-- until activation for a same-vehicle request covered by the signed clause.
drop trigger rental_extension_requires_updated_agreement on public.rental_extension_requests;
create function public.check_extension_agreement_at_approval() returns trigger
language plpgsql security definer set search_path=public as $$
begin
 if new.request_kind='same_vehicle_extension' and exists(
   select 1 from rentals where id=new.rental_id and agreement_signed and agreement_snapshot is not null
   and agreement_version='rentmect-master-v2026-12-01-extensions'
 ) then return new; end if;
 update rentals set agreement_signed=false,agreement_version=null,agreement_snapshot=null,
   agreement_hash=null,agreement_signed_at=null,agreement_signature_name=null,agreement_ip=null,
   agreement_user_agent=null,updated_at=now() where id=new.rental_id;
 delete from rental_step_completions where rental_id=new.rental_id and step_key='agreement';
 insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
 values(new.rental_id,new.user_id,new.decided_by,'rental_agreement_resign_required',
 jsonb_build_object('extension_request_id',new.id,'requested_return_date',new.requested_return_date,
 'requested_return_time',new.requested_return_time,'reason','Approved extension requires updated agreement'));
 return new;
end $$;
create trigger rental_extension_requires_updated_agreement after update of status on public.rental_extension_requests
for each row when(new.status='approved_pending_payment' and old.status is distinct from new.status)
execute function public.check_extension_agreement_at_approval();

-- The signed source remains immutable in rental_signatures. The operational
-- copy includes a separately dated addendum and the original signature record.
create function public.attach_approved_extension_addendum() returns trigger language plpgsql
security definer set search_path=public as $$
declare extension_id uuid; original_copy text; addendum text;
begin
 if not coalesce(old.agreement_signed,false) or old.agreement_version is distinct from 'rentmect-master-v2026-12-01-extensions'
 or new.vehicle_id is distinct from old.vehicle_id or new.user_id is distinct from old.user_id
 or rentmect_rental_timestamp(new.return_date,new.return_time)<=rentmect_rental_timestamp(old.return_date,old.return_time)
 then return new; end if;
 select id into extension_id from rental_admin_extensions where rental_id=old.id
 and id::text=current_setting('rentmect.admin_extension',true)
 and ends_at=rentmect_rental_timestamp(new.return_date,new.return_time) at time zone 'America/New_York';
 if extension_id is null then
   select id into extension_id from rental_extension_requests where rental_id=old.id
   and id::text=current_setting('rentmect.extension_activation',true) and request_kind='same_vehicle_extension'
   and (requested_return_date,requested_return_time)=(new.return_date,new.return_time);
 end if;
 if extension_id is null then return new; end if;
 select agreement_snapshot into strict original_copy from rental_signatures
 where rental_id=old.id and agreement_version=old.agreement_version and signature_name=old.agreement_signature_name
 order by signed_at desc limit 1;
 addendum:=format(E'APPROVED EXTENSION ADDENDUM\nCurrent return: %s at %s Eastern\nPrevious return: %s at %s Eastern\nRecorded: %s Eastern\nExtension reference: %s\nThe original signed agreement follows. Its signature applies through the current return shown above.\n\n',
 new.return_date,new.return_time,old.return_date,old.return_time,to_char(now() at time zone 'America/New_York','YYYY-MM-DD HH24:MI'),extension_id);
 new.agreement_signed:=true;
 new.agreement_snapshot:=addendum||original_copy;
 new.agreement_hash:=encode(sha256(convert_to(new.agreement_snapshot,'UTF8')),'hex');
 new.agreement_version:=old.agreement_version;
 new.agreement_signed_at:=old.agreement_signed_at;
 new.agreement_signature_name:=old.agreement_signature_name;
 new.agreement_ip:=old.agreement_ip;
 new.agreement_user_agent:=old.agreement_user_agent;
 return new;
end $$;
create trigger attach_approved_extension_addendum before update of return_date,return_time on public.rentals
for each row when ((old.return_date,old.return_time) is distinct from (new.return_date,new.return_time))
execute function public.attach_approved_extension_addendum();

do $migration$
declare d text:=pg_get_functiondef('public.admin_apply_rental_extension(uuid,date,text,numeric,text,uuid,text)'::regprocedure);
 marker text:='delete from public.rental_step_completions where rental_id=p_rental_id and step_key=''agreement''';
begin
 if strpos(d,marker)=0 then raise exception 'Unexpected admin extension completion cleanup'; end if;
 execute replace(d,marker,marker||' and not exists(select 1 from public.rentals where id=p_rental_id and agreement_signed)');
end $migration$;
commit;
