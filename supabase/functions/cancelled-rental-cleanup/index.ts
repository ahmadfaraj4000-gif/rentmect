import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@19.2.0";

const url = Deno.env.get("SUPABASE_URL")!;
const service = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "OPTIONS, POST",
  "Content-Type": "application/json",
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers});

async function closeUnpaidSession(rentalId: string, sessionId: string, background = false) {
  const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!);
  let session = await stripe.checkout.sessions.retrieve(sessionId);
  if ((session.metadata?.rental_id || session.client_reference_id) !== rentalId)
    throw Error("Checkout does not belong to this rental.");
  if (session.status === "open") {
    try { session = await stripe.checkout.sessions.expire(sessionId); }
    catch { session = await stripe.checkout.sessions.retrieve(sessionId); }
  }
  // A completed checkout belongs to payment reconciliation. Keep its reference.
  if (background && session.status === "complete") return;
  if (session.status !== "expired" || session.payment_status !== "unpaid")
    throw Error("Stripe has not confirmed this checkout is closed and unpaid. The rental has been retained.");
  const {error} = await service.from("rentals").update({stripe_checkout_session_id:null})
    .eq("id", rentalId).eq("status", "cancelled").eq("stripe_checkout_session_id", sessionId);
  if (error) throw error;
}

async function processJob(id: string) {
  const {data: job, error} = await service.from("cancelled_rental_cleanup").select("*").eq("id",id).maybeSingle();
  if (error) throw error;
  if (!job) return;
  if (job.session_id) {
    const rental = await service.from("rentals").select("status,stripe_checkout_session_id").eq("id",job.rental_id).maybeSingle();
    if (rental.error) throw rental.error;
    if (rental.data?.status === "cancelled" && rental.data.stripe_checkout_session_id === job.session_id)
      await closeUnpaidSession(job.rental_id, job.session_id, true);
  }
  for (const bucket of ["rental-documents","rental-photos","rental-inspections"]) {
    const paths = job.files.filter((f: {bucket:string}) => f.bucket === bucket).map((f: {path:string}) => f.path);
    for (let offset=0; offset<paths.length; offset+=100) {
      const removed = await service.storage.from(bucket).remove(paths.slice(offset, offset+100));
      if (removed.error) throw removed.error;
    }
  }
  const cleared = await service.from("cancelled_rental_cleanup").delete().eq("id",id);
  if (cleared.error) throw cleared.error;
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok",{headers});
  if (req.method !== "POST") return reply({error:"POST required."},405);
  try {
    const {job,rentalId,confirm} = await req.json();
    if (job) {
      await processJob(job);
      return reply({ok:true});
    }
    if (confirm !== true || !rentalId) return reply({error:"Confirm permanent deletion."},400);
    const user = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global:{headers:{Authorization:req.headers.get("Authorization") || ""}},
    });
    // Both calls check operations access and eligibility. Confirmation takes a fresh row lock.
    const review = await user.rpc("delete_cancelled_checkout",{p_rental_id:rentalId,p_confirm:false});
    if (review.error) throw review.error;
    if (review.data.sessionId) await closeUnpaidSession(rentalId,review.data.sessionId);
    const result = await user.rpc("delete_cancelled_checkout",{p_rental_id:rentalId,p_confirm:true});
    if (result.error) throw result.error;
    if (result.data.cleanupId) {
      try { await processJob(result.data.cleanupId); }
      catch { console.error("Rental deleted. File cleanup queued for retry."); }
    }
    return reply({deleted:true});
  } catch (error) {
    return reply({error:(error as {message?:string})?.message || "Rental cleanup could not complete."},409);
  }
});
