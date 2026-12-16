import {start,sql} from './postgres.mjs'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const {rental:r,customer:u,admin:a}=start()
sql(readFileSync('supabase/migrations/20261216050000_rental_services.sql','utf8'))
const as=id=>"set request.jwt.claim.sub='"+id+"'; set request.jwt.claim.role='authenticated'; set role authenticated;"
const run=q=>sql(as(u)+q)
sql(`set session_replication_role=replica; update rentals set status='pending',payment_status='pending',billable_days=3 where id='${r}'`)
assert.throws(()=>sql(as('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')+`select rental_toll_plan('${r}')`),/Permission/)
const book=`select rental_toll_plan('${r}','Daily',29.97)`
assert.equal(JSON.parse(run(book)).amount,29.97)
assert.throws(()=>run(book),/changed/)
sql(`set session_replication_role=replica;update rental_charge_items set status='paid' where charge_type='toll_package';`)
for(const [i,n] of [10,25,2].entries()){
 sql(`set session_replication_role=replica; insert into tollspot_transactions(tollspot_transaction_id,rental_id,occurred_at,toll_amount) values('test${i}','${r}',now(),${n}); set session_replication_role=origin;
 insert into rental_charge_items(rental_id,user_id,name,charge_type,amount,taxable,total_amount,status,source_type,source_reference)
 values('${r}','${u}','crossing','toll',${n},false,${n},'pending','tollspot','test${i}')`)
}
assert.equal(sql("select string_agg(status||round(total_amount,2),',' order by source_reference) from rental_charge_items where source_type='tollspot'"),'waived10.00,pending15.02,pending2.00')
sql(`select issue_document_link('${r}','${u}','${a}','test')`)
const pair=`select submit_document_pair('test','${u}/license/a.jpg','${u}/insurance/b.jpg')`
assert.throws(()=>run(pair),/permission/)
sql(pair)
assert.throws(()=>sql(pair),/unavailable/)
const prefix=r+'/'+u+'/driver/'
const d={name:'Example',birth:'1990-01-01',phone:'5551111111',state:'CT',expiry:'2099-01-01',license:'123',policy:'ABC',licenseFile:prefix+'a',insuranceFile:prefix+'b'}
run(`insert into storage.objects(bucket_id,name) values('rental-services','${prefix}a'),('rental-services','${prefix}b')`)
const driver=run(`select save_rental_service('${r}','driver','${JSON.stringify(d)}')`)
const approve=`select review_rental_driver('${driver}',true)`
assert.throws(()=>run(approve),/Permission/)
sql(as(a)+approve)
assert.equal(run("select status from rental_services where kind='driver'"),'approved')
console.log('Services passed')
