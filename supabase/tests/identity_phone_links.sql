begin;
do $$
declare u uuid:=gen_random_uuid(); a record;
begin
 perform set_config('session_replication_role','replica',true);
 insert into auth.users(id) values(u);
 insert into profiles(id,role,phone,phone_verified,phone_verification_method,identity_verification_status,stripe_identity_verification_session_id)
 values(u,'customer','+18605550101',true,'twilio_verify','requires_input','vs_test_fake');
 perform set_config('session_replication_role','origin',true);
 select * into strict a from reserve_identity_phone_link(u,repeat('a',64));
 if a.phone <> '+18605550101' or a.expires_at <> now()+interval '15 minutes' then raise exception 'Issue failed'; end if;
 begin
 perform reserve_identity_phone_link(u,repeat('b',64));
 raise exception 'Duplicate sent';
 exception when others then if sqlerrm not like 'Please wait%' then raise; end if; end;
 if not consume_identity_phone_link(repeat('a',64)) or consume_identity_phone_link(repeat('a',64)) then raise exception 'Single-use failed'; end if;
 update identity_phone_links set used_at=null,expires_at=now() where user_id=u;
 if consume_identity_phone_link(repeat('a',64)) then raise exception 'Expired link consumed'; end if;
 update identity_phone_links set expires_at=now()+interval '15 minutes',session_id='vs_old' where user_id=u;
 if consume_identity_phone_link(repeat('a',64)) then raise exception 'Superseded session consumed'; end if;
 update identity_phone_links set session_id='vs_test_fake',phone='+18605550102' where user_id=u;
 if consume_identity_phone_link(repeat('a',64)) then raise exception 'Changed phone accepted'; end if;
 if has_function_privilege('authenticated','reserve_identity_phone_link(uuid,text)','execute') or has_table_privilege('anon','identity_phone_links','select') then raise exception 'Access leak'; end if;
end $$;
rollback;
