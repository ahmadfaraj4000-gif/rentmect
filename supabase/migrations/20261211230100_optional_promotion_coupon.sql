begin;

alter table public.site_promotions alter column coupon_code drop not null;

-- A campaign with no linked coupon advertises existing prices. Coded campaigns
-- continue through the existing discount validation and normalization.
drop trigger site_promotions_validate_discount on public.site_promotions;
create trigger site_promotions_validate_discount
before insert or update of coupon_code, discount_code_id, active on public.site_promotions
for each row when (new.discount_code_id is not null or new.coupon_code is not null)
execute function public.validate_site_promotion_discount();

commit;
