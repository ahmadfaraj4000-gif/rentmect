// The three independently deployed readers format the immutable signing snapshot.
import { agreementLogo } from './agreementLogo.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);

export function taxRateSuffix(rate) {
  if (rate == null || rate === '' || !Number.isFinite(Number(rate))) return '';
  return ' (' + (Number(rate) * 100).toFixed(2) + '%)';
}

const styles = `
.rm-agreement{box-sizing:border-box;max-width:820px;margin:auto;padding:clamp(16px,4vw,38px);background:white;color:#192322;font:15px/1.52 Georgia,serif;overflow-wrap:anywhere;text-align:left}
.rm-agreement .rm-head{border-bottom:3px solid #146544;padding-bottom:14px;margin-bottom:18px}
.rm-agreement .rm-logo{display:block;width:148px;height:auto;margin:0 0 14px}
.rm-agreement .rm-title{font:600 32px/1.08 Georgia,serif;margin:0;color:#142e25}
.rm-agreement h3{font:700 16px/1.25 Arial,sans-serif;margin:22px 0 8px;color:#164c38;break-after:avoid}
.rm-agreement p{font:inherit;color:inherit;margin:0 0 8px;orphans:2;widows:2}
.rm-agreement dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 18px;margin:0}
.rm-agreement dl div{padding:7px 0;border-bottom:1px solid #d9e1dc;break-inside:avoid}
.rm-agreement .rm-wide{grid-column:1/-1}.rm-agreement dt{color:#435d52;font:700 11px/1.25 Arial,sans-serif}
.rm-agreement dd{margin:3px 0 0;font:15px/1.35 Georgia,serif}
.rm-agreement .rm-signature{border-top:2px solid #315e48;margin-top:24px;padding-top:12px;break-inside:avoid}
.rm-agreement .rm-signature img{display:block;max-width:240px;max-height:76px;object-fit:contain}
@media(max-width:480px){.rm-agreement dl{grid-template-columns:1fr}.rm-agreement .rm-title{font-size:25px}}
`;
const printStyles = `@page{size:letter;margin:.62in .72in .65in;@bottom-right{content:"Rent Me CT   ·   " counter(page) " / " counter(pages);font:9pt Arial,sans-serif;color:#435d52}}
body{margin:0;background:#edf1ee}.rm-agreement{margin:20px auto}
@media print{body{background:white}.rm-agreement{padding:0;margin:0;max-width:none;font-size:10.5pt}.rm-agreement h3{font-size:12pt}.rm-agreement dd{font-size:10.5pt}.rm-agreement dl{grid-template-columns:repeat(2,minmax(0,1fr))}.rm-agreement dl div{padding:4pt 0}.rm-agreement .rm-title{font-size:24pt}}`;

