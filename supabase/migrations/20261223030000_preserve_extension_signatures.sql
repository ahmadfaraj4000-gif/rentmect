begin;
set local lock_timeout='3s';

-- Manual extensions and approved requests share this writer. Preserve the
-- original evidence, including paper and older agreements, and do not create
-- a signature or an agreement step when there was none.
do $patch$
declare f regprocedure; d text; a int; b int; marker text;
begin
 foreach f in array array[
   'public.admin_apply_rental_extension(uuid,date,text,numeric,text,uuid,text)'::regprocedure,
   'public.admin_apply_rental_extension_revision(uuid,date,text,numeric,text,uuid,text)'::regprocedure
 ] loop
   d:=pg_get_functiondef(f);
   a:=strpos(d,'agreement_signed=false,agreement_snapshot=null,agreement_hash=null,agreement_version=null,');
   b:=strpos(d,'agreement_user_agent=null,updated_at=now()');
   if a=0 or b<=a or b-a>200 then raise exception 'Unexpected signature reset in %',f; end if;
   d:=left(d,a-1)||substr(d,b+length('agreement_user_agent=null,'));
   a:=strpos(d,'delete from public.rental_step_completions where rental_id=p_rental_id and step_key=''agreement''');
   b:=strpos(d,'settlement:=public.sync_rental_remaining_balance(');
   if a=0 or b<=a or b-a>210 then raise exception 'Unexpected agreement cleanup in %',f; end if;
   execute left(d,a-1)||substr(d,b);
 end loop;

 -- A request may arrive between opening the manual form and saving it.
 -- Preserve the distinct messages for already approved vehicle switches.
 foreach f in array array[
   'public.admin_preview_rental_extension(uuid,date,text,numeric,text)'::regprocedure,
   'public.admin_preview_rental_extension_revision(uuid,date,text,numeric,text)'::regprocedure
 ] loop
   d:=pg_get_functiondef(f);
   marker:='if exists(select 1 from public.rental_extension_requests where rental_id=r.id and status in (''pending'',''approved_pending_payment'')) then';
   if strpos(d,marker)=0 then raise exception 'Unexpected open request guard in %',f; end if;
   execute replace(d,marker,$guard$if exists(select 1 from public.rental_extension_requests where rental_id=r.id and status='pending' and request_kind='same_vehicle_extension') then
    raise exception 'The customer already submitted an extension request. Please approve or decline it before extending the rental manually.';
  end if;
  $guard$||marker);
 end loop;
end $patch$;

-- Only the agreement with the extension clause gets the dated cover sheet.
-- Earlier versions and paper scans stay unchanged. Never write rental_signatures.
create or replace function public.attach_approved_extension_addendum() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare ref uuid; original_copy text; separator int;
begin
 if old.agreement_signed is not true or new.agreement_signed is not true
    or old.agreement_version is distinct from 'rentmect-master-v2026-12-01-extensions'
    or new.agreement_version is distinct from old.agreement_version
    or new.vehicle_id is distinct from old.vehicle_id or new.user_id is distinct from old.user_id
    or nullif(old.agreement_snapshot,'') is null then return new; end if;
 select id into ref from rental_admin_extensions where rental_id=old.id
   and id::text=current_setting('rentmect.admin_extension',true)
   and ends_at=rentmect_rental_timestamp(new.return_date,new.return_time) at time zone 'America/New_York';
 if ref is null then
   select id into ref from rental_admin_extension_revisions where rental_id=old.id
     and id::text=current_setting('rentmect.extension_revision',true)
     and (request->>'return_date',request->>'return_time')=(new.return_date::text,new.return_time);
 end if;
 if ref is null then
   select id into ref from rental_extension_requests where rental_id=old.id
     and id::text=current_setting('rentmect.extension_activation',true) and request_kind='same_vehicle_extension'
     and (requested_return_date,requested_return_time)=(new.return_date,new.return_time);
 end if;
 if ref is null then return new; end if;
 original_copy:=old.agreement_snapshot;
 if starts_with(original_copy,E'APPROVED EXTENSION ADDENDUM\n') then
   separator:=strpos(original_copy,E'\n\n');
   if separator=0 then raise exception 'Review the existing extension addendum before changing dates.'; end if;
   original_copy:=substr(original_copy,separator+2);
 end if;
 new.agreement_snapshot:=format(E'APPROVED EXTENSION ADDENDUM\nCurrent return: %s at %s Eastern\nPrevious return: %s at %s Eastern\nRecorded: %s Eastern\nExtension reference: %s\nThe original signed agreement follows. Its signature applies through the current return shown above.\n\n',
   new.return_date,new.return_time,old.return_date,old.return_time,to_char(now() at time zone 'America/New_York','YYYY-MM-DD HH24:MI'),ref)||original_copy;
 new.agreement_hash:=encode(sha256(convert_to(new.agreement_snapshot,'UTF8')),'hex');
 return new;
end $$;
create or replace trigger attach_approved_extension_addendum before update of return_date,return_time on public.rentals
for each row when ((old.return_date,old.return_time) is distinct from (new.return_date,new.return_time))
execute function public.attach_approved_extension_addendum();
commit;
