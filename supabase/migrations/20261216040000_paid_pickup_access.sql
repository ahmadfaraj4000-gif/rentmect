begin;
set local lock_timeout='2s';
create or replace function public.pickup_assignment(p_rental uuid,p_customer uuid)
returns uuid language sql stable security definer set search_path='' as $$
 select a.id from public.rentals r join public.rental_vehicle_assignments a
 on a.rental_id=r.id and a.vehicle_id=r.vehicle_id
 where r.id=p_rental and r.user_id=p_customer and r.merchant_id is null
 and r.agreement_signed and r.payment_status='paid' and r.status in ('document_review','approved','ready_for_pickup')
 and (a.assigned_until is null or a.assigned_until>now())
 order by a.assigned_from desc,a.id limit 1
$$;
commit;
