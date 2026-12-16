-- Additive, server-only records. No live enrollment, pricing change or public grants.
begin;
set local lock_timeout='2s';
create table public.rental_evidence_events (
 id uuid primary key default gen_random_uuid(),
 rental_id uuid not null references public.rentals(id),
 assignment_id uuid not null references public.rental_vehicle_assignments(id),
 actor_id uuid not null references public.profiles(id),
 actor_role text not null check(actor_role in ('admin','customer','recipient')),
 revision bigint not null check(revision>0),
 operation text not null check(length(operation) between 1 and 64),
 payload jsonb not null check(jsonb_typeof(payload)='object'),
 recorded_at timestamptz not null default clock_timestamp(),
 unique(rental_id,revision)
);
create index rental_evidence_by_assignment on public.rental_evidence_events(assignment_id,operation,revision);
create table public.rental_evidence_files (
 id uuid primary key default gen_random_uuid(),
 rental_id uuid not null references public.rentals(id),
 uploader uuid not null references public.profiles(id),
 object_key text unique not null, content_hash text not null check(content_hash ~ '^[0-9a-f]{64}$'),
 file_type text not null check(file_type in ('image/jpeg','image/png','image/webp','application/pdf')),
 bytes integer not null check(bytes between 1 and 10485760),
 created_at timestamptz not null default now()
);
create index rental_evidence_files_by_rental on public.rental_evidence_files(rental_id,created_at);
alter table public.rental_evidence_events enable row level security;
alter table public.rental_evidence_files enable row level security;
revoke all on public.rental_evidence_events,public.rental_evidence_files from public,anon,authenticated,service_role;
grant select,insert on public.rental_evidence_files to service_role;
grant select on public.rental_evidence_events to service_role;
create function public.append_rental_evidence(p_id uuid,p_rental uuid,p_assignment uuid,p_actor uuid,
 p_role text,p_revision bigint,p_operation text,p_payload jsonb)
returns bigint language plpgsql security definer set search_path='' as $$
declare prior public.rental_evidence_events; owner_id uuid;
begin
 select r.user_id into strict owner_id from public.rentals r join public.rental_vehicle_assignments a
 on a.rental_id=r.id and a.vehicle_id=r.vehicle_id where r.id=p_rental and a.id=p_assignment for update of r;
 if p_role in ('customer','recipient') and p_actor<>owner_id then raise exception 'Wrong rental owner'; end if;
 if p_role='admin' and not exists(select 1 from public.profiles where id=p_actor and role='admin') then raise exception 'Staff required'; end if;
 select * into prior from public.rental_evidence_events where id=p_id;
 if found then
   if (prior.rental_id,prior.assignment_id,prior.actor_id,prior.actor_role,prior.operation,prior.payload)
     is distinct from (p_rental,p_assignment,p_actor,p_role,p_operation,p_payload) then raise exception 'Request changed'; end if;
   return prior.revision;
 end if;
 if coalesce((select max(revision) from public.rental_evidence_events where rental_id=p_rental),0)<>p_revision
 then raise exception 'Rental changed. Refresh and review.'; end if;
 insert into public.rental_evidence_events(id,rental_id,assignment_id,actor_id,actor_role,revision,operation,payload)
 values(p_id,p_rental,p_assignment,p_actor,p_role,p_revision+1,p_operation,p_payload);
 return p_revision+1;
end $$;
revoke all on function public.append_rental_evidence(uuid,uuid,uuid,uuid,text,bigint,text,jsonb) from public,anon,authenticated;
grant execute on function public.append_rental_evidence(uuid,uuid,uuid,uuid,text,bigint,text,jsonb) to service_role;
commit;
