import { agreementLogo } from "../_shared/agreementLogo.js";
import { invoiceDefinition } from "./invoiceLayout.js";
import { reservationDetails } from "./reservationDetails.js";
import { balanceBreakdown } from "./balanceLayout.js";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

async function rentalRows(client: SupabaseClient, table: string, columns: string, rentalId: string) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const {data,error} = await client.from(table).select(columns).eq("rental_id",rentalId).order("id").range(offset,offset+499);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}

// All recipient-facing actions render from the same reservation and statement.
export async function invoiceAttachment(client: SupabaseClient, rental: any, statement: any) {
  const [charges,tolls,periods,ledger,receipts,refunds] = await Promise.all([
    rentalRows(client,"rental_charge_items","id,name,description,total_amount,source_type,source_reference,charge_type,included_in_initial_payment",rental.id),
    rentalRows(client,"admin_tollspot_transactions","tollspot_transaction_id,occurred_at,entry_location,exit_location,admin_fee",rental.id),
    rentalRows(client,"rental_pricing_periods","starts_at,billing_units,daily_rate,rental_amount",rental.id),
    rentalRows(client,"rental_payments","payment_type,total_amount,status,paid_at,payment_received_date",rental.id),
    rentalRows(client,"external_payment_receipts","funding_kind,allocation_version,status,amount_cents,posted_at,received_date,refunded_at",rental.id),
    rentalRows(client,"rental_payment_refunds","status,amount,created_at",rental.id)
  ]) as any[][];
  const payments = ledger.filter(p=>['paid','succeeded','partially_paid'].includes(p.status)).map(p=>({
    label:(p.payment_type || 'Rental payment').replaceAll('_',' '),amount:p.total_amount,date:p.payment_received_date || p.paid_at,status:p.status
  }));
  if (!payments.length && rental.paid_at && rental.payment_amount_cents > 0) payments.push({label:'Original rental payment',amount:rental.payment_amount_cents/100,date:rental.paid_at,status:'paid'});
  for (const p of receipts.filter(p=>p.allocation_version===2 && ['posted','refunded'].includes(p.status))) {
    payments.push({label:p.funding_kind==='credit'?'Credit applied':'Payment received',amount:p.amount_cents/100,date:p.received_date||p.posted_at,status:'posted'});
    if (p.status==='refunded') payments.push({label:'Payment reversed',amount:-p.amount_cents/100,date:p.refunded_at,status:'refunded'});
  }
  for (const p of refunds.filter(p=>p.status==='succeeded')) payments.push({label:'Rental refund',amount:-p.amount,date:p.created_at,status:'refunded'});
  payments.sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  periods.sort((a,b)=>a.starts_at.localeCompare(b.starts_at));
  const {reference,office,duration} = reservationDetails(rental);
  const issued = new Date();
  const def = invoiceDefinition(statement,rental,reference,balanceBreakdown(statement.statement),{charges,tolls,periods,payments,office,duration,logo:agreementLogo,issued});
  const [{default: pdfMake},{default: fonts}] = await Promise.all([
    import("npm:pdfmake@0.3.15/build/pdfmake.js"),import("npm:pdfmake@0.3.15/build/vfs_fonts.js")
  ]);
  pdfMake.addVirtualFileSystem(fonts);
  // Keep the preview and attachment identical within the invoice issue date.
  const issueDay = new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(issued);
  Object.assign(def.info,{creationDate:new Date(issueDay+'T12:00:00Z')});
  const content = await pdfMake.createPdf(def).getBase64();
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(content));
  const revision = Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
  const filename = [rental.profiles?.full_name || rental.customer_name_snapshot || 'Customer',rental.vehicles?.name || reference,[rental.pickup_date,rental.return_date].filter(Boolean).join(' to ')].filter(Boolean).join(' - ').replace(/[<>:"/\\|?*\u0000-\u001f]/g,'-')+'.pdf';
  return {revision, attachment:{filename,content,type:'application/pdf',disposition:'attachment'}};
}
