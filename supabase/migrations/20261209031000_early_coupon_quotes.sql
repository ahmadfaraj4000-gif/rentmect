-- Only a submitted code can be quoted. A preview never consumes a redemption.
create function public.available_booking_coupon(p_code text) returns public.discount_codes
language plpgsql stable security definer set search_path=public as $$
declare c discount_codes;
begin
 select * into c from discount_codes where lower(code)=lower(trim(p_code)) and active
 and (starts_at is null or starts_at<=current_date) and (expires_at is null or expires_at>=current_date)
 and (max_redemptions is null or redemption_count<max_redemptions)
 and (not promotion_only or exists(select 1 from site_promotions p where p.discount_code_id=discount_codes.id and p.active
 and (p.starts_at is null or p.starts_at<=now()) and p.ends_at>now()));
 if c.id is null then raise exception 'This coupon is invalid, expired, or fully used.'; end if;
 return c;
end $$;
revoke all on function public.available_booking_coupon(text) from public,anon,authenticated;

create function public.coupon_rental_savings(base numeric,c public.discount_codes) returns numeric
language sql immutable set search_path='' as $$
 select least(base,round(case when c.discount_type='percentage' then base*c.amount/100 else c.amount end,2))
$$;

create function public.get_booking_coupon_quote(p_vehicle_id uuid,p_pickup_date date,p_return_date date,p_pickup_time text,p_return_time text,p_code text)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare q jsonb; c discount_codes; tier text; rentalkey text; rental numeric; tax numeric; dep numeric; total numeric; fees numeric;
begin
 q:=get_booking_quote(p_vehicle_id,p_pickup_date,p_return_date,p_pickup_time,p_return_time);
 if not (q->>'valid')::boolean then return q; end if;
 c:=available_booking_coupon(p_code);
 foreach tier in array array['','under_25_'] loop
   rentalkey:=case when tier='' then 'base_rental_total' else 'under_25_rental_total' end;
   rental:=(q->>rentalkey)::numeric;
   fees:=(q->>(tier||'total_due_today'))::numeric-rental-(q->>(tier||'tax_amount'))::numeric-(q->>(tier||'security_deposit'))::numeric;
   rental:=rental-coupon_rental_savings(rental,c);
   tax:=round(rental*(q->>'tax_rate')::numeric,2);
   dep:=case when c.waive_security_deposit then 0 else (q->>(tier||'security_deposit'))::numeric end;
   if c.waive_security_deposit and c.discount_type='percentage' and c.amount=100 then fees:=0; q:=q||jsonb_build_object('tourism_surcharge',0,'service_fee_total',0); end if;
   total:=round(rental+tax+fees+dep,2);
   q:=q||jsonb_build_object(rentalkey,rental,tier||'tax_amount',tax,tier||'security_deposit',dep,tier||'total_due_today',total);
 end loop;
 return q||jsonb_build_object('coupon_code',upper(c.code));
end $$;

create function public.book_trip_with_coupon(p_booking_id uuid,p_phone text,p_vehicle_id uuid,p_pickup_date date,p_pickup_time text,p_return_date date,p_return_time text,p_code text)
returns public.rentals language plpgsql security definer set search_path=public as $$
declare r rentals;
begin
 if auth.uid() is null then raise exception 'Sign in to book.'; end if;
 if p_booking_id is not null then r:=convert_website_hold_to_rental(p_booking_id,p_phone);
 else r:=create_rental_with_lock(p_vehicle_id,p_pickup_date,p_return_date,p_pickup_time,p_return_time); end if;
 r:=apply_customer_discount_to_rental(r.id,p_code);
 if upper(r.discount_code) is distinct from upper(trim(p_code)) then raise exception 'Review the coupon already applied to this rental.'; end if;
 return r;
end $$;
revoke all on function public.book_trip_with_coupon(uuid,text,uuid,date,text,date,text,text) from public,anon;
grant execute on function public.book_trip_with_coupon(uuid,text,uuid,date,text,date,text,text) to authenticated;
grant execute on function public.get_booking_coupon_quote(uuid,date,date,text,text,text) to anon,authenticated;

create table public.trip_coupon_reservations(
 request_id uuid primary key references public.rental_extension_requests(id) on delete cascade,
 coupon_id uuid not null references public.discount_codes(id), code text not null, original_quote jsonb not null,
 accepted_quote jsonb not null, released boolean not null default false
);
alter table public.trip_coupon_reservations enable row level security;
revoke all on public.trip_coupon_reservations from public,anon,authenticated;

create function public.discount_trip_quote(q jsonb,c public.discount_codes,rate numeric) returns jsonb
language plpgsql immutable set search_path=public as $$
declare base numeric:=(q->>'extension_rental_amount')::numeric; saving numeric:=coupon_rental_savings(base,c);
 tax numeric:=round((base-saving)*rate,2); extra numeric:=(q->>'deposit_increase_amount')::numeric;
 total numeric;
begin
 if c.waive_security_deposit then extra:=0; end if;
 total:=base-saving+tax+extra+coalesce((q->>'tourism_surcharge')::numeric,0);
 return q||jsonb_build_object('coupon_code',c.code,'coupon_savings',(q->>'extension_total_amount')::numeric-total,
 'extension_rental_amount',base-saving,'extension_tax_amount',tax,'extension_total_amount',total,'deposit_increase_amount',extra,
 'replacement_deposit_required',(q->>'deposit_carried_amount')::numeric+extra,
 'total_due',total+coalesce((q->>'previous_unpaid_balance')::numeric,0));
end $$;
revoke all on function public.discount_trip_quote(jsonb,public.discount_codes,numeric) from public,anon,authenticated;

