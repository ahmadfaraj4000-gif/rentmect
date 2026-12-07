-- Record each confirmed payout once, even when a provider callback is replayed.
create table public.deposit_refund_message_keys (
  allocation_id uuid not null,
  released_amount numeric not null,
  primary key (allocation_id, released_amount)
);
alter table public.deposit_refund_message_keys enable row level security;
revoke all on public.deposit_refund_message_keys from public, anon, authenticated;

create function public.notify_customer_deposit_refund() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  recipient uuid;
  amount_text text := to_char(new.amount_released - coalesce(old.amount_released, 0), 'FM$999,999,990.00');
  notice text;
begin
  if new.payment_provider = 'stripe' and new.status = 'released' and new.refund_id is not null then
    notice := 'Your security deposit refund of ' || amount_text ||
      ' was issued to your original payment method. Please allow 5–7 business days for it to appear. Timing can vary by bank.';
  elsif new.payment_provider = 'local' then
    notice := 'Rent Me CT recorded a security deposit return of ' || amount_text || ' for your rental.';
  else
    return new;
  end if;

  select r.user_id into recipient from public.rentals r where r.id = new.holder_rental_id;
  if recipient is null then return new; end if;
  insert into public.deposit_refund_message_keys values (new.id, new.amount_released)
    on conflict do nothing;
  if found then
    insert into public.rental_messages (rental_id, user_id, sender_role, message, read_by_admin, read_by_client)
      values (new.holder_rental_id, recipient, 'admin', notice, true, false);
  end if;
  return new;
end;
$$;
revoke all on function public.notify_customer_deposit_refund() from public, anon, authenticated;
create trigger customer_deposit_refund_notice after update of amount_released on public.rental_deposit_allocations
for each row when (new.amount_released > coalesce(old.amount_released, 0))
execute function public.notify_customer_deposit_refund();
