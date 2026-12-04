const green = '#185C40';
const muted = '#52655B';
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = value => currency.format(value);
const cents = value => Math.round(Number(String(value).replace(/[$,]/g, '')) * 100);
const eastern = { timeZone: 'America/New_York' };
const shortDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', ...eastern });
const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', ...eastern });

function dateLabel(value) {
  if (!value) return '';
  const date = new Date(/^\d{4}-\d\d-\d\d$/.test(value) ? value + 'T12:00:00Z' : value);
  return Number.isFinite(date.getTime()) ? shortDate.format(date) : '';
}

const caption = text => ({ text, fontSize: 8, bold: true, color: green, margin: [0, 7, 0, 2] });
const row = (label, amount, bold = false) => [{ text: label, bold }, { text: amount, alignment: 'right', bold }];
const tableLayout = {
  hLineWidth: () => 0.4, vLineWidth: () => 0, hLineColor: () => '#D9E1DD',
  paddingLeft: () => 3, paddingRight: () => 3, paddingTop: () => 2, paddingBottom: () => 2
};
function table(title, rows, amount = 'Amount') {
  if (!rows.length) return [];
  const header = row(title, amount, true).map(cell => ({ ...cell, color: green, fillColor: '#EAF1ED' }));
  return [{ margin: [0, 6, 0, 0], layout: tableLayout,
    table: { headerRows: 1, widths: ['*', 'auto'], body: [header, ...rows] } }];
}

// Standard invoice excerpts from rentmect-master-v2026-12-01-extensions and its rental addendum.
const standardPolicies = {
  "cancellation": "Contact Rent Me CT before pickup for cancellation or schedule changes.",
  "mileage": "250 miles/day included; excess mileage $0.35/mile",
  "roadRules": [
    "The Vehicle shall not be used:",
    "• By any unauthorized driver",
    "• While under the influence of alcohol or drugs",
    "• For racing or speed contests",
    "• For towing or pushing another vehicle",
    "• For rideshare or delivery services unless authorized",
    "• For any illegal activity",
    "• Outside permitted geographic areas",
    "No driver is permitted to operate the Vehicle at speeds exceeding ninety (90) miles per hour.",
    "Smoking is strictly prohibited in the Vehicle.",
    "Renter agrees to return the Vehicle with the same fuel level provided at the commencement of the Rental Period.",
    "Renter agrees to return the Vehicle in reasonably clean condition, excluding ordinary wear and minor debris associated with normal use.",
    "Renter must immediately notify Company of any accident, collision, theft, or damage involving the Vehicle.",
    "Renter shall be responsible for all violations, tickets, and toll charges incurred during the Rental Period."
  ],
  "fees": [
    "Renter shall be responsible for the actual fuel cost in addition to a $20 refueling service fee.",
    "Evidence of smoking, including odor, ash, or residue, shall result in a cleaning and remediation fee ranging from $200 to $2,000.",
    "If the Vehicle is returned excessively dirty, stained, muddy, contains excessive trash, pet hair, strong odors, bodily fluids, sand, smoke residue, or otherwise requires abnormal cleaning or detailing beyond standard turnover preparation, Company reserves the right to charge an excessive cleaning fee of $80 or more depending upon the condition of the Vehicle and the extent of cleaning required.",
    "If Renter requests return drop-off transportation, an additional $30 fee shall apply."
  ]
};

function snapshotField(snapshot, key) {
  const prefix = key.toLowerCase() + ':';
  const value = snapshot.split('\n').map(line => line.trim()).find(line => line.toLowerCase().startsWith(prefix))?.slice(prefix.length).trim();
  return value && !/^(pending|[_$\s]+)$/i.test(value) ? value : '';
}

function appointment(label, date, time, location) {
  const parts = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(time || '');
  const hour = parts && Number(parts[1]);
  const display = parts ? (hour % 12 || 12) + ':' + parts[2] + (hour < 12 ? ' AM' : ' PM') : time;
  return { stack: [caption(label), dateLabel(date), display ? display + ' ET' : '', location || ''].filter(Boolean) };
}

