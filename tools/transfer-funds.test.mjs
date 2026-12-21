import test from 'node:test';
import assert from 'node:assert/strict';
import {transfer} from '../supabase/functions/transfer-rental-funds/transfer.js';
const captures=[{intent:'pi_mock',cents:41126}];
const body={source:'s',target:'t',deposit:true,rent:true,reason:'mechanical',quote:{captures},key:'id'};
function harness({card={},state='succeeded',prior=false,denied=false,external=false}={}){
 const calls=[];
 const client={rpc:async()=>({error:denied,data:{targets:[{id:'t',quote:{captures:external?[]:captures}}],history:prior?[{id:'id'}]:[]}})};
 const db={rpc:async(name,p)=>{calls.push(p);return {data:p.k}}};
 const stripe={paymentIntents:{retrieve:async id=>{calls.push(id);return {status:state,currency:'usd',latest_charge:{paid:true,captured:true,amount_captured:41126,amount_refunded:0,payment_intent:id,...card}}}}};
 return {calls,run:(params={})=>transfer({...body,...params},'actor',client,db,stripe)};
}
test('transfer verifies original capture then posts only to locked database operation',async()=>{
 const h=harness();assert.deepEqual(await h.run(),{id:'id'});assert.equal(h.calls[0],'pi_mock');assert.equal(h.calls[1].staff,'actor');
});
test('external transfer and retry do not call Stripe',async()=>{
 for(const arg of [{external:true},{prior:true}]){const h=harness(arg);await h.run({quote:{captures:[]}});assert.equal(h.calls.length,1);assert.equal(h.calls[0].src,'s')}
});
test('stale or altered proof and insufficient staff permission never write',async()=>{
 for(const arg of [{denied:true},{}]){const h=harness(arg);await assert.rejects(h.run({quote:{captures:[]}}));assert.deepEqual(h.calls,[])}
});
test('expired, disputed, partial, refunded or uncaptured Stripe payments fail closed',async()=>{
 for(const arg of [{state:'canceled'},{state:'requires_capture'},{card:{captured:false}},{card:{disputed:true}},{card:{amount_refunded:1}},{card:{amount_captured:41125}}]){
 const h=harness(arg);await assert.rejects(h.run());assert.deepEqual(h.calls,['pi_mock'])}
});
