begin;

create table public.identity_phone_links (
  token_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  phone text not null,
  session_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
alter table public.identity_phone_links enable row level security;
revoke all on public.identity_phone_links from public, anon, authenticated;
grant select, update, insert, delete on public.identity_phone_links to service_role;
create index on public.identity_phone_links (user_id, created_at);
create index on public.identity_phone_links (phone, created_at);
create index on public.identity_phone_links (created_at);

create function public.reserve_identity_phone_link(p_user uuid, p_hash text)
returns table(phone text, expires_at timestamptz)
language plpgsql set search_path = public as $$
declare
  renter profiles%rowtype;
  expiry timestamptz := now() + interval '15 minutes';
begin
  select * into strict renter from profiles where id=p_user for update;
  if renter.phone_verified is not true or nullif(renter.phone,'') is null
    or renter.phone_verification_method='admin_in_person' then
    raise exception 'Verify your mobile number before requesting a link.';
  end if;
  if renter.stripe_identity_verification_session_id is null or renter.identity_verification_status is distinct from 'requires_input' then
    raise exception 'Refresh your identity status before requesting a link.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('identity-sms:' || renter.phone,0));
  delete from identity_phone_links where created_at < now() - interval '1 day';
  if exists (select 1 from identity_phone_links l where (l.user_id=p_user or l.phone=renter.phone)
    and l.created_at>now()-interval '1 minute') then raise exception 'Please wait one minute before requesting another text.'; end if;
  if (select count(*) from identity_phone_links l where (l.user_id=p_user or l.phone=renter.phone)
    and l.created_at>now()-interval '1 hour') >= 5 then raise exception 'Text limit reached. Continue on this device or try again later.'; end if;
  insert into identity_phone_links(token_hash,user_id,phone,session_id,expires_at)
    values(p_hash,p_user,renter.phone,renter.stripe_identity_verification_session_id,expiry);
  return query select renter.phone,expiry;
end $$;

create function public.consume_identity_phone_link(p_hash text)
returns boolean language sql set search_path = public as $$
 with consumed as (
   update identity_phone_links l set used_at=now() from profiles p
   where l.token_hash=p_hash and l.used_at is null and l.expires_at>now()
     and p.id=l.user_id and p.phone_verified and p.phone=l.phone
     and p.phone_verification_method is distinct from 'admin_in_person'
     and p.stripe_identity_verification_session_id=l.session_id
     and p.identity_verification_status='requires_input'
   returning l.user_id
 ) select exists(select 1 from consumed);
$$;
revoke all on function public.reserve_identity_phone_link(uuid,text), public.consume_identity_phone_link(text) from public,anon,authenticated;
grant execute on function public.reserve_identity_phone_link(uuid,text), public.consume_identity_phone_link(text) to service_role;
commit;