// Match the preview's charge rows to their optional metadata without changing its financial snapshot.
function chargeGroups(extras, charges, tolls) {
  const records = new Map();
  const key = (name, detail, gross) => JSON.stringify([name, detail || '', cents(gross)]);
  for (const charge of charges.filter(c => !c.included_in_initial_payment && !['rental_amendment','rental_installment'].includes(c.charge_type))) {
    const id = key(charge.name, charge.description, charge.total_amount);
    if (!records.has(id)) records.set(id, []);
    records.get(id).push(charge);
  }
  const crossings = new Map(tolls.map(t => [String(t.tollspot_transaction_id), t]));
  const byDay = new Map();
  const additional = [];
  for (const item of extras) {
    const record = records.get(key(item.name, item.detail, item.gross))?.shift();
    const sourceId = record?.source_type === 'tollspot' ? record.source_reference : /TollSpot transaction\s+([^\s•]+)/i.exec(item.detail)?.[1];
    const toll = crossings.get(String(sourceId));
    const isToll = toll || sourceId || record?.charge_type === 'toll' || /^tolls?\b/i.test(item.name);
    const details = [];
    if (cents(item.tax)) details.push(item.tax + ' tax included');
    if (cents(item.remaining) !== cents(item.gross) || !/^pending$/i.test(item.status)) {
      details.push(item.status + ' · ' + item.remaining + ' remaining');
    }
    if (toll && Number(toll.admin_fee) > 0) details.push(money(toll.admin_fee) + ' admin fee included');
    const location = toll && [toll.entry_location, toll.exit_location].filter(Boolean).join(' → ');
    const at = toll?.occurred_at ? new Date(toll.occurred_at) : null;
    const dated = at && Number.isFinite(at.getTime());
    const name = [dated && clock.format(at), item.name, location && location !== item.name && location].filter(Boolean).join(' · ');
    if (item.detail && !sourceId) details.push(item.detail);
    const cells = row(name, item.gross);
    if (details.length) cells[0] = { stack: [name, { text: details.join(' · '), fontSize: 8, color: muted }] };
    if (!isToll) { additional.push(cells); continue; }
    const day = dated ? dateLabel(at) : 'Date unavailable';
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ at: dated ? at.getTime() : Infinity, cells });
  }
  const groups = [...byDay].sort(([a], [b]) => (Date.parse(a) || Infinity) - (Date.parse(b) || Infinity))
    .map(([day, list]) => ({ title: 'Tolls · ' + day, rows: list.sort((a,b) => a.at - b.at).map(t => t.cells) }));
  if (additional.length) groups.push({ title: 'Additional charges', rows: additional });
  return groups;
}

