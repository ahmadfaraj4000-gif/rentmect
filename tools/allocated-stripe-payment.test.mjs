import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import{readFileSync}from'node:fs';import{stripTypeScriptTypes}from'node:module';import{closeTollCollectionPaths}from'../supabase/functions/_shared/external-toll-payment.js';
const source=readFileSync(new URL('../supabase/functions/stripe-web-hook/index.ts',import.meta.url),'utf8');
const extract=(a,b)=>stripTypeScriptTypes(source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)+a.length)));
const code=extract('async function confirmAllocatedStripe','async function recordCombinedExternalPayment')+'\n'+extract('async function missingBookingSteps','async function createRentalCheckout');
function fixture(options={}){
 let receipt=options.receipt||null,session=null,intent=null;const calls=[];
 const request={version:2,kind:'rental_payment',funding:'stripe',paymentMethod:'card',receivedDate:'2026-11-11',amountCents:90000,rentalAmountCents:81367,creditAmountCents:7633,expectedRentalDueCents:81367,charges:[{id:'toll',amountCents:1000,expectedRemainingCents:2600}]};
 class Query{constructor(t){this.t=t;this.filters=[];}select(){return this;}delete(){return this;}upsert(row){calls.push(['offer',row]);return {error:null};}update(){return this;}in(k,v){this.filters.push(x=>v.includes(x[k]));return this;}eq(k,v){this.filters.push(x=>x[k]===v);return this;}not(){return this;}order(){return this;}limit(){return this;}single(){this.one=true;return this;}maybeSingle(){this.one=true;return this;}then(ok,no){const rows=(this.t==='external_payment_receipts'?[...(receipt?[receipt]:[]),...(options.history||[])]:this.t==='rentals'?[{id:'rental',user_id:'customer',stripe_customer_id:'cus',stripe_payment_intent_id:'pi_old',...options.rental}]:[]).filter(x=>this.filters.every(f=>f(x)));return Promise.resolve({data:structuredClone(this.one?rows[0]||null:rows),error:null}).then(ok,no);}}
 const stripe={checkout:{sessions:{create:async(params,key)=>{calls.push(['checkout',params,key]);session={id:'cs_new',url:'https://checkout.stripe.com/synthetic',status:'open',payment_status:'unpaid',amount_total:90000,currency:'usd'};return session;},retrieve:async()=>session,expire:async()=>{calls.push(['expire']);session={...session,status:'expired'};return session;}}},paymentIntents:{create:async(params,key)=>{calls.push(['createIntent',params,key]);intent={id:'pi_new',amount:params.amount,client_secret:'fake_secret',status:'requires_confirmation',amount_received:90000,currency:'usd'};return intent;},retrieve:async id=>options.intents?.[id] || (id==='pi_old'?{status:'succeeded',customer:'cus',payment_method:{type:'card',customer:'cus',id:'pm'}}:intent),confirm:async(id,params,key)=>{calls.push(['confirm',id,key]);intent={...intent,status:options.cardStatus||'succeeded'};return intent;},cancel:async()=>{calls.push(['cancelIntent']);intent={...intent,status:'canceled'};return intent;}},customers:{create:async(params,key)=>{calls.push(['customer',params,key]);return{id:'cus_admin'};},retrieve:async()=>({invoice_settings:{default_payment_method:'pm'}})},paymentMethods:{list:async()=>({data:[{id:'pm'}]})}};
 const context=vm.createContext({Deno:{env:{get:()=> 'pk_test_demo'}},stripeSecretKey:'sk_test_demo',URL,siteUrl:"https://login.rentmect.com",stripe,closeTollCollectionPaths,Error,Number,JSON,HttpError:Error,assertPaymentCreationEnabled(){},checkoutUrls:()=>({successUrl:'https://example.test/return',cancelUrl:'https://example.test/cancel'}),requireAdmin:async()=>{if(options.denied)throw Error('Denied');return{user:{id:'admin'}};},adminClient:{from:t=>new Query(t),rpc:async(name,args)=>{
  if(name==='booking_payment_checklist')return {data:options.missing||[]};
  calls.push([name,args]);
  if(name==='service_prepare_external_payment'){
   if(receipt&&JSON.stringify(receipt.request)!==JSON.stringify(args.p_request))return{error:Error('Payment key already used')};
   receipt=receipt||{id:args.p_id,rental_id:'rental',funding_kind:'stripe',status:'pending',request:args.p_request,result:{status:'pending',charges:[]}};return{data:receipt.result};
  }
  if(name==='service_bind_allocated_stripe'){if(options.bindFailure)return{error:Error('Bind failed')};receipt.stripe_checkout_session_id=args.p_session;receipt.stripe_payment_intent_id=args.p_intent;return{data:{status:'pending'}};}
  if(name==='service_confirm_allocated_stripe'){receipt.status=args.p_cancel?'cancelled':'posted';receipt.result={status:receipt.status,amountCents:90000,creditAmountCents:7633};return{data:receipt.result};}
  throw Error(name);
 }}});vm.runInContext(code,context);
 return{calls,card:action=>context.adminCardPayment({}, {action,rentalId:'rental',idempotencyKey:'key',externalPayment:request}),setStatus:status=>{intent.status=status;},get receipt(){return receipt;},get session(){return session;},setPaid(){session={...session,status:'complete',payment_status:'paid',payment_intent:'pi_checkout'};},run:(action='admin_create_allocated_stripe',payment=request)=>context.allocatedStripePayment({}, {action,rentalId:'rental',idempotencyKey:'key',externalPayment:payment}),resume:()=>context.resumeAllocatedCheckout('rental')};
}
test('Stripe overpayment checkout uses exact total, binds before returning, resumes and posts once',async()=>{const f=fixture();assert.equal((await f.run()).url,'https://checkout.stripe.com/synthetic');assert.equal(f.calls.find(c=>c[0]==='checkout')[1].line_items[0].price_data.unit_amount,90000);await f.run();assert.equal(f.calls.filter(c=>c[0]==='checkout').length,1);assert.equal((await f.resume()).sessionId,'cs_new');f.setPaid();assert.equal((await f.run()).status,'posted');await f.run();assert.equal(f.calls.filter(c=>c[0]==='service_confirm_allocated_stripe').length,1);});
test('saved card is bound before confirmation and posts only after success',async()=>{const f=fixture();assert.equal((await f.run('admin_charge_allocated_stripe')).status,'posted');assert.ok(f.calls.findIndex(c=>c[0]==='service_bind_allocated_stripe')<f.calls.findIndex(c=>c[0]==='confirm'));assert.equal(f.calls.find(c=>c[0]==='createIntent')[1].amount,90000);});
for(const status of ['requires_action','requires_payment_method','processing','requires_capture'])test(`${status} retains reservation without marking paid`,async()=>{const f=fixture({cardStatus:status});assert.equal((await f.run('admin_charge_allocated_stripe')).status,'pending');assert.equal(f.calls.some(c=>c[0]==='service_confirm_allocated_stripe'),false);if(['processing','requires_capture'].includes(status)){await assert.rejects(f.run('admin_cancel_allocated_stripe'));assert.equal(f.receipt.status,'pending');}else assert.equal((await f.run('admin_cancel_allocated_stripe')).status,'cancelled');});
test('cancel expires unpaid checkout before releasing allocation',async()=>{const f=fixture();await f.run();assert.equal((await f.run('admin_cancel_allocated_stripe')).status,'cancelled');assert.ok(f.calls.findIndex(c=>c[0]==='expire')<f.calls.findIndex(c=>c[0]==='service_confirm_allocated_stripe'));});
test('paid checkout encountered on cancellation is posted instead of released',async()=>{const f=fixture();await f.run();f.setPaid();assert.equal((await f.run('admin_cancel_allocated_stripe')).status,'posted');assert.equal(f.calls.some(c=>c[0]==='expire'),false);});
test('provider bind failure retires unconfirmed payment and never charges',async()=>{const f=fixture({bindFailure:true});await assert.rejects(f.run('admin_charge_allocated_stripe'),/Bind failed/);assert.equal(f.calls.some(c=>c[0]==='confirm'),false);assert.equal(f.calls.some(c=>c[0]==='cancelIntent'),true);});
test('permission denial performs no provider or database mutations',async()=>{const f=fixture({denied:true});await assert.rejects(f.run(),/Denied/);assert.deepEqual(f.calls,[]);});
test('missing attempt can be cancelled after a validation or missing-card error',async()=>{const f=fixture();assert.equal((await f.run('admin_cancel_allocated_stripe')).status,'cancelled');assert.deepEqual(f.calls,[]);});

