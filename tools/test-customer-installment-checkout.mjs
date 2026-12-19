import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { chargeCollectionCents } from '../supabase/functions/_shared/charge-collection-amount.js';

const source = readFileSync(new URL('../supabase/functions/stripe-web-hook/index.ts', import.meta.url), 'utf8');
const handlers = stripTypeScriptTypes([
  source.slice(source.indexOf('async function reusableCheckout('), source.indexOf('function identityReturnUrl(')),
  source.slice(source.indexOf('function clientPaymentBlockers('), source.indexOf('async function requireBookingSteps(')),
  source.slice(source.indexOf('const bookingCheckoutFields ='), source.indexOf('async function createAdminRentalChargeCheckout(')),
].join('\n'));

function fixture(options = {}) {
  const calls = [];
  const rental = { id: 'rental', user_id: 'customer', status: 'active', payment_status: 'partially_paid', agreement_signed: true, ...options.rental };
  const installment = { id: 'installment', rental_id: rental.id, user_id: 'customer', charge_type: 'rental_installment', status: 'checkout_open', total_amount: 513.67, stripe_checkout_session_id: 'cs_existing', created_at: new Date().toISOString(), ...options.installment };
  const balance = { id: 'balance', rental_id: rental.id, user_id: 'customer', charge_type: 'rental_amendment', status: 'pending', total_amount: 513.67, ...options.balance };
  const charges = [balance, ...(options.noInstallment ? [] : [installment])];
  let retrieved = 0;
  const session = { id: 'cs_existing', status: 'open', payment_status: 'unpaid', mode: 'payment', currency: 'usd', amount_total: 51367, url: 'https://checkout.stripe.com/existing', metadata: { target_type: 'charge', charge_id: installment.id, rental_id: rental.id, user_id: 'customer' }, ...options.session };
  class Query {
    constructor(table) { this.table = table; this.filters = []; }
    select() { return this; }
    eq(k,v) { this.filters.push(row => row[k] === v); return this; }
    is(k,v) { this.filters.push(row => v === null ? row[k] == null : row[k] === v); return this; }
    in(k,v) { this.filters.push(row => v.includes(row[k])); return this; }
    order() { return this; } limit() { return this; }
    single() { this.one = true; return this; } maybeSingle() { this.one = true; return this; }
    update(values) { this.values = values; return this; }
    then(resolve,reject) {
      const rows = (this.table === 'rentals' ? [rental] : charges).filter(row => this.filters.every(f => f(row)));
      if (this.values) { calls.push(['update', this.table]); rows.forEach(row => Object.assign(row, this.values)); }
      return Promise.resolve({ data: this.one ? rows[0] : rows, error: null }).then(resolve,reject);
    }
  }
  const context = vm.createContext({ chargeCollectionCents, crypto,
    Date, missingBookingSteps:async()=>[], requireBookingSteps:async()=>{}, resumeAllocatedCheckout:async()=>null, HttpError: Error, assertPaymentCreationEnabled() {}, cents: v => Math.round(Number(v)*100),
    checkoutUrls: () => ({successUrl:'https://example.test/success',cancelUrl:'https://example.test/cancel'}),
    adminClient: { from: table => new Query(table), rpc: async (name,args) => {
      calls.push(['rpc',name]);
      if (name === 'retire_expired_stripe_rental_installment') { installment.status = 'waived'; return {data: true}; }
      if (name === 'sync_rental_remaining_balance') return {data:{balance_due: options.due ?? 513.67}, error: options.settlementError};
      throw new Error(`Unexpected RPC ${name}`);
    }},
    stripe: { paymentIntents: {retrieve: async () => ({status: options.intentStatus})}, checkout: { sessions: {
      retrieve: async () => { calls.push(['retrieve']); retrieved++; if (options.providerError) throw new Error('Stripe unavailable'); return retrieved > 1 && options.sessionAfter ? {...session,...options.sessionAfter} : session; },
      expire: async () => { calls.push(['expire']); },
      create: async params => {calls.push(['create',params.line_items[0].price_data.unit_amount]); return {id:'cs_new',url:'https://checkout.stripe.com/new'};},
    }}},
  });
  vm.runInContext(handlers, context);
  return { calls, run: (route = 'rental', user = 'customer') => route === 'rental'
    ? context.createRentalCheckout({}, {rentalId:'rental'}, user)
    : context.createRentalChargeCheckout({}, {chargeId:'balance'}, user) };
}
for (const route of ['rental','charge']) {
  test(`${route}: customer resumes the existing $513.67 session without a second checkout`, async () => {
    const f = fixture(); const result = await f.run(route);
    assert.equal(result.sessionId,'cs_existing'); assert.equal(result.targetId,'installment');
    assert.equal(result.reused,true); assert.equal(result.balanceAfterPayment,0);
    assert.equal(f.calls.some(([name]) => ['create','expire','update'].includes(name)),false);
  });
  test(`${route}: wrong customer cannot access the payment link`, async () => {
    const f = fixture(); await assert.rejects(f.run(route,'other'),/does not belong/); assert.deepEqual(f.calls,[]);
  });
  test(`${route}: unsigned agreement cannot resume an installment`, async () => {
    const f = fixture({rental:{agreement_signed:false}}); await assert.rejects(f.run(route),/Sign the revised/);
    assert.equal(f.calls.some(([name]) => name === 'create'),false);
  });
  test(`${route}: expired installment retires and normal balance checkout continues`, async () => {
    const f = fixture({session:{status:'expired',url:null}}); const result=await f.run(route);
    assert.equal(result.sessionId,'cs_new'); assert.ok(f.calls.some(([name,rpc])=>name==='rpc' && rpc==='retire_expired_stripe_rental_installment'));
    assert.deepEqual(f.calls.filter(([name])=>name==='create'),[['create',51367]]);
  });
}
test('a smaller authorized installment preserves its amount and remaining balance',async()=>{
  const f=fixture({installment:{total_amount:200},session:{amount_total:20000}}); const result=await f.run();
  assert.equal(result.installment,true); assert.equal(result.installmentAmount,200); assert.equal(result.balanceAfterPayment,313.67);
});
for (const [label,options,pattern] of [
  ['amount exceeds current due',{due:400},/no longer matches/],
  ['settled invoice',{due:0},/no longer matches/],
  ['wrong Stripe amount',{session:{amount_total:48300}},/could not be verified/],
  ['wrong currency',{session:{currency:'eur'}},/could not be verified/],
  ['wrong session owner',{session:{metadata:{target_type:'charge',charge_id:'installment',rental_id:'rental',user_id:'other'}}},/could not be verified/],
  ['wrong charge',{session:{metadata:{target_type:'charge',charge_id:'other',rental_id:'rental',user_id:'customer'}}},/could not be verified/],
  ['captured payment',{session:{status:'complete',payment_status:'paid'}},/completed an administrator/],
  ['processing intent',{installment:{stripe_payment_intent_id:'pi_processing'},intentStatus:'processing'},/processing or captured/],
  ['starting checkout',{installment:{stripe_checkout_session_id:null}},/still being prepared/],
  ['payment completes during handoff',{sessionAfter:{status:'complete',payment_status:'paid'}},/received and is being confirmed/],
  ['session expires during handoff',{sessionAfter:{status:'expired'}},/link has closed/],
  ['Stripe unavailable',{providerError:true},/Stripe unavailable/],
  ['settlement unavailable',{settlementError:{message:'Balance unavailable'}},/Balance unavailable/],
  ['cancelled rental',{rental:{status:'cancelled'}},/Cancelled rentals/],
]) test(`${label} never returns or creates another checkout`,async()=>{
  const f=fixture(options); await assert.rejects(f.run('charge'),pattern);
  assert.equal(f.calls.some(([name])=>['create','expire','update'].includes(name)),false);
});
test('unrelated fees are not silently redirected to an invoice installment',async()=>{
  const f=fixture({balance:{charge_type:'fuel'}}); await assert.rejects(f.run('charge'),/administrator-started/);
});
test('normal balance checkout still works without an installment',async()=>{
  const f=fixture({noInstallment:true}); const result=await f.run(); assert.equal(result.sessionId,'cs_new');
  assert.deepEqual(f.calls.filter(([name])=>name==='create'),[['create',51367]]);
});

