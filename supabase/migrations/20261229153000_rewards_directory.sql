begin;
create function public.rewards_directory(search_term text default '', page_start integer default 0)
returns table (id uuid, full_name text, phone text, points bigint, apple_wallet boolean, available bigint)
language plpgsql stable security definer set search_path=public as $$
declare
  term text := lower(trim(coalesce(search_term,'')));
  digits text := regexp_replace(term,'[^0-9]','','g');
begin
  if not coalesce(is_admin() and rentmect_has_permission('settings.operational'),false) then
    raise exception 'Rewards permission required' using errcode='42501';
  end if;

  return query
    select m.id,m.full_name,m.phone,
      (select count(*) from reward_points p where p.member=m.id and p.reversed is null),
      exists(select from reward_devices d where d.member=m.id),
      (select count(*) from reward_coupons c join discount_codes dc on dc.id=c.discount
        where c.member=m.id and c.revoked is null and dc.active and dc.redemption_count=0)
    from reward_members m
    where term='' or position(term in lower(m.full_name))>0
      or (length(digits)>=2 and position(digits in m.phone)>0)
    order by m.changed desc,m.id
    limit 21 offset greatest(0,page_start);
end $$;
revoke all on function public.rewards_directory(text,integer) from public,anon;
grant execute on function public.rewards_directory(text,integer) to authenticated;
commit;
