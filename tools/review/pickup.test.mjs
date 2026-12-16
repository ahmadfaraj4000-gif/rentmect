import {start,sql} from './postgres.mjs'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import {views} from '../../rentmect-client-portal/src/workspace/rental.js'
test('Paid pickup lifecycle with the actual migration',async t=>{
 const {rental,customer,assignment,admin}=start()
 // The archived test schema predates the operations staff function.
 const staff=readFileSync('supabase/migrations/20261123230000_rental_inspection_photos.sql','utf8')
 sql(staff.slice(staff.indexOf('create table'),staff.indexOf('insert into public.rental_operations_staff'))+
 "insert into public.rental_operations_staff values('"+admin+"','Fixture');"+
 staff.slice(staff.indexOf('create function'),staff.indexOf('insert into storage.buckets')))
 sql(readFileSync('supabase/migrations/20261216030000_customer_pickup_reports.sql','utf8'))
 sql(readFileSync('supabase/migrations/20261216040000_paid_pickup_access.sql','utf8'))
 const user=(q,actor=customer)=>sql("set role authenticated; set request.jwt.claim.sub='"+actor+"';"+q)
 const read=()=>"select public.read_pickup_report('"+rental+"');"
 const change=(fields)=>sql("set session_replication_role=replica;update rentals set "+fields+" where id='"+rental+"';")
 const draft={photos:{},marks:[],clear:false}
 const write=(revision,sign=false)=>user("select public.save_pickup_report('"+rental+"','"+assignment+"',"+revision+",'"+JSON.stringify(draft)+"',"+sign+");")
 change("status='document_review'")
 sql("update rental_vehicle_assignments set assigned_until=now()+interval '7 days' where id='"+assignment+"'")
 assert.throws(()=>write(0),/Pickup unavailable/)
 change("payment_status='paid',paid_at=now()")
 assert.equal(user(read(),randomUUID()),'')
 assert.equal(JSON.parse(user(read())).revision,0)
 // Isolate the new trigger from historical fixture release guards.
 sql("alter table public.rentals enable always trigger require_customer_pickup")
 sql("insert into pickup_rollout(new_rentals_from) values(now()+interval '1 day')")
 change("status='active'")
 change("status='ready_for_pickup'")
 sql("update pickup_rollout set new_rentals_from=now()-interval '1 day'")
 assert.throws(()=>change("status='active'"),/photos and signature are required/)
 assert.throws(()=>write(0,true),/Complete all/)
 for(const view of views){
  const path=rental+'/'+assignment+'/'+randomUUID()+'.jpg'
  assert.equal(user("select public.pickup_file_allowed('"+path+"',true)"),'t')
  assert.equal(user("select public.pickup_file_allowed('"+path+"',true)",randomUUID()),'f')
  sql("insert into storage.objects(bucket_id,name) values('customer-pickup','"+path+"')")
  draft.photos[view]=path
 }
 assert.equal(JSON.parse(write(0)).revision,1)
 assert.throws(()=>write(0),/Report changed/)
 draft.marks=[{side:'Exterior',x:20,y:50,note:'Paint scratch',severity:'Minor',area:'Hood'}]
 Object.assign(draft,{signer:'Test customer',fuel:'Full',mileage:10412})
 const signed=JSON.parse(write(1,true))
 assert.equal(signed.report.signature.name,draft.signer)
 assert.throws(()=>write(2),/Report changed/)
 assert.equal(user("select public.pickup_file_allowed('"+draft.photos.Front+"',true)"),'f')
 change("status='active'")
 assert.equal(user(read()),'')
 assert.equal(JSON.parse(user(read(),admin)).signedAt,signed.signedAt)
})