create function public.preview_trip_coupon(p_rental_id uuid,p_requested_return_date date,p_requested_return_time text,p_switch boolean,p_code text)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare r rentals; c discount_codes; v jsonb; row_item jsonb; options jsonb:='[]'; rate numeric;
begin
 select * into strict r from rentals where id=p_rental_id and user_id=auth.uid();
 c:=available_booking_coupon(p_code);
 if p_switch then v:=preview_customer_vehicle_switch_continuation_v2(r.id,p_requested_return_date,p_requested_return_time);
 else v:=preview_customer_rental_extension_v2(r.id,p_requested_return_date,p_requested_return_time); end if;
 if jsonb_typeof(v->'quote')='object' then
   select pricing.rate into rate from ct_extension_pricing(r,r.vehicle_id,'same_vehicle_extension',p_requested_return_date,p_requested_return_time) pricing;
   v:=jsonb_set(v,'{quote}',discount_trip_quote(v->'quote',c,rate));
 end if;
 for row_item in select value from jsonb_array_elements(v->'recommended_vehicles') loop
   select pricing.rate into rate from ct_extension_pricing(r,(row_item->>'id')::uuid,'switch_car_continuation',p_requested_return_date,p_requested_return_time) pricing;
   options:=options||jsonb_build_array(jsonb_set(row_item,'{quote}',discount_trip_quote(row_item->'quote',c,rate)));
 end loop;
 return v||jsonb_build_object('recommended_vehicles',options);
end $$;

create function public.request_trip_with_coupon(p_rental_id uuid,p_requested_return_date date,p_requested_return_time text,p_customer_note text,p_vehicle uuid,p_code text,p_expected_total numeric)
returns public.rental_extension_requests language plpgsql security definer set search_path=public as $$
declare r rentals; c discount_codes; e rental_extension_requests; q jsonb; discounted jsonb; kind text; rate numeric;
begin
 select * into strict r from rentals where id=p_rental_id and user_id=auth.uid() for update;
 perform 1 from discount_codes where lower(code)=lower(trim(p_code)) for update;
 c:=available_booking_coupon(p_code);
 kind:=case when p_vehicle is null then 'same_vehicle_extension' else 'switch_car_continuation' end;
 q:=rentmect_build_extension_quote(r.id,coalesce(p_vehicle,r.vehicle_id),kind,p_requested_return_date,p_requested_return_time);
 select pricing.rate into rate from ct_extension_pricing(r,coalesce(p_vehicle,r.vehicle_id),kind,p_requested_return_date,p_requested_return_time) pricing;
 discounted:=discount_trip_quote(q,c,rate);
 if (discounted->>'extension_total_amount')::numeric is distinct from p_expected_total then raise exception 'The quote changed. Review the updated price.'; end if;
 if p_expected_total<0.50 then raise exception 'Contact the office to complete a trip change with less than $0.50 due.'; end if;
 if p_vehicle is null then e:=request_customer_rental_extension(r.id,p_requested_return_date,p_requested_return_time,p_customer_note,(q->>'daily_rate')::numeric);
 else e:=request_customer_vehicle_switch_continuation(p_rental_id=>r.id,p_replacement_vehicle_id=>p_vehicle,p_requested_return_date=>p_requested_return_date,p_requested_return_time=>p_requested_return_time,p_customer_note=>p_customer_note); end if;
 insert into trip_coupon_reservations(request_id,coupon_id,code,original_quote,accepted_quote) values(e.id,c.id,c.code,q,discounted);
 update discount_codes set redemption_count=redemption_count+1 where id=c.id;
 return e;
end $$;

create function public.apply_accepted_trip_coupon() returns trigger language plpgsql security definer set search_path=public as $$
declare d trip_coupon_reservations;
begin
 select * into d from trip_coupon_reservations where request_id=old.id and not released;
 if not found then return new; end if;
 if new.status in ('cancelled','rejected','expired') and old.payment_status is distinct from 'paid' then
   update discount_codes set redemption_count=greatest(0,redemption_count-1) where id=d.coupon_id;
   update trip_coupon_reservations set released=true where request_id=old.id;
 elsif new.status='approved_pending_payment' and old.status is distinct from new.status then
   if (d.original_quote->>'extension_total_amount')::numeric is distinct from new.extension_total_amount then
     raise exception 'The coupon quote changed. Request a new quote before approval.';
   end if;
   new.extension_rental_amount:=(d.accepted_quote->>'extension_rental_amount')::numeric;
   new.extension_tax_amount:=(d.accepted_quote->>'extension_tax_amount')::numeric;
   new.extension_total_amount:=(d.accepted_quote->>'extension_total_amount')::numeric;
   new.extension_deposit_amount:=(d.accepted_quote->>'deposit_increase_amount')::numeric;
   new.deposit_increase_amount:=new.extension_deposit_amount;
   new.replacement_deposit_required:=(d.accepted_quote->>'replacement_deposit_required')::numeric;
 end if;
 return new;
end $$;
create trigger zzzzz_apply_accepted_trip_coupon before update of status on public.rental_extension_requests
for each row when (old.status is distinct from new.status) execute function public.apply_accepted_trip_coupon();
revoke all on function public.preview_trip_coupon(uuid,date,text,boolean,text),public.request_trip_with_coupon(uuid,date,text,text,uuid,text,numeric),public.apply_accepted_trip_coupon() from public,anon,authenticated;
grant execute on function public.preview_trip_coupon(uuid,date,text,boolean,text),public.request_trip_with_coupon(uuid,date,text,text,uuid,text,numeric) to authenticated;
