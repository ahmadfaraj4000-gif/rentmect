const office = '12 Holmes Circle, Farmington, CT';
export function reservationDetails(r) {
  const p = r.profiles || {}, v = r.vehicles || {};
  const reference = r.merchant_reservation_number || r.reservation_number || r.booking_number || r.confirmation_code || r.id.slice(0,6).toUpperCase();
  const stamp = (date,time) => [date, time && time + ' ET'].filter(Boolean).join(' ');
  function localMinutes(date, time = '') {
    const m = /^(\d{1,2}):(\d{2})(?::\d\d)?\s*(AM|PM)?$/i.exec(time.trim());
    if (!date || !m) return NaN;
    const hour = m[3] ? Number(m[1]) % 12 + (m[3].toUpperCase() === 'PM' ? 12 : 0) : Number(m[1]);
    return Date.parse(date+'T00:00:00Z') / 60000 + hour*60 + Number(m[2]);
  }
  const minutes = localMinutes(r.return_date,r.return_time || '') - localMinutes(r.pickup_date,r.pickup_time || '');
  const duration = Number.isFinite(minutes) && minutes >= 0 ? [[Math.floor(minutes/1440),'day'],[Math.floor(minutes%1440/60),'hour'],[minutes%60,'minute']]
    .filter(([n]) => n).map(([n,u])=>n+' '+u+(n===1?'':'s')).join(' ') : '';
  const model = [v.model_year || v.year,v.brand,v.model].filter(Boolean).join(' ');
  const fields = [
    ['Reservation', reference], ['Renter',p.full_name || r.customer_name_snapshot], ['Phone',p.phone || r.customer_phone_snapshot],
    ['Email',p.email || r.customer_email_snapshot], ['Vehicle', [...new Set([v.name,model].filter(Boolean))].join(' · ')],
    ['Vehicle type',v.vehicle_type], ['VIN',v.vin], ['Plate',[v.plate_state,v.plate_number].filter(Boolean).join(' ')],
    ['Pickup',stamp(r.pickup_date,r.pickup_time)], ['Pickup location',r.pickup_location || office],
    ['Drop-off',stamp(r.return_date,r.return_time)], ['Drop-off location',r.return_location || /^Return Location:[ \t]*([^\n_]+)/m.exec(r.agreement_snapshot || '')?.[1]?.trim() || office],
    ['Scheduled duration', duration]
  ];
  return { reference, fields, duration, office };
}
export function reservationEmail(r, escape) {
  if (!r) return {html:'',text:''};
  const { fields } = reservationDetails(r);
  const rows = fields.map(([key,value]) => [key,value || 'Unavailable']);
  return { html:'<h2>Reservation details</h2><table cellpadding="3" cellspacing="0">'+rows.map(([k,v])=>'<tr><th align="left" valign="top">'+escape(k)+'</th><td>'+escape(v)+'</td></tr>').join('')+'</table>',
    text:'Reservation details\n'+rows.map(([k,v])=>k+': '+v).join('\n')+'\n\n' };
}
