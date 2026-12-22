import {start,sql} from './postgres.mjs'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'

test('private pickup and return media preserve staff boundaries',()=>{
 const {rental,admin,customer}=start()
 const migration=name=>readFileSync('supabase/migrations/'+name+'.sql','utf8')
 const staff=migration('20261123230000_rental_inspection_photos')
 sql(staff.slice(0,staff.indexOf('insert into public.rental_operations_staff'))+
   "insert into public.rental_operations_staff values('"+admin+"','Ancona');"+
   staff.slice(staff.indexOf('create function')))
 sql(migration('20261124015000_delete_inspection_photos'))
 sql(migration('20261222170000_inspection_media'))
 assert.equal(sql("select not public and file_size_limit=52428800 and allowed_mime_types @> array['video/quicktime','video/mp4','video/webm','image/jpeg'] from storage.buckets where id='rental-inspections'"),'t')
 sql('grant usage on schema storage to authenticated; grant select,insert,delete on storage.objects to authenticated;grant select on public.profiles,public.rentals to authenticated;alter table storage.objects enable row level security;')
 const as=id=>"set role authenticated;set request.jwt.claim.sub='"+id+"';"
 const add=(stage,staff,type)=>"insert into storage.objects(bucket_id,name) values('rental-inspections','"+rental+"/"+stage+"/"+staff+"-'||gen_random_uuid()||'."+type+"');"
 for(const stage of ['pickup','return'])for(const type of ['mp4','mov','webm','jpg'])sql(as(admin)+add(stage,'Ancona',type))
 const count="select count(*) from storage.objects where bucket_id='rental-inspections'"
 assert.equal(sql(as(admin)+count),'8')
 assert.equal(sql(as(customer)+count),'0')
 for(const command of [as(customer)+add('pickup','Ancona','mov'),as(admin)+add('pickup','Jennifer','mov'),as(admin)+add('wrong','Ancona','mp4'),as(admin)+add('return','Ancona','html')])
   assert.throws(()=>sql(command),/row-level security/)
 sql(as(admin)+"set storage.allow_delete_query='true';delete from storage.objects where bucket_id='rental-inspections' and name like '%.mov'")
 assert.equal(sql(as(admin)+count),'6')
})