test('the admin coupon survives Identity and Stripe confirms the discounted total', async () => {
  const rental = {id:'rental',user_id:'customer',vehicles:{name:'Van'},source_pending_booking_id:'hold',
    rental_total:85,tax_amount:5.40,security_deposit:300,discount_code:'HOLIDAY15',discount_amount:15};
  let reportedDiscount = 1500;
  let expired = false;
  const ctx = vm.createContext({URL,crypto,TextEncoder,cents:v=>Math.round(v*100),moneyDescription:String,
    stripe:{coupons:{retrieve:async()=>({currency:'usd',amount_off:1500,valid:true})},
      checkout:{sessions:{create:async p=>({id:'cs_discount',metadata:p.metadata,amount_total:39040,
        total_details:{amount_discount:reportedDiscount}}),expire:async()=>{expired=true;}}}}});
  vm.runInContext(handlers,ctx);
  const params = (r,url) => ctx.bookingCheckoutParams(r,'customer@example.test',ctx.bookingAmount(r),url,'',true);
  const before = params({...rental,discount_code:null,discount_amount:0,rental_total:100},'https://example.test/?identity=return');
  const after = params(rental,'https://example.test/?payment=stripe_success');
  assert.equal(after.line_items[0].price_data.unit_amount,40540);
  assert.equal(after.discounts[0].coupon,'rentmect-HOLIDAY15-usd-1500');
  assert.notEqual(await ctx.bookingFingerprint(before,rental),await ctx.bookingFingerprint(after,rental));
  assert.equal(await ctx.bookingFingerprint(after,rental),await ctx.bookingFingerprint(params(rental,'https://example.test/?identity=return'),rental));
  assert.equal((await ctx.createBookingSession(after,rental,'key')).amount_total,39040);
  reportedDiscount=0;
  await assert.rejects(ctx.createBookingSession(after,rental,'key'),/could not confirm/);
  assert.equal(expired,true);
});

