begin;
create table public.reward_members(
 id uuid primary key default gen_random_uuid(),
 phone text unique not null check(phone ~ '^\+1[0-9]{10}$'),
 full_name text not null check(length(full_name) between 3 and 80),
 card_key uuid unique not null default gen_random_uuid(),
 pass_token uuid unique not null default gen_random_uuid(),
 changed timestamptz not null default clock_timestamp()
);
create table public.reward_points(
 id uuid primary key default gen_random_uuid(), member uuid not null references public.reward_members,
 rental uuid not null, staff uuid not null, awarded timestamptz not null default now(),
 reversed timestamptz, reversed_by uuid
);
create unique index reward_once on public.reward_points(rental) where reversed is null;
create index reward_history on public.reward_points(member,awarded desc);
create table public.reward_coupons(
 discount uuid primary key references public.discount_codes, member uuid not null references public.reward_members,
 issued timestamptz not null default clock_timestamp(), revoked timestamptz
);
create table public.reward_devices(device text, member uuid references public.reward_members, token text not null, primary key(device,member));
create table public.reward_notifications(id uuid primary key default gen_random_uuid(), member uuid references public.reward_members, created timestamptz default now());
create table public.reward_requests(bucket text primary key, started timestamptz not null, attempts int not null);
do $$ declare t text;
begin
 foreach t in array array['reward_members','reward_points','reward_coupons','reward_devices','reward_notifications','reward_requests'] loop
 execute format('alter table public.%I enable row level security',t);
 execute format('revoke all on public.%I from public,anon,authenticated',t);
 execute format('grant all on public.%I to service_role',t);
 end loop;
end $$;

create function public.reward_throttle(k text,lim int) returns boolean language plpgsql set search_path=public as $$
declare n int;
begin
 delete from reward_requests where started<now()-interval '15 minutes';
 insert into reward_requests values(k,now(),1) on conflict(bucket) do update set attempts=reward_requests.attempts+1 returning attempts into n;
 return n<=lim;
end $$;
create function public.reward_card(mid uuid) returns jsonb language sql stable set search_path=public as $$
 select jsonb_build_object('id',m.id,'name',m.full_name,'points',(select count(*) from reward_points where member=m.id and reversed is null),
 'coupons',coalesce((select jsonb_agg(d.code order by c.issued) from reward_coupons c join discount_codes d on d.id=c.discount
 where c.member=m.id and c.revoked is null and d.active and d.redemption_count=0),'[]'::jsonb))
 from reward_members m where m.id=mid
$$;
revoke all on function public.reward_card(uuid),public.reward_throttle(text,int) from public,anon,authenticated;
grant execute on function public.reward_card(uuid),public.reward_throttle(text,int) to service_role;

create function public.reward_notify() returns trigger language plpgsql security definer set search_path=public as $$
declare mid uuid; ticket uuid;
begin
 if tg_table_name='discount_codes' then
 select member into mid from reward_coupons where discount=new.id;
 if mid is null then return new;end if;
 else mid:=new.member;end if;
 update reward_members set changed=clock_timestamp() where id=mid;
 if exists(select 1 from pg_extension where extname='pg_net') then
 begin
 delete from reward_notifications where created<now()-interval '1 day';
 insert into reward_notifications(member) values(mid) returning id into ticket;
 perform net.http_post(url:='https://gqmiktepthaafupwdmcl.supabase.co/functions/v1/rewards/notify',body:=jsonb_build_object('ticket',ticket),timeout_milliseconds:=15000);
 exception when others then raise warning 'Wallet refresh unavailable';end;
 end if;
 return new;
end $$;
create trigger point_change after insert or update on public.reward_points for each row execute function public.reward_notify();
create trigger reward_usage after update of redemption_count,active on public.discount_codes for each row when(old.redemption_count<>new.redemption_count or old.active<>new.active) execute function public.reward_notify();

create function public.manage_rewards(search_term text default '',mid uuid default null,rid uuid default null,undo_id uuid default null)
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
 elsif rid is not null then
 select * into r from rentals where id=rid for update;
 if not found or r.status not in ('active','overdue','return_initiated','completed')
 or not exists(select 1 from profiles where id=r.user_id and rentmect_normalize_phone(phone)=m.phone)
 then raise exception 'Select a matching rental after pickup.';end if;
 insert into reward_points(member,rental,staff) values(mid,rid,auth.uid()) on conflict do nothing;
 if not found then raise exception 'This rental already earned a point.';end if;
 if (n+1)%4=0 then
 insert into discount_codes(code,discount_type,amount,max_redemptions) values('RENT25-'||upper(left(replace(gen_random_uuid()::text,'-',''),16)),'percentage',25,1) returning id into d;
 insert into reward_coupons(discount,member) values(d,mid);
 end if;
 end if;
 return reward_card(mid)||jsonb_build_object('phone',m.phone,
 'rentals',coalesce((select jsonb_agg(s) from (select a.id,a.pickup_date,v.name from rentals a join profiles p on p.id=a.user_id join vehicles v on v.id=a.vehicle_id
 where rentmect_normalize_phone(p.phone)=m.phone and a.status in ('active','overdue','return_initiated','completed')
 and not exists(select 1 from reward_points x where x.rental=a.id and x.reversed is null)
 order by a.pickup_date desc limit 30)s),'[]'::jsonb),
 'history',coalesce((select jsonb_agg(s) from (select x.id,x.rental,x.awarded,x.reversed,a.pickup_date from reward_points x left join rentals a on a.id=x.rental where x.member=mid order by awarded desc limit 20)s),'[]'::jsonb));
end $$;
revoke all on function public.manage_rewards(text,uuid,uuid,uuid) from public,anon;
grant execute on function public.manage_rewards(text,uuid,uuid,uuid) to authenticated;

create function public.admin_book_with_reward(p_customer_id uuid,p_vehicle_id uuid,p_pickup_date date,p_return_date date,p_pickup_time text,p_return_time text,p_phone text,p_opt_in boolean,p_code text)
returns public.rentals language plpgsql security definer set search_path=public as $$
declare r rentals;
begin
 if not coalesce(is_admin() and rentmect_has_permission('booking.create'),false) then raise exception 'Booking permission required';end if;
 if not exists(select 1 from reward_coupons c join discount_codes dc on dc.id=c.discount where dc.code=upper(trim(p_code)) and c.revoked is null) then raise exception 'Invalid rewards code';end if;
 r:=admin_book_with_contact(p_customer_id,p_vehicle_id,p_pickup_date,p_return_date,p_pickup_time,p_return_time,p_phone,p_opt_in);
 r:=apply_customer_discount_to_rental(r.id,p_code);
 if r.discount_code is distinct from upper(trim(p_code)) then raise exception 'Review the discount on this booking.';end if;
 return r;
end $$;
revoke all on function public.admin_book_with_reward(uuid,uuid,date,date,text,text,text,boolean,text) from public,anon;
grant execute on function public.admin_book_with_reward(uuid,uuid,date,date,text,text,text,boolean,text) to authenticated;
-- The shared quote function also serves extensions and vehicle switches.
do $$ declare src text;
begin
 src:=pg_get_functiondef('public.discount_trip_quote(jsonb,public.discount_codes,numeric)'::regprocedure);
 if position('if c.waive_security_deposit' in src)=0 then raise exception 'Check current extension pricing';end if;
 execute replace(src,'if c.waive_security_deposit','if upper(c.code) like ''RENT25-%'' then raise exception ''Use rental rewards on a new booking.''; end if; if c.waive_security_deposit');
end $$;
commit;
