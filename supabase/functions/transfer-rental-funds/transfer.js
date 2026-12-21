// No payment writes. Reconcile the original captures before moving their allocation.
export async function verifyCaptures(stripe, sources) {
  for (const {intent, cents} of sources) {
    if (!intent || !Number.isSafeInteger(cents) || cents<=0) throw Error('Missing Stripe payment source.');
    const payment = await stripe.paymentIntents.retrieve(intent,{expand:['latest_charge']});
    const charge = payment.latest_charge;
    if (payment.status!=='succeeded'||payment.currency!=='usd'||!charge?.captured||!charge.paid||
        charge.disputed||charge.refunded||charge.amount_refunded!==0||charge.payment_intent!==intent||
        !Number.isSafeInteger(charge.amount_captured)||charge.amount_captured<cents)
      throw Error('Stripe capture unavailable, disputed or refunded. Review the original payment.');
  }
}

export async function transfer(body,actor,client,service,stripe){
  const {source,target,deposit,rent,key,reason,quote}=body;
  if (!actor||!source||!target||!key||!quote||typeof deposit!=='boolean'||typeof rent!=='boolean'||
      !(deposit||rent)||typeof reason!=='string'||!reason.trim()||reason.length>240) throw Error('Incomplete transfer.');
  // Only the signed-in staff member can obtain this workspace. Never accept provider IDs from the browser.
  const {data,error}=await client.rpc('admin_rental_transfer_workspace',{rid:source});
  if(error)throw Error('Unable to access the transfer workspace. Check staff permissions.');
  const prior=data.history.find(t=>t.id===key);
  if(!prior){
    const current=data.targets.find(t=>t.id===target)?.quote;
    if(!current||current.blocked)throw Error(current?.blocked||'Refresh the original rental and choose an eligible reservation.');
    if(JSON.stringify(current.captures)!==JSON.stringify(quote.captures))throw Error('Refresh the original rental. Payment sources changed.');
    await verifyCaptures(stripe,current.captures);
  }
  // PostgreSQL compares the exact quote again under both rental locks and handles retries.
  const {data:id,error:failure}=await service.rpc('admin_apply_rental_transfer',{
    src:source,dst:target,move_deposit:deposit,move_rent:rent,why:reason,k:key,expected:quote,staff:actor
  });
  if(failure)throw Error('Transfer not confirmed. Refresh both accounts and review balances before retrying.');
  return {id};
}