for (const target of ['extension','charge','allocated_payment']) {
  test(`existing staff or customer ${target} checkout becomes an on-site payment for the same amount`,async()=>{
    const meta={target_type:target,user_id:'customer',rental_id:'rental',charge_id:'item',receipt_id:'item',extension_request_id:'item'};
    const old={id:'cs_old',client_reference_id:'item',metadata:meta,status:'open',payment_status:'unpaid',currency:'usd',amount_total:4500};
    const replacement={id:'cs_new',client_secret:'secret',amount_total:4500};
    const calls=[];
    const query={update(v){assert.equal(v.stripe_checkout_session_id,'cs_new');return this;},eq(){return this;},in(){return this;},select(){return this;},maybeSingle(){calls.push('bound');return {data:{id:'item'}};}};
    const ctx=vm.createContext({Deno:{env:{get:()=> 'pk_test_fixture'}},adminClient:{from:()=>query},stripe:{checkout:{sessions:{
      retrieve:async()=>old,listLineItems:async()=>({data:[{amount_total:4500,description:'Trip payment'}]}),
      create:async params=>{assert.equal(params.ui_mode,'custom');assert.equal(params.line_items[0].price_data.unit_amount,4500);assert.equal(params.metadata,meta);calls.push('created');return replacement;},
      expire:async()=>{calls.push('expired');},
    }}}});vm.runInContext(handlers,ctx);
    await assert.rejects(ctx.inlineOwnedCollection('cs_old',{id:'other',email:'other@example.test'},'https://example.test'),/changed/);assert.deepEqual(calls,[]);
    const result=await ctx.inlineOwnedCollection('cs_old',{id:'customer',email:'renter@example.test'},'https://example.test');
    assert.equal(result.amountCents,4500);assert.equal(result.clientSecret,'secret');assert.deepEqual(calls,['created','expired','bound']);
  });
}

const identityHandler = stripTypeScriptTypes(source.slice(source.indexOf('async function requireMatchingStoredIdentity('),
  source.indexOf('async function handleIdentityVerification(')));

