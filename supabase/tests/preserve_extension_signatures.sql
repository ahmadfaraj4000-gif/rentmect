-- Rollback-only fixtures. Exercise the same paths as the extension form and review dialog.
begin;
set request.jwt.claim.sub='11111111-1111-4111-8111-111111111111';
set request.jwt.claim.role='authenticated';
\ir fixtures/account_fixture.sql
create table if not exists public.trip_coupon_reservations(request_id uuid,original_quote jsonb,accepted_quote jsonb,released boolean default false);
do $test$
declare
 rid uuid; uid uuid; eid uuid; version text; customer_request boolean; q jsonb; e rental_extension_requests;
 original rentals; saved rentals; signed_copy text; recorded jsonb; day_count int;
begin
 foreach customer_request in array array[true,false] loop
  foreach version in array array['rentmect-master-v2026-12-01-extensions','legacy','paper:fixture',null] loop
   rid:=pg_temp.account_fixture(300,813.67);
   select user_id into uid from rentals where id=rid;
   signed_copy:=case when version like 'paper:%' then 'Signed on paper.' when version is not null then E'Synthetic signed rental\n\nOriginal terms' end;
   perform set_config('session_replication_role','replica',true);
   update rentals set agreement_signed=version is not null, agreement_version=version, agreement_snapshot=signed_copy,
     agreement_signature_name=case when version not like 'paper:%' then 'Synthetic' end,
     agreement_hash=case when version not like 'paper:%' then 'saved hash' end,
     agreement_signed_at=case when version not like 'paper:%' then now()-interval '2 days' end
     where id=rid returning * into original;
   if original.agreement_signed then
    insert into rental_step_completions(rental_id,user_id,step_key,completion_source,note)
     values(rid,uid,'agreement','admin_office_signature','Existing agreement');
   end if;
   if original.agreement_signature_name is not null then
    insert into rental_signatures(user_id,rental_id,signature_name,agreement_version,agreement_snapshot,signed_at)
     values(uid,rid,'Synthetic',version,signed_copy,original.agreement_signed_at);
   end if;
   perform set_config('session_replication_role','origin',true);
   select jsonb_agg(to_jsonb(s)) into recorded from rental_signatures s where rental_id=rid;
   q:=admin_preview_rental_extension(rid,current_date+3,'9:00 AM',69,'Agreed dates');
   if customer_request then
    insert into rental_extension_requests(rental_id,user_id,original_return_date,original_return_time,requested_return_date,requested_return_time,request_kind)
     select id,user_id,return_date,return_time,current_date+3,'9:00 AM','same_vehicle_extension' from rentals where id=rid returning id into eid;
    -- The request arrived after the admin preview but before confirmation.
    begin
     perform admin_apply_rental_extension(rid,current_date+3,'9:00 AM',69,'Agreed dates',gen_random_uuid(),q->>'revision');
     raise exception 'Manual confirmation bypassed customer request';
    exception when others then
     if sqlerrm not like 'The customer already submitted an extension request. Please approve or decline it%' then raise; end if;
    end;
    assert (select return_date=original.return_date from rentals where id=rid);
    insert into rental_documents(rental_id,user_id,document_type,status,insurance_packet_id,insurance_coverage_type,extension_request_id,file_path)
     values(rid,uid,'insurance','approved',gen_random_uuid(),'combined',eid,'synthetic');
    q:=admin_preview_extension_rate(eid,69);
    e:=admin_approve_extension_agreement(eid,69,'Agreed dates',(q->>'total_due')::numeric);
    assert e.status='approved' and e.payment_due_at is null;
   else
    perform admin_apply_rental_extension(rid,current_date+3,'9:00 AM',69,'Agreed dates',gen_random_uuid(),q->>'revision');
   end if;
   foreach day_count in array array[3,2,4] loop
    if day_count=2 then
     q:=admin_preview_rental_extension_revision(rid,current_date+2,'9:00 AM',69,'Revised dates');
     perform admin_apply_rental_extension_revision(rid,current_date+2,'9:00 AM',69,'Revised dates',gen_random_uuid(),q->>'revision');
    elsif day_count=4 then
     q:=admin_preview_rental_extension(rid,current_date+4,'9:00 AM',69,'Additional days agreed');
     perform admin_apply_rental_extension(rid,current_date+4,'9:00 AM',69,'Additional days agreed',gen_random_uuid(),q->>'revision');
    end if;
    select * into strict saved from rentals where id=rid;
    assert saved.return_date=current_date+day_count;
    assert (saved.agreement_signed,saved.agreement_signed_at,saved.agreement_signature_name,saved.agreement_version,saved.agreement_ip,saved.agreement_user_agent)
     is not distinct from (original.agreement_signed,original.agreement_signed_at,original.agreement_signature_name,original.agreement_version,original.agreement_ip,original.agreement_user_agent);
    assert (select exists(select from rental_step_completions where rental_id=rid and step_key='agreement'))=original.agreement_signed;
    assert (select jsonb_agg(to_jsonb(s)) from rental_signatures s where rental_id=rid) is not distinct from recorded;
    if version='rentmect-master-v2026-12-01-extensions' then
     assert starts_with(saved.agreement_snapshot, E'APPROVED EXTENSION ADDENDUM\nCurrent return: '||saved.return_date||' at 9:00 AM');
     assert substr(saved.agreement_snapshot,strpos(saved.agreement_snapshot,E'\n\n')+2)=signed_copy;
     assert saved.agreement_hash=encode(sha256(convert_to(saved.agreement_snapshot,'UTF8')),'hex');
    else
     assert (saved.agreement_snapshot,saved.agreement_hash) is not distinct from (original.agreement_snapshot,original.agreement_hash);
    end if;
   end loop;
  end loop;
 end loop;
end $test$;
rollback;
