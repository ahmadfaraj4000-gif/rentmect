begin;
create table public.ezpass_import_documents (
  file_id uuid primary key default gen_random_uuid(),
  checksum bytea not null unique,
  filename text not null,
  contents bytea not null,
  uploaded_at timestamptz not null default now(),
  uploaded_by uuid default auth.uid()
);
alter table public.ezpass_import_documents enable row level security;
revoke all on public.ezpass_import_documents from public,anon,authenticated;
create function public.require_ezpass_access() returns void language plpgsql stable set search_path=public as $$
begin
  if current_setting('role',true) is distinct from 'service_role' and
    (auth.uid() is null or not coalesce(public.is_admin(),false) or not coalesce(public.rentmect_has_permission('tab.tolls'),false))
    then raise exception 'Admin toll access required.' using errcode='42501'; end if;
end $$;
revoke all on function public.require_ezpass_access() from public,anon,authenticated;

create function public.admin_import_ezpass_document(p_filename text,p_base64 text,p_rows jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare bytes bytea; doc uuid; rows jsonb;
begin
  perform public.require_ezpass_access();
  if p_filename is null or length(p_filename)>255 or p_filename !~* '\.csv$' then raise exception 'Choose a CSV file.'; end if;
  if p_base64 is null or length(p_base64) not between 1 and 11184812 then raise exception 'CSV must be under 8 MB.'; end if;
  bytes:=decode(p_base64,'base64');
  if length(bytes)>8388608 then raise exception 'CSV exceeds 8 MB.'; end if;
  rows:=public.admin_ezpass_import(p_rows,true);
  insert into public.ezpass_import_documents(checksum,filename,contents) values(sha256(bytes),p_filename,bytes)
    on conflict(checksum) do nothing returning file_id into doc;
  if doc is null then select file_id into strict doc from public.ezpass_import_documents where checksum=sha256(bytes); end if;
  return jsonb_build_object('file_id',doc,'rows',rows);
end $$;

create function public.admin_ezpass_documents(p_page integer default 0) returns jsonb language plpgsql stable security definer set search_path=public as $$
begin
  perform public.require_ezpass_access();
  return coalesce((select jsonb_agg(to_jsonb(d)) from (select file_id,filename,uploaded_at from public.ezpass_import_documents
    order by uploaded_at desc,file_id limit 20 offset (greatest(0,p_page)::bigint*20)) d),'[]'::jsonb);
end $$;
create function public.admin_download_ezpass_document(p_id uuid) returns jsonb language plpgsql stable security definer set search_path=public as $$
declare document jsonb;
begin
  perform public.require_ezpass_access();
  select jsonb_build_object('filename',filename,'contents',encode(contents,'base64')) into strict document from public.ezpass_import_documents where file_id=p_id;
  return document;
end $$;
revoke all on function public.admin_import_ezpass_document(text,text,jsonb),public.admin_ezpass_documents(integer),public.admin_download_ezpass_document(uuid) from public,anon;
grant execute on function public.admin_import_ezpass_document(text,text,jsonb),public.admin_ezpass_documents(integer),public.admin_download_ezpass_document(uuid) to authenticated,service_role;
notify pgrst,'reload schema';
commit;
