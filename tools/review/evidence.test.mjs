import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {start,sql} from './postgres.mjs'

test('Evidence migration in an isolated PostgreSQL instance', async t=>{
 const {rental,assignment,customer,admin}=start()
 const id=randomUUID()
 const append=({key=id,actor=customer,role='customer',revision=0,value=1,vehicle=assignment}={})=>
  `select public.append_rental_evidence('${key}','${rental}','${vehicle}','${actor}','${role}',${revision},'Photo saved','{"index":${value}}')`
 for(const role of ['anon','authenticated']){
  await t.test(role+' cannot append or read evidence directly',()=>{
   for(const query of [append(),'select * from rental_evidence_events','select * from rental_evidence_files'])
    assert.throws(()=>sql('set role '+role+';'+query),/permission denied/)
  })
 }
 await t.test('rejects wrong owner, rental assignment and staff role',()=>{
  assert.throws(()=>sql(append({actor:admin})),/Wrong rental owner/)
  assert.throws(()=>sql(append({vehicle:randomUUID()})),/no rows/)
  assert.throws(()=>sql(append({role:'admin'})),/Staff required/)
 })
 await t.test('duplicate retries do not duplicate evidence or permit changes',()=>{
  for(let i=0;i<2;i++) assert.equal(sql('set role service_role;'+append()),'1')
  assert.throws(()=>sql(append({value:2})),/Request changed/)
  assert.throws(()=>sql(append({key:randomUUID()})),/Rental changed/)
  assert.equal(sql('select count(*) from rental_evidence_events'),'1')
 })
 await t.test('rollback preserves the previous revision',()=>{
  sql('begin;'+append({key:randomUUID(),revision:1})+';rollback;')
  assert.equal(sql('select max(revision) from rental_evidence_events'),'1')
 })
})