export function agreementMarkup(snapshot, signedAt, paper=false) {
  const source = String(snapshot || '');
  const extensionText = source.startsWith('APPROVED EXTENSION ADDENDUM\n') ? source.slice(0, source.indexOf('\n\n')) : '';
  const original = extensionText ? source.slice(extensionText.length + 2) : source;
  const extension = extensionText ? '<section><h3>Approved extension addendum</h3>' +
    extensionText.split('\n').slice(1).map(line => '<p>' + escape(line) + '</p>').join('') + '</section>' : '';
  const signature = /Drawn Signature Image:\s*(data:image\/png;base64,[A-Za-z0-9+/=]+)/.exec(source)?.[1];
  const lines = original.replace(/Drawn Signature Image:[ \t]*(?:data:image\/png;base64,[^\s]+|Pending)/g,'').split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === 'AUTO-FILLED RENTAL DETAILS');
  const end = lines.findIndex((line,i) => i > start && /^-{10,}$/.test(line.trim()));
  const details = start >= 0 && end > start ? lines.slice(start+1,end) : [];
  const body = details.length ? [...lines.slice(0,start), ...lines.slice(end+1)] : lines;
  const fields = new Map();
  const groups = [];
  let rows = [];
  let signer = '';
  const record = [];
  function flush() { if (rows.length) groups.push('<dl>'+rows.join('')+'</dl>'); rows=[]; }
  for (const raw of details) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const match = /^([^:]{1,80}):(?:\s+(.*)|$)/.exec(line);
    if (!match) { flush(); groups.push('<p>'+escape(line)+'</p>'); continue; }
    const [,key,value = ''] = match;
    fields.set(key,value);
    if (key === 'Typed Signature') { signer = value; continue; }
    const cell=(value.length > 85 ? '<div class="rm-wide"><dt>' : '<div><dt>')+escape(key)+'</dt><dd>'+escape(value)+'</dd></div>';
    if (['Agreement Version','Signed Snapshot Generated','Signature Entry Method'].includes(key)) record.push(cell);
    else rows.push(cell);
  }
  flush();
  let heading = '', paragraphs = [];
  const terms = [];
  function section() {
    if (paragraphs.length || heading) terms.push((heading ? '<h3>'+escape(heading)+'</h3>' : '')+paragraphs.join(''));
    paragraphs=[];
  }
  recordPeriodRates(fields,details.join('\n'))
  const filled=repeatRecordedFields(body.join('\n'),fields,signedAt,paper);
  for (const raw of filled.split('\n')) {
    const line=raw.trim();
    if (!line || line==='RENTMECT' || line==='MASTER VEHICLE RENTAL AGREEMENT') continue;
    if (/^[A-Z][A-Z &’'/,();.0-9–-]+$/.test(line)) { section(); heading=line; continue; }
    paragraphs.push('<p>'+escape(line)+'</p>');
  }
  section();
  const signed = signer && signer !== 'Pending';
  const signatureBlock = signed || signature || signedAt ? '<section class="rm-signature"><h3>Renter signature</h3>'+
    (signature ? '<img src="'+escape(signature)+'" alt="Electronic renter signature">' : '')+
    (signed ? '<p>'+escape(signer)+'</p>' : '')+(signedAt ? '<p>Signed '+escape(signedAt)+'</p>' : '')+'</section>' : '';
  return '<style>'+styles+'</style><article class="rm-agreement"><header class="rm-head"><img class="rm-logo" src="'+agreementLogo+'" alt="Rent Me CT"><h2 class="rm-title">Master Vehicle Rental Agreement</h2></header>'+
    extension+(groups.length ? (extensionText ? '<h3>Originally signed rental details</h3>' : '<h3>Rental details</h3>')+groups.join('') : '')+terms.join('')+signatureBlock+(record.length ? '<h3>Agreement record</h3><dl>'+record.join('')+'</dl>' : '')+'</article>';
}

export function agreementCopy(rental) {
  if (!rental?.agreement_snapshot) throw new Error('No saved signed agreement is available.');
  const name = rental.agreement_signature_name || rental.profiles?.full_name || 'Customer';
  const title = name+' - Agreement - '+(rental.pickup_date || 'start')+' to '+(rental.return_date || 'end');
  const filename = title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'-').trim().slice(0,180)+'.html';
  const html='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+'</title></head><body>'+agreementMarkup(rental.agreement_snapshot,rental.agreement_signed_at)+'<style>'+printStyles+'</style></body></html>';
  return {title,filename,html};
}


// Fill only blank labels on the display copy using that same signature's recorded details.
// Never write back to the signed text or substitute a later customer profile.
function repeatRecordedFields(body,fields,signedAt,paper) {
  const keys={'Full Legal Name':'Renter Name','Rental Start Date':'Pickup Date/Time','Rental End Date':'Return Date/Time','Young Driver Fee':'Under-25 Rental Markup','Odometer Out':'Starting Mileage'}
  const signer=fields.get('Typed Signature')
  let bottom=false
  return body.split('\n').map(line=>{
    if(line.trim()==='SIGNATURES'||line.trim()==='RENTAL ADDENDUM')bottom=true
    if(!bottom||!line.includes('___'))return line
    const key=line.split(':')[0].trim()
    if(!paper&&signer&&signer!=='Pending'&&['Renter’s Signature','Renter Signature','Printed Name','Date'].includes(key)){
      if(key==='Date')return line
      const when=signedAt||fields.get('Signed Snapshot Generated')
      return key+': '+signer+(when?' · '+when:'')
    }
    if(!/^([^:]+):\s*\$?_+(?: Time: _+)?\s*$/.test(line))return line
    const value=fields.get(keys[key]||key)
    return value&&value!=='Pending'?key+': '+value:line
  }).join('\n')
}

export function printableSnapshot(source,signedAt) {
  const header=source.match(/AUTO-FILLED RENTAL DETAILS([\s\S]*?)\n-{10,}/)?.[1]
  if(!header)return source
  const fields=new Map(header.split('\n').map(s=>[s.split(':')[0],s.slice(s.indexOf(':')+1).trim()]))
  recordPeriodRates(fields,header)
  return repeatRecordedFields(source,fields,signedAt,false)
}

function recordPeriodRates(fields,header) {
  if (/^\$[\d,]/.test(fields.get('Daily Rate')||'')) return
  const periods=header.split(/\r?\n/).map(line=>
    /^(.{1,60} through .{1,60}): (\$[\d,]+(?:\.\d{1,2})?)\/day(?:;|$)/.exec(line.trim())
  ).filter(Boolean)
  if (!periods.length) return
  const rates=new Set(periods.map(m=>m[2]))
  fields.set('Daily Rate',rates.size===1?periods[0][2]:periods.map(m=>m[2]+' ('+m[1]+')').join(' · '))
}
