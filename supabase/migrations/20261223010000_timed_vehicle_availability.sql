begin;
set local lock_timeout='3s';
-- Keep custody checks for actual pickup, swaps and inspection. Only scheduling
-- uses the half-open grace interval. Both schedule triggers already call the
-- central conflict reader under the vehicle lock.
do $patch$
declare d text; a int; b int; f regprocedure;
begin
 f:='public.rentmect_vehicle_conflicts(uuid,timestamptz,timestamptz,uuid,uuid)'::regprocedure;
 d:=pg_get_functiondef(f);
 a:=strpos(d,'  select ''physical_return'',r.id');
 b:=strpos(d,'  select ''reservation'',a.rental_id');
 if a=0 or b<=a then raise exception 'Unexpected conflict reader'; end if;
 execute left(d,a-1)||$body$
  select 'return_grace',r.id,t.due,t.due+interval '2 hours','Two-hour return grace period'
  from rentals r cross join lateral (select rentmect_rental_timestamp(r.return_date,r.return_time)
    at time zone 'America/New_York' as due) t
  where r.vehicle_id=p_vehicle_id and r.id is distinct from p_rental_id
    and rentmect_requires_physical_return_lock(r.status,r.return_date,r.return_time)
    and r.inspection_completed_at is null
    and p_from<t.due+interval '2 hours' and p_until>t.due
  union all
$body$||substr(d,b);

 foreach f in array array['public.enforce_rental_schedule_integrity()'::regprocedure,
                          'public.enforce_pending_booking_schedule_integrity()'::regprocedure] loop
   d:=pg_get_functiondef(f);
   a:=strpos(d,'  perform pg_advisory_xact_lock(hashtext(new.vehicle_id::text));');
   b:=strpos(d,$end$raise exception 'This vehicle is awaiting physical return and inspection.';
  end if;$end$);
   if a=0 or b<=a or strpos(d,'rentmect_vehicle_conflicts(')=0 then raise exception 'Unexpected schedule guard %',f; end if;
   execute left(d,a-1)||'  perform pg_advisory_xact_lock(hashtext(new.vehicle_id::text));'
     ||substr(d,b+length($end$raise exception 'This vehicle is awaiting physical return and inspection.';
  end if;$end$));
 end loop;

 -- Keep the scheduled end in the payload. Include overnight grace when the
 -- first visible day is the day following the scheduled return.
 d:=pg_get_functiondef('public.get_admin_calendar_events(date,date)'::regprocedure);
 a:=strpos(d,'    r.pickup_date,');
 b:=strpos(d,'  union all');
 if a=0 or b<=a or strpos(d,'late_return_lock')=0 then raise exception 'Unexpected calendar reader'; end if;
 execute left(d,a-1)||$body$
    r.pickup_date,r.return_date,r.pickup_time,r.return_time,'rental'::text,r.status,
    case when r.status='return_initiated' then 'Return reported — inspection required'
         when r.booking_source in ('admin_manual','admin') then 'Admin booking'
         else 'Customer booking' end,
    coalesce(profile.full_name,profile.email,'Customer'),r.id,r.checkout_expires_at,r.admin_notes
  from public.rentals r left join public.profiles profile on profile.id=r.user_id
  where r.vehicle_id is not null and lower(coalesce(r.status,'')) not in ('completed','cancelled')
    and r.pickup_date<=p_end_date and (r.return_date>=p_start_date or
      (r.return_date=p_start_date-1 and public.rentmect_requires_physical_return_lock(r.status,r.return_date,r.return_time)
       and (public.rentmect_rental_timestamp(r.return_date,r.return_time) at time zone 'America/New_York')
         + interval '2 hours' > (p_start_date::timestamp at time zone 'America/New_York')))
$body$||substr(d,b);
end $patch$;
commit;
