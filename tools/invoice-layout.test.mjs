import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceDefinition } from '../supabase/functions/send-emails/invoiceLayout.js';

test('invoice groups actual toll crossings by Eastern date and preserves paid, waived and undated charges', () => {
  const charges = ['One','Two','Three'].map((name,i) => ({
    name, detail: 'TollSpot transaction ' + i, gross: '$5.00', tax: '$0.00',
    status: ['Paid','Waived','Pending'][i], remaining: i === 2 ? '$5.00' : '$0.00'
  }));
  const doc = invoiceDefinition({due:5}, {}, 'SAMPLE', {
    rental:[{label:'Rental total',amount:'$24.00',total:true}], payments:[], charges, notes:[]
  }, { tolls: [{tollspot_transaction_id:'1', occurred_at:'2026-07-09T03:00:00Z'},
    {tollspot_transaction_id:'0', occurred_at:'2026-07-09T02:00:00Z'}] });
  const text = JSON.stringify(doc.content);
  assert.match(text, /Tolls · Jul 8, 2026/);
  assert.match(text, /Date unavailable/);
  assert.match(text, /Paid · \$0.00 remaining/);
  assert.match(text, /Waived · \$0.00 remaining/);
  assert.match(text, /\$39.00/);
  assert.match(text, /Payments, credits and waivers on additional charges.*?\$10.00/);
  assert.match(text, /Balance due.*?\$5.00/);
  assert.doesNotMatch(text, /SIGNED ON THE RENTAL AGREEMENT/);
});

import {reservationEmail} from '../supabase/functions/send-emails/reservationDetails.js';
test('HTML and plain text identify the renter, vehicle and scheduled duration', () => {
  const rental={id:'abc123extra',profiles:{full_name:'Alex & Sam',phone:'555-0100',email:'test@example.invalid'},vehicles:{name:'Minivan',vin:'SAMPLEVIN',plate_number:'DEMO'},pickup_date:'2026-11-01',return_date:'2026-11-03',pickup_time:'8:00 PM',return_time:'7:30 PM'};
  const result=reservationEmail(rental,s=>String(s).replaceAll('&','&amp;'));
  for (const part of [result.html,result.text]) for(const value of ['ABC123','555-0100','test@example.invalid','SAMPLEVIN','DEMO','1 day 23 hours 30 minutes']) assert.ok(part.includes(value));
  assert.ok(result.html.includes('Alex &amp; Sam'));
});

test('the left column uses the reservation agreement and the right column keeps every additional fee', () => {
  const agreement_snapshot = 'Cancellation Terms: Cancel before noon.\nMileage Policy: 100 included miles/day.\nThe Vehicle shall not be used:\n• By any unauthorized driver\nSmoking is strictly prohibited in the Vehicle.';
  const charges = Array.from({length:24},(_,i)=>({name:'Fee '+i,detail:'Charge reason '+i,gross:'$2.00',tax:'$0.00',status:'Pending',remaining:'$2.00'}));
  const doc = invoiceDefinition({due:48},{agreement_snapshot},'Sample',{rental:[],payments:[],charges,notes:[]},{});
  const [left,right] = doc.content[1].columns.map(col=>JSON.stringify(col.stack));
  for(const text of ['Cancel before noon.','100 included miles/day.','By any unauthorized driver','Smoking is strictly prohibited']) assert.ok(left.includes(text));
  assert.ok(right.includes('Fee 23')); assert.ok(right.includes('Charge reason 23')); assert.ok(!left.includes('Fee 23'));
});

test('unsigned, paper and incomplete historical agreements each receive all three policy sections', () => {
  for (const snapshot of [null, 'Signed on paper', '  cAnCellation policy: Special cancellation terms']) {
    const doc = invoiceDefinition({due:0}, {agreement_snapshot:snapshot}, 'SAMPLE', {rental:[],payments:[],charges:[],notes:[]}, {});
    const left = JSON.stringify(doc.content[1].columns[0].stack);
    assert.match(left, /CANCELLATION/);
    assert.match(left, /250 miles\/day included/);
    assert.match(left, /RULES OF THE ROAD · STANDARD POLICY/);
    assert.match(left, /By any unauthorized driver/);
    if (snapshot?.includes('Special')) {
      assert.match(left, /Special cancellation terms/);
      assert.doesNotMatch(left, /Contact Rent Me CT before pickup for cancellation/);
    } else {
      assert.match(left, /Contact Rent Me CT before pickup for cancellation/);
    }
    assert.doesNotMatch(JSON.stringify(doc), /SIGNED ON THE RENTAL AGREEMENT/);
  }
});