function manualCheckout({ missing = [], booking = {}, profile = {}, proof = {}, request = false, combinedBookingCents, paid = false } = {}) {
  const calls = [];
  const tables = {
    rentals: [{ id:'r1', user_id:'u1', booking_source:'admin_manual', merchant_id:null, payment_status:'pending',
      agreement_signed:true, vehicle_id:'v1', rental_total:100, ...booking }],
    profiles: [{ id:'u1', date_of_birth:'1990-01-01', phone_verified:true, identity_verification_method:'admin_in_person',
      identity_verified_by:'staff', identity_verified_at:'time', identity_verification_status:'verified', ...profile }],
    rental_step_completions: [{ rental_id:'r1', user_id:'u1', step_key:'identity', completion_source:'admin_in_person',
      completed_by:'staff', completed_at:'time', ...proof }],
    rental_documents: [{ user_id:'u1', document_type:'license', status:'approved' }],
    booking_payment_requests: [{id:'offer',rental_id:'r1',user_id:'u1',request:{}}]
  };
  const adminClient = {
    from(table) {
      let rows = tables[table];
      return { select(){return this;}, eq(k,v){rows=rows.filter(r=>r[k]===v);return this;},
        then(resolve){resolve({data:rows});}, single(){return {data:rows[0]};}, maybeSingle(){return this.single();} };
    },
    async rpc(name) {
      calls.push(name);
      if(name==='service_prepare_customer_booking')return {data:{receiptId:'receipt',status:'pending',request:{amountCents:51306},charges:[{stripe_checkout_session_id:'prior'}]}};
      if(name==='service_bind_allocated_stripe'||name==='service_confirm_allocated_stripe') return {};
      if(name==='prepare_booking_payment_request') throw Error('reached offer preparation');
      if(['rentmect_insurance_packet_complete','reprice_unpaid_rental_for_verified_dob'].includes(name)) return {data:true};
      throw Error(name);
    }
  };
  const context = vm.createContext({adminClient, stripe:{},
    closeTollCollectionPaths:async(_stripe,rows)=>{ assert.equal(rows[0].stripe_checkout_session_id,'prior'); calls.push('retire'); if(paid)throw Error('already paid'); },
    createAllocatedSession:async(_req,_payload,_rental,id,allocation,inline)=>{
      assert.equal(id,'receipt');assert.equal(inline,true);calls.push('create');return {amount_total:allocation.amountCents,currency:'usd',id:'session'};
    },
    IDENTITY_RESULTS_ACCESS_ERROR:'identity_results_access_required',
    BOOKING_FLOW_TEST_VEHICLE_ID:'test', HttpError:Error, assertPaymentCreationEnabled(){}, missingBookingSteps:async()=>missing,
    resumeAllocatedCheckout:async()=>null, cents:n=>Math.round(n*100),
    checkoutUrls:()=>({}), Deno:{env:{get:()=>''}}, retrieveIdentitySessionForComparison:async()=>({sensitiveResultsAvailable:true}),
    updateIdentityState:async()=>({verified:true})});
  vm.runInContext(handlers+'\n'+identityHandler,context);
  context.inlineAccountSession=session=>({amountCents:session.amount_total});
  context.findActiveAdminInstallment=async()=>null;
  context.reusableCheckout=async(_id,_kind,_rental,amount)=>({url:'checkout/'+amount});
  return {calls,run:()=>context.createRentalCheckout({}, {rentalId:'r1',presentation:combinedBookingCents?'inline':undefined,combinedBookingCents,bookingRequestId:request?'offer':undefined},'u1')};
}

test('staff-verified manual checkout keeps the agreed amount',async()=>{
  const f=manualCheckout();
  assert.equal((await f.run()).url,'checkout/10000');
  assert.deepEqual(f.calls,[]);
  await assert.rejects(manualCheckout({request:true}).run(),/reached offer preparation/);
});
test('staff proof is restricted to the verified customer, reservation, staff and verification event',async()=>{
  for(const options of [{booking:{booking_source:'website_hold'}},{booking:{merchant_id:'merchant'}},
    {proof:{rental_id:'other'}},{proof:{user_id:'other'}},{proof:{completed_by:'other'}},
    {proof:{completed_at:'old'}},{proof:{step_key:'phone'}},{proof:{completion_source:'admin_document_review'}},
    {profile:{identity_verification_status:'unverified'}},{profile:{identity_verification_method:'stripe'}},
    {profile:{identity_verification_error_code:'mismatch'}}]){
    for(const request of options.booking?.merchant_id ? [false] : [true,false]) await assert.rejects(manualCheckout({...options,request}).run(),/Stripe Identity/);
  }
});
test('website checkout still verifies Stripe identity and refreshes age pricing',async()=>{
  const f=manualCheckout({booking:{booking_source:'website_hold'},profile:{stripe_identity_verification_session_id:'vs_test'}});
  await f.run();
  assert.deepEqual(f.calls,['reprice_unpaid_rental_for_verified_dob']);
});
test('customer full payment retires the old session before opening one combined checkout', async()=>{
  const f=manualCheckout({combinedBookingCents:51306});
  assert.equal((await f.run()).amountCents,51306);
  assert.deepEqual(f.calls,['service_prepare_customer_booking','retire','create','service_bind_allocated_stripe']);
  const paid=manualCheckout({combinedBookingCents:51306,paid:true});
  await assert.rejects(paid.run(),/already paid/);
  assert.equal(paid.calls.includes('create'),false);
  assert.equal(paid.calls.at(-1),'service_confirm_allocated_stripe');
});

