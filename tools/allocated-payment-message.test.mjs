import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import{readFileSync}from'node:fs';import{stripTypeScriptTypes}from'node:module';
const code=stripTypeScriptTypes(readFileSync(new URL('../supabase/functions/_shared/allocated-payment-message.ts',import.meta.url),'utf8')).replace('export async','async');
function fixture(overrides={}){const context=vm.createContext({URL,URLSearchParams,Date,Intl,Error});vm.runInContext(code,context);let writes=0;class Query{constructor(t){this.t=t;this.filters=[];}select(){return this;}eq(k,v){this.filters.push(x=>x[k]===v);return this;}maybeSingle(){return Promise.resolve({data:overrides.offer||null});}single(){let data=this.t==='rentals'?{id:'rental',user_id:'customer'}:{id:'receipt',rental_id:'rental',funding_kind:'stripe',status:'pending',amount_cents:90000,result:{url:'https://checkout.stripe.com/synthetic'},created_at:new Date().toISOString(),...overrides};if(!this.filters.every(f=>f(data)))data=null;return Promise.resolve({data,error:null});}}return{run:(customer='customer')=>context.allocatedPaymentMessage({from:t=>new Query(t)},'receipt','rental',customer)};}
test('direct message uses server-verified amount and original checkout link',async()=>{const f=fixture();const r=await f.run();assert.equal(r.amount,'$900.00');assert.match(r.text,/https:\/\/checkout.stripe.com\/synthetic/);});
test('cannot send another customer a payment link',async()=>{await assert.rejects(fixture().run('other'),/does not belong/);});
for(const status of ['posted','cancelled','refunded'])test(`does not send ${status} collection`,async()=>{await assert.rejects(fixture({status}).run(),/no longer awaiting/);});
test('only Stripe HTTPS checkout links are permitted',async()=>{await assert.rejects(fixture({result:{url:'https://evil.example/checkout'}}).run(),/secure Stripe link/);});
test('old checkout must be checked before sending again',async()=>{await assert.rejects(fixture({created_at:'2026-01-01'}).run(),/expired link/);});

test('deferred collection directs the renter to the checklist with the exact request',async()=>{
 const result=await fixture({offer:{created_at:new Date().toISOString(),request:{amountCents:53114}}}).run();
 assert.equal(result.amount,'$531.14');
 assert.equal(result.url,'https://login.rentmect.com/?preview=1&resumeRental=rental&bookingRequest=receipt');
});
