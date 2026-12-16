begin;
set local lock_timeout='4s';
-- Keep customer intake pending. Only the authenticated staff action can do both steps.
create function public.staff_add_driver(rid uuid,d jsonb) returns uuid
language plpgsql security invoker set search_path='' as $$
declare driver_id uuid;
begin
 if not coalesce(public.rental_service_access(rid,true),false)
    or public.rentmect_has_permission('rental.edit') is not true then
  raise exception 'Permission denied' using errcode='42501';
 end if;
 driver_id:=public.save_rental_service(rid,'driver',d);
 perform public.review_rental_driver(driver_id,true);
 return driver_id;
end $$;
revoke all on function public.staff_add_driver(uuid,jsonb) from public,anon;
grant execute on function public.staff_add_driver(uuid,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
