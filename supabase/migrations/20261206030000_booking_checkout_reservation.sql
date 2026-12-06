begin;
-- A request that read an older session must retry instead of creating a second payable session.
create function public.service_reserve_booking_checkout(p_rental_id uuid, p_user_id uuid,
  p_amount_cents integer, p_token uuid, p_expected_session_id text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare current_session text;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'Service role required.'; end if;
  select stripe_checkout_session_id into strict current_session from rentals where id=p_rental_id for update;
  if current_session is distinct from p_expected_session_id then
    raise exception 'Another checkout just started. Retry to resume it.';
  end if;
  return service_reserve_initial_checkout(p_rental_id,p_user_id,p_amount_cents,p_token);
end $$;
revoke all on function public.service_reserve_booking_checkout(uuid,uuid,integer,uuid,text) from public, anon, authenticated;
grant execute on function public.service_reserve_booking_checkout(uuid,uuid,integer,uuid,text) to service_role;
commit;