test('older staff clients get a direct link and the renter can resume the same session',async()=>{
 const f=fixture({missing:['signed agreement']});
 const result=await f.run();
 assert.equal(result.url,'https://checkout.stripe.com/synthetic');
 assert.equal(f.receipt.request.origin,'admin_checkout');
 const resumed=await f.resume();
 assert.equal(resumed.hostedCheckout,true);
 assert.equal(resumed.url,result.url);
 assert.equal(f.calls.filter(([kind])=>kind==='checkout').length,1);
});

test('direct staff checkout with missing documents opens Stripe once and leaves saved cards gated',async()=>{
 const f=fixture({missing:['signed agreement']});
 const payment={version:2,origin:'admin_checkout',amountCents:90000,rentalAmountCents:60000,depositAmountCents:30000,creditAmountCents:0,charges:[]};
 await assert.rejects(f.run('admin_charge_allocated_stripe',payment),/signed agreement/);
 for(let i=0;i<2;i++)assert.equal((await f.run('admin_create_allocated_stripe',payment)).url,'https://checkout.stripe.com/synthetic');
 assert.equal(f.calls.filter(([kind])=>kind==='checkout').length,1);
 assert.equal(f.calls.some(([kind])=>kind==='offer'),false);
 assert.equal(f.receipt.status,'pending');
});

