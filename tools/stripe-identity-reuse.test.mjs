// Run with Node 22.13+ to exercise the actual Edge Function with stubbed providers.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';

const code = stripTypeScriptTypes(readFileSync('supabase/functions/stripe-web-hook/index.ts','utf8'));
const body = code.slice(code.indexOf('function normalizedDateOfBirth'), code.indexOf('async function handleIdentityVerification'));
function setup({matched=true, session={}, profile={}, denied=false, proof=false, day=1}={}) {
  const record = {identity_verification_status:'verified', stripe_identity_verification_session_id:'vs',
    date_of_birth:'1990-01-01', ...profile};
  const base = {id:'vs', metadata:{user_id:'u',purpose:'renter_identity'}, client_reference_id:'u',
    status:'verified', livemode:true, ...session};
  let reads=0;
  const provider = retrieve => ({identity:{verificationSessions:{retrieve}}});
  const db = {
    rpc:async (name,args)=>{
      assert.equal(name,'has_verified_stripe_identity');
      assert.deepEqual(args,{p_user:'u',p_session:'vs',p_live:true});
      return {data:matched};
    },
    from(table){
      return {
        select(){return this},eq(){return this},neq(){return this},
        single:async()=>({data:record}),maybeSingle:async()=>({data:proof}),
        update(values){assert.equal(table,'profiles'); Object.assign(record,values);return this},
      };
    }
  };
  const check = new Function('stripe','stripeSecretKey','identityResultsStripe','adminClient',
    'IDENTITY_RESULTS_ACCESS_ERROR','writeIdentityAudit',body+'\nreturn requireMatchingStoredIdentity;')(
    provider(async()=>base),'sk_live_mock',provider(async()=>{
      reads++;
      if(denied)throw {statusCode:403};
      return {...base,verified_outputs:{dob:{year:1990,month:1,day}}};
    }),db,'identity_results_access_required',async()=>{});
  return {record, run:rental=>check('u',rental), reads:()=>reads};
}

test('returning verified renter needs no restricted DOB read', async()=>{
  const t=setup({denied:true});
  assert.equal(await t.run(),'stripe');
  assert.equal(t.reads(),0);
});
test('fresh comparison still checks DOB and blocks mismatches',async()=>{
  const t=setup({matched:false});
  assert.equal(await t.run(),'stripe');
  assert.equal(t.reads(),1);
  await assert.rejects(setup({matched:false,day:2}).run(),/birthday/);
});
test('permission denial without proof stays blocked with actionable guidance',async()=>{
  const t=setup({matched:false,denied:true});
  await assert.rejects(t.run(),/Do not submit your ID again/);
  assert.equal(t.record.identity_verification_status,'configuration_required');
});
test('wrong owner, mode, redaction and canceled sessions cannot reuse verification',async()=>{
  for(const session of [{client_reference_id:'other'},{livemode:false},{redaction:{status:'processing'}},{status:'canceled'}]){
    await assert.rejects(setup({session}).run(),/identity|Identity/);
  }
});
test('manual identity requires this booking’s staff proof',async()=>{
  const profile={identity_verification_method:'admin_in_person',identity_verified_by:'staff',
    identity_verified_at:'today',stripe_identity_verification_session_id:null};
  const rental={booking_source:'admin_manual',user_id:'u',merchant_id:null,id:'r'};
  assert.equal(await setup({profile,proof:true}).run(rental),'admin_in_person');
  await assert.rejects(setup({profile}).run(rental),/incomplete/);
});