export function invoiceDefinition(statement, rental, reference, data, context) {
  const { periods = [], payments = [], charges = [], tolls = [], office = '', logo, issued = new Date() } = context;
  const vehicle = rental.vehicles || {}, customer = rental.profiles || {};
  const snapshot = String(rental.agreement_snapshot || '');
  const field = key => snapshotField(snapshot, key);
  const groups = chargeGroups(data.charges, charges, tolls);
  const subhead = text => ({ text, bold: true, color: green, fontSize: 13, margin: [0, 6, 0, 3] });
  const vehicleDescription = [vehicle.model_year || vehicle.year, vehicle.brand, vehicle.model].filter(Boolean).join(' ');
  const left = [subhead('Reservation ' + reference), { columns: [
    appointment('PICKUP', rental.pickup_date, rental.pickup_time, rental.pickup_location || field('Pickup Location') || office),
    appointment('DROP-OFF', rental.return_date, rental.return_time, rental.return_location || field('Return Location') || office)
  ], columnGap: 9 }, ...(context.duration ? [caption('SCHEDULED DURATION'), context.duration] : []), ...(!rental.pickup_date && !rental.return_date ? [data.period] : []),
    caption('VEHICLE'), { text: vehicle.name || field('Vehicle') || 'Vehicle unavailable', bold: true },
    vehicleDescription && !vehicle.name?.includes(vehicleDescription) ? vehicleDescription : '',
    vehicle.vehicle_type || '', 'VIN  ' + (vehicle.vin || field('VIN') || 'Unavailable'),
    'Plate  ' + ([vehicle.plate_state, vehicle.plate_number || field('License Plate')].filter(Boolean).join(' ') || 'Unavailable')
  ].filter(Boolean);
  const deposit = data.rental.find(r => r.label === 'Security deposit');
  if (deposit) left.push(caption('SECURITY DEPOSIT'), 'On invoice  ' + deposit.amount,
    ...[rental.deposit_status && ('Status  ' + rental.deposit_status.replaceAll('_', ' ')),
      Number(rental.deposit_released_amount) > 0 && ('Returned  ' + money(rental.deposit_released_amount))].filter(Boolean));
  const policy = (title, paragraphs, fallback) => {
    const signed = paragraphs.filter(Boolean);
    const values = signed.length ? signed : fallback;
    left.push(caption(signed.length ? title : title + ' · STANDARD POLICY'),
      ...values.map(text => ({text, fontSize:8.5, margin:[0,0,0,2]})));
  };
  const lines = snapshot.split(/\r?\n/).map(line => line.trim());
  const clause = pattern => lines.find(line => pattern.test(line));
  policy('CANCELLATION', [field('Cancellation Terms') || field('Cancellation Policy')], [standardPolicies.cancellation]);
  policy('MILEAGE & FEES', [field('Mileage Policy') || [
    clause(/^Mileage: /i), clause(/^Excess mileage shall be charged/i)
  ].filter(Boolean).join(' ')], [standardPolicies.mileage]);
  const restrictionsStart = lines.findIndex(line => /^The Vehicle shall not be used:$/i.test(line));
  const restrictions = [];
  if (restrictionsStart >= 0) {
    for (const line of lines.slice(restrictionsStart+1)) {
      if (!/^[•*-]\s+/.test(line)) break;
      restrictions.push(line.replace(/^[•*-]\s+/, ''));
    }
  }
  policy('RULES OF THE ROAD', [
    ...(restrictions.length ? ['The vehicle shall not be used:', ...restrictions.map(rule => '• ' + rule)] : []),
    clause(/^No driver is permitted to operate/i),
    clause(/^Smoking is strictly prohibited/i),
    clause(/^Renter agrees to return the Vehicle with the same fuel level/i),
    clause(/^Renter agrees to return the Vehicle in reasonably clean condition/i),
    clause(/^Renter must immediately notify Company of any accident/i),
    clause(/^Renter shall be responsible for all violations, tickets, and toll charges/i)
  ], standardPolicies.roadRules);
  const rentalRows = [];
  for (const [label, value] of [['Young driver fee', rental.under_25_markup_amount],
    ['Promotion discount', -Number(rental.discount_amount)], ['Reservation discount', -Number(rental.manual_discount_amount)]]) {
    if (Number.isFinite(Number(value)) && Number(value)) rentalRows.push(row(label, money(value)));
  }
  rentalRows.push(...data.rental.filter(r => r !== deposit && !r.total).map(r => row(r.label, r.amount)));
  const rateRows = periods.map(p => row(dateLabel(p.starts_at) + ' · ' + Number(p.billing_units) + ' days × ' + money(p.daily_rate), money(p.rental_amount)));
  if (!rateRows.length) {
    const rate = field('Daily Rate');
    const start = Date.parse(rental.pickup_date + 'T' + (rental.pickup_time || '00:00') + 'Z');
    const end = Date.parse(rental.return_date + 'T' + (rental.return_time || '00:00') + 'Z');
    const days = Math.max(1, Math.ceil((end - start) / 86400000));
    const base = rental.base_rental_total ?? rental.rental_total;
    if (rate && Number.isFinite(days) && days * cents(rate) === cents(base)) {
      rateRows.push(row(days + ' days × ' + rate, money(base)));
    } else if (rate) {
      rateRows.push(row('Daily rate at signing', rate));
    } else if (Number.isFinite(days) && base != null) {
      rateRows.push(row(days + ' billed days · average ' + money(Number(base) / days) + '/day', money(base)));
    }
  }
  const right = [subhead('Renter'), { text: customer.full_name || rental.customer_name_snapshot || field('Renter Name') || 'Rental customer', bold: true },
    customer.phone || rental.customer_phone_snapshot || field('Phone'), statement.recipient || customer.email || rental.customer_email_snapshot || field('Email'),
    ...table('Agreed pricing', rateRows), ...table('Rental charges', rentalRows)].filter(Boolean);
  for (const { title, rows } of groups) right.push(...table(title, rows));
  const feeNames = data.charges.map(item => item.name).join(' ');
  const feeTerms = [
    [/fuel/i, /^Renter shall be responsible for the actual fuel cost/i],
    [/smoking/i, /^Evidence of smoking/i],
    [/cleaning/i, /^If the Vehicle is returned excessively dirty/i],
    [/drop.off transportation/i, /^If Renter requests return drop-off transportation/i],
    [/speeding/i, /^Excessive Speeding Fee: /i]
  ].filter(([applies]) => applies.test(feeNames));
  for (const [heading, terms] of [
    ['AGREEMENT FEE TERMS', feeTerms.map(([,pattern]) => clause(pattern))],
    ['STANDARD FEE TERMS', feeTerms.filter(([,pattern]) => !clause(pattern)).map(([,pattern]) => standardPolicies.fees.find(text => pattern.test(text)))],
  ]) {
    const copy = terms.filter(Boolean);
    if (copy.length) right.push(caption(heading), ...copy.map(text => ({text,fontSize:8,color:muted})));
  }
  const flow = [];
  const transactionRows = payments.map(p => row([dateLabel(p.receivedDate || p.date), p.label, p.status?.replaceAll('_',' ')].filter(Boolean).join(' · '), money(p.amount)));
  right.push(...table('Transaction history', transactionRows));
  const base = data.rental.find(r => r.total);
  const extraGross = data.charges.reduce((sum,c) => sum + cents(c.gross), 0);
  const applied = data.charges.reduce((sum,c) => sum + cents(c.gross) - cents(c.remaining), 0);
  const summary = [];
  if (base) summary.push(row('Invoice total' + (deposit && cents(deposit.amount) ? ' (includes deposit)' : ''), money((cents(base.amount) + extraGross) / 100), true));
  for (const p of data.payments) summary.push(row(p.label, p.amount, p.total));
  if (extraGross) summary.push(row('Additional charges including tolls', money(extraGross / 100)));
  if (applied) summary.push(row('Payments, credits and waivers on additional charges', money(applied / 100)));
  const due = row(Number(statement.due) === 0 ? 'Balance due · Paid in full' : 'Balance due', money(statement.due), true);
  summary.push(due.map(cell => ({ ...cell, fillColor: green, color: 'white', fontSize: 12 })));
  right.push(...data.notes.filter(Boolean), { unbreakable: true, stack: table('Rental balance', summary) });
  const signature = snapshot.match(/^Drawn Signature Image:[ \t]*(data:image\/png;base64,[A-Za-z0-9+/=]+)/m)?.[1];
  const signer = field('Typed Signature') || rental.agreement_signature_name;
  if ((signature || signer) && (rental.agreement_signed || rental.agreement_signed_at)) {
    flow.push({ unbreakable: true, stack: [caption('SIGNED ON THE RENTAL AGREEMENT'),
      ...(signature ? [{ image: signature, fit: [110, 30] }] : []),
      [signer, dateLabel(rental.agreement_signed_at)].filter(Boolean).join(' · ')] });
  }
  return {
    info: { title: 'Rent Me CT · Invoice ' + reference, author: 'Rent Me CT' },
    pageSize: 'LETTER', pageMargins: [30, 33, 30, 31], defaultStyle: { fontSize: 9, color: '#182D24' },
    header: page => page > 1 ? { text: 'Rent Me CT   /   Invoice   /   Reservation ' + reference, margin: [30, 12], fontSize: 8, color: green } : null,
    footer: (page,count) => ({ text: page + ' / ' + count, alignment: 'right', margin: [30, 8], fontSize: 8, color: muted }),
    content: [{ columns: [logo ? { image: logo, fit: [105, 36] } : subhead('Rent Me CT'),
      { stack: [{ text: 'INVOICE', fontSize: 20, color: green, bold: true }, 'Issued ' + dateLabel(issued)], alignment: 'right' }] },
      { columns: [{ width: '42%', stack: left }, { width: '*', stack: right }], columnGap: 18 }, ...flow]
  };
}
