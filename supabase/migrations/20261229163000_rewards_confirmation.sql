begin;
-- A counter purchase may have no online reservation. Keep the rental uniqueness
-- rule for every linked pickup and record the staff member on either path.
alter table public.reward_points
  alter column rental drop not null,
  add column walk_in boolean not null default false,
  add constraint reward_pickup_source check (walk_in = (rental is null));
create function public.reward_member_action(search_term text,mid uuid,rid uuid,undo_id uuid,walk_in boolean,expected timestamptz)
returns jsonb language plpgsql security definer set search_path=public as $$
declare m reward_members; r rentals; n int; d uuid; term text:=trim(search_term); digits text:=regexp_replace(term,'[^0-9]','','g');
begin
 if not coalesce(is_admin() and rentmect_has_permission('settings.operational'),false) then raise exception 'Rewards permission required';end if;
 if mid is null then
 if length(term)<2 then return '[]';end if;
 return (select coalesce(jsonb_agg(s),'[]') from (select id,full_name,phone from reward_members
 where id::text=lower(term) or position(lower(term) in lower(full_name))>0 or (length(digits)>=3 and position(digits in phone)>0)
 order by full_name limit 20) s);
 end if;
 select * into strict m from reward_members where id=mid for update;
 if expected is not null and expected is distinct from m.changed then
   raise exception 'Balance changed. Reopen this member to review the latest activity.';
 end if;
 select count(*) into n from reward_points where member=mid and reversed is null;
 if undo_id is not null then
 update reward_points set reversed=now(),reversed_by=auth.uid() where id=undo_id and member=mid and reversed is null;
 if not found then raise exception 'Already reversed';end if;
 if n%4=0 then
 select c.discount into d from reward_coupons c join discount_codes dc on dc.id=c.discount where member=mid and revoked is null and dc.redemption_count=0 order by issued desc limit 1 for update of dc;
 if d is null then raise exception 'The reward has already been used.';end if;
 update reward_coupons set revoked=now() where discount=d;
 update discount_codes set active=false where id=d;
 end if;
 elsif rid is not null or walk_in then
 if not walk_in then
 select * into r from rentals where id=rid for update;
 if not found or r.status not in ('active','overdue','return_initiated','completed')
 or not exists(select 1 from profiles where id=r.user_id and rentmect_normalize_phone(phone)=m.phone)
 then raise exception 'Select a matching rental after pickup.';end if;
 end if;
 insert into reward_points(member,rental,staff,walk_in) values(mid,rid,auth.uid(),$5) on conflict do nothing;
 if not found then raise exception 'This rental already earned a point.';end if;
 if (n+1)%4=0 then
 insert into discount_codes(code,discount_type,amount,max_redemptions) values('RENT25-'||upper(left(replace(gen_random_uuid()::text,'-',''),16)),'percentage',25,1) returning id into d;
 insert into reward_coupons(discount,member) values(d,mid);
 end if;
 end if;
 return reward_card(mid)||jsonb_build_object('phone',m.phone,
 'revision',(select changed from reward_members where id=mid),
 'rentals',coalesce((select jsonb_agg(s) from (select a.id,a.pickup_date,v.name from rentals a join profiles p on p.id=a.user_id join vehicles v on v.id=a.vehicle_id
 where rentmect_normalize_phone(p.phone)=m.phone and a.status in ('active','overdue','return_initiated','completed')
 and not exists(select 1 from reward_points x where x.rental=a.id and x.reversed is null)
 order by a.pickup_date desc limit 30)s),'[]'::jsonb),
 'history',coalesce((select jsonb_agg(s) from (select x.id,coalesce(x.rental,x.id) as rental,x.walk_in,x.awarded,x.reversed,a.pickup_date from reward_points x left join rentals a on a.id=x.rental where x.member=mid order by awarded desc,x.id desc limit 20)s),'[]'::jsonb));
end $$;

revoke all on function public.reward_member_action(text,uuid,uuid,uuid,boolean,timestamptz) from public,anon,authenticated;

-- Keep existing read, undo and linked pickup callers working.
create or replace function public.manage_rewards(search_term text default '',mid uuid default null,rid uuid default null,undo_id uuid default null)
returns jsonb language sql security definer set search_path=public as $$
 select public.reward_member_action(search_term,mid,rid,undo_id,false,null)
$$;

create function public.confirm_reward_purchase(mid uuid,kind text,rid uuid,revision timestamptz)
returns jsonb language plpgsql security definer set search_path=public as $$
begin
 if mid is null or revision is null or kind is null or kind not in ('walkin','pickup')
   or (kind='walkin') <> (rid is null) then
   raise exception 'Choose a walk-in or a recorded pickup.';
 end if;
 return public.reward_member_action('',mid,rid,null,kind='walkin',revision);
end $$;
revoke all on function public.confirm_reward_purchase(uuid,text,uuid,timestamptz) from public,anon;
grant execute on function public.confirm_reward_purchase(uuid,text,uuid,timestamptz) to authenticated;
commit;
