begin;

-- The version identifies the exact scan. Existing amendment/extension logic clears
-- the version when a new signature is required, leaving the old file in history.
create function public.admin_file_paper_agreement(p_rental_id uuid, p_document_id uuid, p_path text default null)
returns void language plpgsql security definer set search_path=public as $$
declare r rentals%rowtype; d rental_documents%rowtype; path text; paper_version text := 'paper:' || p_document_id;
begin
 if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('rental.edit'),false)
 then raise exception 'Rental editing permission required'; end if;
 select * into strict r from rentals where id=p_rental_id for update;
 if r.agreement_signed and r.agreement_version=paper_version then return; end if;
 if r.agreement_signed and r.agreement_version like 'paper:%' then
   raise exception 'Remove the current signed scan before filing a replacement.';
 end if;
 if p_path is null then
   select * into strict d from rental_documents where id=p_document_id and rental_id=r.id
     and user_id=r.user_id and document_type='insurance' and extension_request_id is null for update;
   path:=d.file_path;
   if split_part(path,'/',1) is distinct from r.user_id::text or exists (
     select 1 from rental_documents other where other.file_path=path and other.id<>d.id
   ) then raise exception 'This file is shared or stored separately. Upload a separate signed copy.'; end if;
 else
   path:=p_path;
   if split_part(path,'/',1)<>r.user_id::text or split_part(path,'/',2)<>'agreement'
     or split_part(path,'/',3)<>p_document_id::text or array_length(string_to_array(path,'/'),1)<>4
   then raise exception 'Invalid agreement file location'; end if;
 end if;
 if not exists(select 1 from storage.objects where bucket_id='rental-documents' and name=path
   and lower(metadata->>'mimetype') in ('application/pdf','image/png','image/jpeg')
   and (metadata->>'size')::bigint between 1 and 10485760)
 then raise exception 'Choose a saved PDF, JPEG or PNG up to 10 MB.'; end if;
 if p_path is null then
   update rental_documents set document_type='agreement', status='approved', insurance_packet_id=null,
     insurance_coverage_type=null where id=d.id;
 else
   insert into rental_documents(id,rental_id,user_id,document_type,status,file_path)
     values(p_document_id,r.id,r.user_id,'agreement','approved',path);
 end if;
 -- A scan can also be supporting evidence for an existing electronic signature.
 if not coalesce(r.agreement_signed,false) then
   update rentals set agreement_signed=true,agreement_version=paper_version,
     agreement_snapshot='Signed on paper. Download the scanned agreement to read the signed copy.',
     agreement_signature_name=null,agreement_signed_at=null,agreement_hash=null,agreement_ip=null,
     agreement_user_agent=null where id=r.id;
 end if;
 insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
 values(r.id,r.user_id,auth.uid(),'paper_agreement_filed',jsonb_build_object('document_id',p_document_id));
 perform sync_rental_ready_for_pickup_global(r.id);
end $$;

-- Revoke completion before deleting bytes. If storage is unavailable, the
-- document row remains visible so staff can retry removal.
create function public.admin_prepare_paper_agreement_removal(p_document_id uuid)
returns text language plpgsql security definer set search_path=public as $$
declare d rental_documents%rowtype;
begin
 if auth.uid() is null or not coalesce(is_admin() and rentmect_has_permission('rental.edit'),false)
 then raise exception 'Rental editing permission required'; end if;
 select * into strict d from rental_documents where id=p_document_id and document_type='agreement';
 update rentals set agreement_signed=false,agreement_version=null,agreement_snapshot=null,agreement_signed_at=null,
   agreement_signature_name=null,agreement_hash=null,agreement_ip=null,agreement_user_agent=null,
   status=case when status='ready_for_pickup' then 'approved' else status end
 where id=d.rental_id and agreement_version='paper:'||d.id;
 if found then
   insert into rental_audit_events(rental_id,user_id,actor_id,event_type,event_payload)
   values(d.rental_id,d.user_id,auth.uid(),'paper_agreement_removed',jsonb_build_object('document_id',d.id));
 end if;
 return d.file_path;
end $$;

-- Customer replacement RPCs can update their own document rows. Once filed,
-- a scan must be removed and a new copy uploaded to change its evidence.
create function public.guard_filed_agreement_changes() returns trigger
language plpgsql set search_path=public as $$
begin
 if (new.file_path,new.document_type,new.status,new.rental_id,new.user_id)
    is distinct from (old.file_path,old.document_type,old.status,old.rental_id,old.user_id)
 then raise exception 'Delete the signed scan before replacing it.'; end if;
 return new;
end $$;
create trigger protect_filed_agreement before update on public.rental_documents
 for each row when (old.document_type='agreement') execute function public.guard_filed_agreement_changes();

create policy "Protect filed agreement bytes" on storage.objects as restrictive for update to authenticated
 using (bucket_id <> 'rental-documents' or (split_part(name,'/',2)<>'agreement' and not exists (
 select 1 from public.rental_documents d where d.document_type='agreement' and d.file_path=objects.name)))
 with check (bucket_id <> 'rental-documents' or (split_part(name,'/',2)<>'agreement' and not exists (
 select 1 from public.rental_documents d where d.document_type='agreement' and d.file_path=objects.name)));
revoke all on function public.admin_file_paper_agreement(uuid,uuid,text), public.admin_prepare_paper_agreement_removal(uuid) from public,anon;
grant execute on function public.admin_file_paper_agreement(uuid,uuid,text), public.admin_prepare_paper_agreement_removal(uuid) to authenticated;
commit;
