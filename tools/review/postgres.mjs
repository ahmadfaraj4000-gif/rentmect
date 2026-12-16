import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gunzipSync} from 'node:zlib'
const bin=process.env.PG_BINDIR||'/opt/homebrew/opt/postgresql@17/bin'
const base=mkdtempSync(join(tmpdir(),'rental-review-'))
function call(command,args,input){
 const r=spawnSync(join(bin,command),args,{input,encoding:'utf8',maxBuffer:20*1024*1024})
 if(r.status!==0)throw Error(r.stderr?.slice(-600)||r.error?.message)
 return r.stdout.trim()
}
export function sql(q){
 return call('psql',['-XAtq','-v','ON_ERROR_STOP=1','-h',base,'-d','postgres'],q)
}
export function start({migrate=true}={}){
 call('initdb',['-D',base+'/db','-A','trust','--no-locale','--encoding=UTF8'])
 call('pg_ctl',['-D',base+'/db','-l',base+'/log','-o',"-k "+base+" -h ''",'start'])
 process.on('exit',()=>{call('pg_ctl',['-D',base+'/db','-m','fast','stop']);rmSync(base,{recursive:true})})
 for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>process.exit(0))
 sql('create role anon;create role authenticated;create role service_role bypassrls;create role supabase_auth_admin;create role supabase_storage_admin;create role authenticator;create role dashboard_user;create role supabase_admin;create role postgres;\n'+gunzipSync(readFileSync('supabase/tests/fixtures/discount_full_schema.sql.gz')).toString())
 if(migrate) sql(readFileSync('supabase/migrations/20261216020000_rental_evidence.sql','utf8'))
 const [rental,assignment,customer]=sql(readFileSync('supabase/tests/fixtures/account_fixture.sql','utf8')+
 "create temp table example as select pg_temp.account_fixture() rid; select r.id,a.id,r.user_id from example join rentals r on r.id=rid join rental_vehicle_assignments a on a.rental_id=r.id;").split('\n').pop().split('|')
 const admin='11111111-1111-4111-8111-111111111111'
 return {rental,assignment,customer,admin}
}