const balanceHandlers = stripTypeScriptTypes(source.slice(source.indexOf('type BalanceItem ='), source.indexOf('async function createAdminExtensionCheckout(')));
test('one checkout for an extension and two charges, resumable only by the owner', async () => {
  const items = ['extension','charge','charge'].map((kind,i)=>({kind,id:String(i),cents:[15000,2500,5000][i],label:kind}));
  const calls = [];
  let pending, session;
  const db = {
    from(){return this}, select(){return this}, eq(){return this}, maybeSingle(){return {data:pending}},
    rpc(name,args){if(name==='customer_balance_options')return {data:{items,dueCents:22500}};calls.push([name,args]);return {data:{receiptId:'receipt',items,total:22500,extensionId:'0'}}},
  };
  const ctx = vm.runInNewContext(balanceHandlers+';({createCustomerBalance,confirmBalanceSession})',{
    adminClient:db, HttpError:Error, assertPaymentCreationEnabled(){}, uuidOrNull:id=>id,
    loadBookingForCheckout:()=>({data:{user_id:'owner'}}), requireMatchingStoredIdentity(){},
    closeTollCollectionPaths(){},accountPresentation(){},checkoutUrls:()=>({}),inlineAccountSession:s=>s,
    stripe:{checkout:{sessions:{
      create(opts){calls.push(['create']);return session={...opts,id:'cs',currency:'usd',amount_total:opts.line_items[0].price_data.unit_amount,status:'open',payment_status:'unpaid'}},
      retrieve:()=>session,
    }}},
  });
  const start = (id='owner')=>ctx.createCustomerBalance({}, {rentalId:'r',balanceItems:items}, {id});
  await assert.rejects(start('other'),/unavailable/);
  for(const subset of [items.slice(0,1),items.slice(1),items.slice(0,2)]) {
    await assert.rejects(ctx.createCustomerBalance({}, {rentalId:'r',balanceItems:subset}, {id:'owner'}),/full balance/);
  }
  assert.equal((await start()).amount_total,22500);
  pending={id:'receipt',actor_id:'staff',stripe_checkout_session_id:'cs',request:{balanceItems:items}};
  await assert.rejects(start(),/in progress/);
  pending.actor_id='owner';
  assert.equal(await start(),session);
  assert.deepEqual(calls.map(c=>c[0]),['service_prepare_customer_balance','create','service_bind_allocated_stripe']);
  await assert.rejects(ctx.confirmBalanceSession(session),/verified/);
  Object.assign(session,{status:'complete',payment_status:'paid',payment_intent:{status:'succeeded',id:'pi',amount_received:22500,latest_charge:{created:1800000000}}});
  await assert.rejects(start(),/processing/);
  await ctx.confirmBalanceSession(session);
  assert.equal(calls.at(-1)[0],'service_confirm_customer_balance');
  assert.equal(calls.at(-1)[1].p_amount,22500);
  assert.equal(calls.at(-1)[1].p_paid_at,new Date(1800000000000).toISOString());
});

test('legacy payment links cannot isolate an extension or a charge, including with a request id', async()=>{
  const items=[{kind:'extension',id:'e',cents:15000},{kind:'charge',id:'c',cents:2500}];
  const db={
    from(){return this},select(){return this},eq(){return this},
    single(){return {data:{rental_id:'r',extension_total_amount:150,total_amount:25}}},
    rpc(){return {data:{items,dueCents:items.reduce((s,i)=>s+i.cents,0)}}},
  };
  const check=vm.runInNewContext(balanceHandlers+';checkCustomerLink',{
    adminClient:db,loadBookingForCheckout:()=>({data:{user_id:'owner',status:'active'}}),
    cents:n=>n*100,chargeCollectionCents,HttpError:Error,
  });
  const ext={targetType:'extension',extensionRequestId:'e',bookingRequestId:'fake'};
  await assert.rejects(check(ext,'owner'),/full balance/);
  await assert.rejects(check({targetType:'charge',chargeId:'c',bookingRequestId:'fake'},'owner'),/full balance/);
  await assert.rejects(check({targetType:'rental',rentalId:'r',combinedBookingCents:15000},'owner'),/full balance/);
  items.pop();
  await check(ext,'owner');
});

test('an existing verified booking can pay before pickup paperwork but still requires identity and phone',async()=>{
  const missing=['driver license','insurance','signed agreement'];
  const booking={agreement_signed:false};
  assert.equal((await manualCheckout({booking,missing}).run()).url,'checkout/10000');
  for(const step of ['phone verification','identity verification','trip details'])
    await assert.rejects(manualCheckout({booking,missing:[...missing,step]}).run(),/Complete these booking steps/);
});
