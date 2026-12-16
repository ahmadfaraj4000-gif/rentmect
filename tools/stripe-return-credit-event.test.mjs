import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import vm from 'node:vm'

const source = readFileSync(new URL('../supabase/functions/stripe-web-hook/index.ts',import.meta.url),'utf8')
const start = source.indexOf("if(refund.metadata?.refund_type==='return_credit')")
const end = source.indexOf('const rentalId = refund.metadata', start)
assert(start > 0 && end > start)
const handler = stripTypeScriptTypes('(async () => {'+source.slice(start,end)+'})()')

function replay(metadata, writes) {
  const query = {
    update(record) { writes.push(record); return this },
    eq(key, value) { writes.push([key,value]); return this },
    neq(key, value) { writes.push(['not',key,value]); return this }
  }
  return vm.runInNewContext(handler,{
    refund:{id:'refund',metadata:{refund_type:'return_credit'}},
    stripe:{refunds:{retrieve:async id=>({id,amount:1500,status:'succeeded',metadata})}},
    adminClient:{from:table=>{assert.equal(table,'rental_return_credit_sources');return query}},
    paymentIntentForRefund:async ()=>'pi_example',json:value=>value
  })
}

test('refund event without both Stripe references makes no update', async ()=>{
  for (const metadata of [null,{}, {return_review_id:'r'}, {credit_source_id:'c'}]) {
    const writes=[]
    await assert.rejects(replay(metadata,writes),/Missing return credit reference/)
    assert.equal(writes.length,0)
  }
})
test('refund event scopes settlement to the correct review and credit',async ()=>{
  const writes=[]
  assert.equal((await replay({return_review_id:'r',credit_source_id:'c'},writes)).received,true)
  assert.equal(writes[0].status,'succeeded')
  assert.deepEqual(writes.slice(1),[['review_id','r'],['source_receipt_id','c'],['not','status','succeeded'],['provider','stripe'],['refund_cents',1500],['stripe_payment_intent_id','pi_example']])
})
