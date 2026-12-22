begin;

-- Keep the existing private staff bucket and both stage paths.
update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg','image/png','image/webp','image/heic','image/heif',
                               'video/mp4','video/quicktime','video/webm']
where id = 'rental-inspections' and not public;

alter policy rental_inspection_photo_upload on storage.objects
with check (
  bucket_id = 'rental-inspections'
  and name ~ '^[0-9a-f-]{36}/(pickup|return)/(Ancona|Jennifer)-[0-9a-f-]{36}\.(jpg|png|webp|heic|heif|mp4|mov|webm)$'
  and split_part(split_part(name,'/',3),'-',1) = (select public.rental_operations_staff_name())
  and exists (select 1 from public.rentals r where r.id::text = split_part(name,'/',1))
);

alter policy rental_inspection_photo_delete on storage.objects
using (
  bucket_id = 'rental-inspections'
  and name ~ '^[0-9a-f-]{36}/(pickup|return)/(Ancona|Jennifer)-[0-9a-f-]{36}\.(jpg|png|webp|heic|heif|mp4|mov|webm)$'
  and (select public.rental_operations_staff_name()) is not null
);
commit;
