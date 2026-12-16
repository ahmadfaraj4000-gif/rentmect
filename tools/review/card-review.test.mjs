// Local fixture, no remote connection. Compare identical reads around the pending migration.
import {readFileSync} from 'node:fs'
import {start,sql} from './postgres.mjs'
const {rental,customer,admin}=start({migrate:false})
for(const path of readFileSync('tools/test-flexible-payments-full-schema.py','utf8').matchAll(/'(supabase\/migrations\/[^']+\.sql)'/g)){
 sql(readFileSync(path[1],'utf8'))
}
const staff=readFileSync('supabase/migrations/20261123230000_rental_inspection_photos.sql','utf8')
sql(staff.slice(staff.indexOf('create table'),staff.indexOf('insert into public.rental_operations_staff'))+
 staff.slice(staff.indexOf('create function'),staff.indexOf('insert into storage.buckets')))
sql(readFileSync('supabase/migrations/20261216050000_rental_services.sql','utf8'))
sql(readFileSync('supabase/migrations/20261114020000_rental_card_workflow_summary.sql','utf8').split('do $$')[0]+';commit;')
sql(readFileSync('supabase/migrations/20261216080000_rental_card_review.sql','utf8'))
console.log(sql("insert into rental_operations_staff values('"+admin+"','Fixture');set request.jwt.claim.sub='"+admin+"'; set role authenticated;select admin_rental_card_summary(id)->'additional_drivers',staff_vehicle_inspection(id,vehicle_id) from rentals where id='"+rental+"'"))
import assert from 'node:assert/strict'
const as=(actor,q)=>sql("set request.jwt.claim.sub='"+actor+"'; set role authenticated;"+q)
const query="select admin_rental_card_summary(id)->'additional_drivers' from rentals where id='"+rental+"'"
sql(`insert into rental_services(rental_id,actor,kind,details,status)
values ('${rental}','${customer}','driver','{"name":"Test Driver","license":"private","expiry":"2099-01-01"}','pending')`)
assert.deepEqual(JSON.parse(as(admin,query)),[{name:'Test Driver',status:'pending'}])
as(admin,"select review_rental_driver(id,true) from rental_services where rental_id='"+rental+"'")
assert.equal(JSON.parse(as(admin,query))[0].status,'approved')
const call=(args='')=>"select staff_vehicle_inspection(id,vehicle_id"+args+") from rentals where id='"+rental+"'"
const mark=stage=>call(`,'{"stage":"${stage}","side":"Interior","x":44,"y":33,"area":"Console","note":"Scratch","severity":"Minor"}'`)
assert.throws(()=>as(customer,mark('pickup')),/operations access/)
const pickup=JSON.parse(as(admin,mark('pickup')))[0]
assert.equal(pickup.area,'Console')
assert.equal(JSON.parse(as(admin,mark('return'))).length,2)
assert.equal(JSON.parse(as(admin,call(",null,'"+pickup.id+"'")))[0].stage,'return')
assert.throws(()=>as(admin,mark('unexpected')),/unexpected, Interior/)
console.log('Driver summary, permission and inspection checks passed')
