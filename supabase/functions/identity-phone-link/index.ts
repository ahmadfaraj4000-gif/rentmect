import { adminClient, corsHeaders, normalizeUSPhone, requireUser } from "../_shared/phone-verification.ts";

function reply(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { ...corsHeaders, "Cache-Control": "no-store" } });
}

async function digest(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

const expired = () => reply({ error: "This link is no longer available. Request a new text from your booking." }, 410);

async function openLink(token: unknown) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return expired();
  const tokenHash = await digest(token);
  const { data: link, error } = await adminClient!.from("identity_phone_links")
    .select("session_id,user_id").eq("token_hash", tokenHash).is("used_at", null)
    .gt("expires_at", new Date().toISOString()).maybeSingle();
  if (error) throw error;
  if (!link) return expired();
  const response = await fetch("https://api.stripe.com/v1/identity/verification_sessions/" + encodeURIComponent(link.session_id), {
    headers: { Authorization: "Bearer " + Deno.env.get("STRIPE_SECRET_KEY") },
  });
  if (!response.ok) throw new Error("Stripe unavailable");
  const session = await response.json();
  if (session.metadata?.user_id !== link.user_id || session.status !== "requires_input" || !session.url) return expired();
  if (new URL(session.url).origin !== "https://verify.stripe.com") throw new Error("Unexpected identity destination");
  const consumed = await adminClient!.rpc("consume_identity_phone_link", { p_hash: tokenHash });
  if (consumed.error) throw consumed.error;
  return consumed.data ? reply({ url: session.url }) : expired();
}

async function sendLink(request: Request) {
  let user;
  try { user = await requireUser(request); } catch { return reply({ error: "Sign in to request a verification link." }, 401); }
  const sid = Deno.env.get("TWILIO_ACCOUNT_SID");
  const auth = Deno.env.get("TWILIO_AUTH_TOKEN");
  const service = Deno.env.get("TWILIO_MESSAGING_SERVICE_SID");
  const from = Deno.env.get("TWILIO_PHONE_NUMBER");
  if (!sid || !auth || !(service || from)) throw new Error("SMS unavailable");
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2,"0")).join("");
  const tokenHash = await digest(token);
  const { data, error } = await adminClient!.rpc("reserve_identity_phone_link", { p_user: user.id, p_hash: tokenHash }).single();
  if (error) {
    if (error.code === "P0001") return reply({ error: error.message }, /wait|limit/i.test(error.message) ? 429 : 409);
    throw error;
  }
  const row = data as { phone: string; expires_at: string };
  const url = new URL(Deno.env.get("RENTMECT_CLIENT_PORTAL_URL") || "https://login.rentmect.com");
  url.search = "?identityPhone=1";
  url.hash = token;
  const to = normalizeUSPhone(row.phone);
  const form = new URLSearchParams({ To: to, Body: `Rent Me CT: You requested an ID check. Open this private link within 15 minutes: ${url.href} Do not share it.` });
  form.set(service ? "MessagingServiceSid" : "From", service || from!);
  const sent = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST", headers: { Authorization: "Basic " + btoa(sid + ":" + auth) }, body: form,
  });
  if (!sent.ok) {
    await adminClient!.from("identity_phone_links").update({ used_at: new Date().toISOString() }).eq("token_hash", tokenHash);
    return reply({ error: "The text could not be sent. Continue on this device or request another link in one minute." }, 502);
  }
  return reply({ lastFour: to.slice(-4), expiresAt: row.expires_at });
}

Deno.serve(async request => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return reply({ error: "POST required." }, 405);
  try {
    const payload = await request.json();
    if (payload.action === "open") return await openLink(payload.token);
    if (payload.action === "send") return await sendLink(request);
    return reply({ error: "Unknown action." }, 400);
  } catch { return reply({ error: "Verification is temporarily unavailable. Please try again." }, 503); }
});