test('admin card fields reserve nothing, Pay binds only a card and success posts exactly once', async()=>{
 const f=fixture({missing:['signed agreement']});
 assert.equal((await f.card('admin_card_config')).publishableKey,'pk_test_demo');
 assert.deepEqual(f.calls,[]);
 const ready=await f.card('admin_card_start');
 assert.equal(ready.clientSecret,'fake_secret');
 const customer=f.calls.find(c=>c[0]==='customer');
 assert.equal(customer[2].idempotencyKey,'admin-card-customer-key');
 assert.equal(customer[1].metadata.rental_id,'rental');
 assert.equal(customer[1].email,undefined);
 const creation=f.calls.find(c=>c[0]==='createIntent')[1];
 assert.equal(creation.customer,'cus_admin');
 assert.equal(creation.setup_future_usage,'off_session');
 assert.equal(f.receipt.stripe_payment_intent_id,'pi_new');
 assert.equal(f.receipt.request.adminCard,true);
 assert.equal(f.receipt.request.origin,'admin_checkout');
 assert.equal(JSON.stringify(f.receipt).includes('fake_secret'),false);
 assert.deepEqual([...f.calls.find(c=>c[0]==='createIntent')[1].payment_method_types],['card']);
 await assert.rejects(f.run('admin_charge_allocated_stripe'),/embedded/);
 f.setStatus('processing');
 assert.equal((await f.card('admin_card_resolve')).status,'pending');
 f.setStatus('succeeded');
 for(let i=0;i<2;i++)assert.equal((await f.card('admin_card_resolve')).status,'posted');
 assert.equal(f.calls.filter(c=>c[0]==='service_confirm_allocated_stripe').length,1);
});
test('unpaid embedded attempts cancel before releasing money for cash and cannot cancel shared links',async()=>{
 const f=fixture();
 await f.card('admin_card_start');
 f.setStatus('requires_payment_method');
 assert.equal((await f.card('admin_card_resolve')).status,'cancelled');
 assert.equal(f.calls.at(-2)[0],'cancelIntent');
 assert.equal(f.calls.at(-1)[1].p_cancel,true);
 const link=fixture();await link.run();
 await assert.rejects(link.card('admin_card_resolve'),/embedded/);
 assert.equal(link.session.status,'open');
 await assert.rejects(fixture({denied:true}).card('admin_card_start'),/Denied/);
});

test('hosted Stripe links create customers and request off-session reuse',async()=>{
 const f=fixture();await f.run();
 const session=f.calls.find(c=>c[0]==='checkout')[1];
 assert.equal(session.customer_creation,'always');
 assert.equal(session.payment_intent_data.setup_future_usage,'off_session');
});
test('saved-card allocation reuses the first card on this rental after later receipts',async()=>{
 const row={rental_id:'rental',funding_kind:'stripe',status:'posted'};
 const history=[
   {...row,rental_id:'other',posted_at:'2026-11-01',stripe_payment_intent_id:'pi_other'},
   {...row,posted_at:'2026-11-12',stripe_payment_intent_id:'pi_old'},
   {...row,posted_at:'2026-11-10',stripe_payment_intent_id:'pi_first'}
 ];
 const first={status:'succeeded',customer:'cus_first',payment_method:{type:'card',id:'pm_first',customer:'cus_first'}};
 const f=fixture({history,intents:{pi_first:first,pi_other:{...first,customer:'wrong',payment_method:{...first.payment_method,customer:'wrong'}}}});
 assert.equal((await f.run('admin_charge_allocated_stripe')).status,'posted');
 const params=f.calls.find(c=>c[0]==='createIntent')[1];
 assert.equal(params.customer,'cus_first');
 assert.equal(params.payment_method,'pm_first');
});
