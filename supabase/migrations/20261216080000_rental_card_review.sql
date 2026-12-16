begin;
set local lock_timeout='4s';
-- Return just the display fields with the existing permission-checked page.
do $patch$
declare def text:=pg_get_functiondef('public.admin_rental_card_summary(uuid)'::regprocedure);
begin
 if position('return result;' in def)=0 or position('additional_drivers' in def)>0 then raise exception 'Review rental card definition'; end if;
 execute replace(def,'return result;', $change$
 if result is not null then
   select result || jsonb_build_object('additional_drivers',coalesce(jsonb_agg(
     jsonb_build_object('name',s.details->>'name','status',s.status) order by s.created_at),'[]'::jsonb))
   into result from public.rental_services s where s.rental_id=p_rental_id
     and s.kind='driver' and s.status in ('approved','pending');
 end if;
 return result;
 $change$);
end $patch$;
do $$
begin
 if exists(select from pg_publication where pubname='supabase_realtime' and not puballtables)
 and not exists(select from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='rental_services')
 then alter publication supabase_realtime add table public.rental_services; end if;
end $$;

create table public.rental_inspection_marks(
 id uuid primary key default gen_random_uuid(), rental_id uuid not null references public.rentals(id) on delete cascade,
 vehicle_id uuid not null, stage text not null check(stage in ('pickup','return')),
 side text not null check(side in ('Exterior','Interior')), x numeric not null check(x between 0 and 100),
 y numeric not null check(y between 0 and 100), area text not null check(length(trim(area)) between 1 and 80),
 severity text not null check(severity in ('Minor','Moderate','Severe')), note text not null check(length(trim(note)) between 1 and 1000),
 author uuid not null default auth.uid(), staff text not null default public.rental_operations_staff_name(),
 created_at timestamptz not null default now(), removed_at timestamptz
);
create index rental_inspection_marks_active on public.rental_inspection_marks(rental_id,created_at) where removed_at is null;
alter table public.rental_inspection_marks enable row level security;
revoke all on public.rental_inspection_marks from public,anon,authenticated;
create function public.staff_vehicle_inspection(rid uuid, vehicle uuid, mark jsonb default null, remove_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if public.rental_operations_staff_name() is null or vehicle is null then raise exception 'Rental operations access required'; end if;
 perform from public.rentals r where r.id=rid and r.vehicle_id=vehicle for share;
 if not found then raise exception 'Vehicle changed. Reopen the rental.'; end if;
 if mark is not null or remove_id is not null then
   if exists(select from public.rentals where id=rid and status in ('completed','cancelled')) then raise exception 'Rental closed'; end if;
   if remove_id is not null then
     update public.rental_inspection_marks set removed_at=now() where rental_id=rid and vehicle_id=vehicle and id=remove_id and author=auth.uid() and removed_at is null;
     if not found then raise exception 'Only the original author can remove their own mark'; end if;
   else
     insert into public.rental_inspection_marks(rental_id,vehicle_id,stage,side,x,y,area,severity,note)
      values(rid,vehicle,mark->>'stage',mark->>'side',(mark->>'x')::numeric,(mark->>'y')::numeric,mark->>'area',mark->>'severity',trim(mark->>'note'));
   end if;
 end if;
 return (select coalesce(jsonb_agg((to_jsonb(m)-'author')||jsonb_build_object('mine',m.author=auth.uid()) order by m.created_at),'[]'::jsonb)
 from public.rental_inspection_marks m where m.rental_id=rid and m.vehicle_id=vehicle and m.removed_at is null);
end $$;
revoke all on function public.staff_vehicle_inspection from public,anon;
grant execute on function public.staff_vehicle_inspection to authenticated;
commit;
