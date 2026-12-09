import { agreementLogo } from "../_shared/agreementLogo.js";
import { reservationEmail } from "./reservationDetails.js";
import { invoiceAttachment } from "./invoiceAttachment.ts";
import { balanceBreakdown, balanceHtml, balanceText } from "./balanceLayout.js";
import { agreementCopy } from "../_shared/agreementCopy.js";
import { allocatedPaymentMessage } from '../_shared/allocated-payment-message.ts';
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey, x-rentmect-email-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SERVICE_ROLE_KEY") || "";
const sendGridApiKey = Deno.env.get("SENDGRID_API_KEY") || "";
const fromEmail = Deno.env.get("SENDGRID_FROM_EMAIL") || "no-reply@rentmect.com";
const fromName = Deno.env.get("SENDGRID_FROM_NAME") || "Rent Me CT";
const replyToEmail = Deno.env.get("SENDGRID_REPLY_TO_EMAIL") || fromEmail;
const workerSecret = Deno.env.get("RENTMECT_EMAIL_WORKER_SECRET") || "";
const webhookSecret = Deno.env.get("SENDGRID_EVENT_WEBHOOK_SECRET") || "";
const clientPortalUrl = Deno.env.get("RENTMECT_CLIENT_PORTAL_URL") || "https://login.rentmect.com";
const businessPhone = Deno.env.get("RENTMECT_PHONE") || "860-558-6031";
const emailLogoUrl = Deno.env.get("RENTMECT_EMAIL_LOGO_URL") || "https://admin.rentmect.com/assets/logo.png";
const marketingGroupId = Number(Deno.env.get("SENDGRID_MARKETING_UNSUBSCRIBE_GROUP_ID") || 0);
const adminClient = supabaseUrl && serviceRoleKey
  ? createClient(supabaseUrl, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;

type Json = Record<string, unknown>;
type Recipient = { user_id?: string | null; email: string; full_name?: string | null };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function assertConfigured() {
  if (!adminClient || !sendGridApiKey) throw new Error("SendGrid email delivery is not configured.");
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function sanitizeTemplateHtml(value: unknown) {
  return String(value || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/\son\w+\s*=\s*(["']).*?\1/gi, "")
    .replace(/javascript:/gi, "");
}

function render(value: unknown, variables: Json) {
  return String(value || "").replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (_match, key) => escapeHtml(variables[key]));
}

function emailShell(content: string, preheader = "", marketing = false) {
  const unsubscribe = marketing
    ? '<p style="margin:20px 0 0;font-size:12px;color:#6b7280"><a href="<%asm_group_unsubscribe_url%>" style="color:#374151">Unsubscribe from promotional emails</a></p>'
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Rent Me CT</title><style>.rentmect-email-content h1,.rentmect-email-content h2{color:#123d2b}.rentmect-email-content a{color:#0b6b3a;font-weight:700}.rentmect-email-content p{margin-top:0}.rentmect-email-content strong{color:#17211c}</style></head><body style="margin:0;background:#f3f5f4;font-family:Arial,sans-serif;color:#17211c"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(preheader)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f3f5f4;padding:24px 12px"><tr><td align="center"><table role="presentation" width="620" cellspacing="0" cellpadding="0" style="max-width:620px;width:100%;background:#fff;border:1px solid #dce3df;border-top:6px solid #d71920;border-radius:12px;overflow:hidden"><tr><td align="center" style="padding:18px 28px;background:#fff;border-bottom:4px solid #0b6b3a"><img src="${escapeHtml(emailLogoUrl)}" width="180" height="63" alt="Rent Me CT" style="display:block;width:180px;height:auto;max-width:100%;border:0;outline:none;text-decoration:none"><div style="display:none;color:#123d2b;font-size:20px;font-weight:800">Rent Me CT</div></td></tr><tr><td class="rentmect-email-content" style="padding:30px 28px;line-height:1.6">${content}<hr style="border:0;border-top:1px solid #dce3df;margin:28px 0 18px"><p style="margin:0;font-size:12px;color:#6e7a74">Rent Me CT · 12 Holmes Circle, Farmington, CT</p>${unsubscribe}</td></tr></table></td></tr></table></body></html>`;
}

function renderTransactionalHtml(template: { html_body: unknown; preheader?: unknown }, variables: Json, breakdown?: ReturnType<typeof balanceBreakdown>, details = "") {
  const body = sanitizeTemplateHtml(template.html_body);
  // Substitute only the trusted layout. Customer-provided values are escaped inside balanceHtml.
  const html = breakdown ? body.split(/<pre\b[^>]*>\s*{{\s*statement\s*}}\s*<\/pre>|{{\s*statement\s*}}/gi)
    .map(part => render(part, variables)).join(balanceHtml(breakdown, escapeHtml)) : render(body, variables);
  return emailShell(details + html, render(template.preheader, variables));
}

const rentalEmailSelect = "*,vehicles(*),profiles!rentals_user_id_profiles_fkey(full_name,email,phone)";
async function emailRental(id: string, owner?: string) {
  let query = adminClient!.from("rentals").select(rentalEmailSelect).eq("id",id);
  if (owner) query = query.eq("user_id",owner);
  const { data,error } = await query.single();
  if (error) throw error;
  return data;
}

function financialEmail(...parts: unknown[]) {
  return /balance|payment|receipt|deposit|refund|credit|invoice|charge|billing|amount due|discount|surcharge|amendment|extension|collection|fee|toll/i.test(parts.join(" "));
}

async function previewRentalBalance(req: Request) {
  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "Sign in to preview the email." }, 401);
  const { rentalId, includeInvoice, documentOnly } = await req.json();
  const caller = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  if (documentOnly && includeInvoice) {
    const [balance] = await Promise.all([
      caller.rpc("rental_balance_statement", { p_rental_id: rentalId }),
      requireAdmin(req)
    ]);
    if (balance.error) return json({error:balance.error.message}, balance.error.code === "42501" ? 403 : 400);
    const rental = await emailRental(rentalId);
    const file = await invoiceAttachment(adminClient!,rental,balance.data);
    return json({statement:balance.data,...file});
  }
  const { data: statement, error } = await caller.rpc("rental_balance_statement", { p_rental_id: rentalId });
  if (error) return json({ error: error.message }, error.code === "42501" ? 403 : 400);
  const { data: template, error: templateError } = await adminClient!.from("email_templates")
    .select("html_body,preheader").eq("template_key", "renter_balance_statement").eq("enabled", true).single();
  if (templateError) return json({ error: "The rental balance email template is unavailable." }, 409);
  const breakdown = balanceBreakdown(statement.statement);
  const rental = await emailRental(rentalId);
  const details = reservationEmail(rental, escapeHtml);
  let file;
  if (includeInvoice) {
    await requireAdmin(req);
    file = await invoiceAttachment(adminClient!,rental,statement);
  }
  return json({ statement, breakdown, ...file, html: renderTransactionalHtml(template, {
    statement: statement.statement,
    manage_booking_url: "https://login.rentmect.com/?billing=1&statement=" + rentalId,
  }, breakdown, details.html) });
}

async function requireAdmin(req: Request, permissionKey?: string) {
  assertConfigured();
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new Response(JSON.stringify({ error: "Admin sign-in required." }), { status: 401 });
  const { data, error } = await adminClient!.auth.getUser(token);
  if (error || !data.user?.id) throw new Response(JSON.stringify({ error: "Admin session expired." }), { status: 401 });
  const { data: profile } = await adminClient!.from("profiles").select("role,staff_role").eq("id", data.user.id).single();
  if (String(profile?.role || "").toLowerCase() !== "admin" || String(profile?.staff_role || "customer") === "customer") {
    throw new Response(JSON.stringify({ error: "Admin access required." }), { status: 403 });
  }
  if (permissionKey && profile?.staff_role === "employee") {
    const { data: permission } = await adminClient!.from("employee_permissions").select("enabled").eq("permission_key", permissionKey).single();
    if (permission?.enabled !== true) throw new Response(JSON.stringify({ error: "Your Employee role does not have permission for this action." }), { status: 403 });
  }
  return data.user;
}

function requireWorker(req: Request) {
  assertConfigured();
  if (!workerSecret || req.headers.get("x-rentmect-email-secret") !== workerSecret) {
    throw new Response(JSON.stringify({ error: "Worker authorization failed." }), { status: 401 });
  }
}

async function sendMail(params: {
  to: string;
  toName?: string | null;
  subject: string;
  html: string;
  text?: string;
  marketing?: boolean;
  customArgs?: Record<string, string>;
  attachments?: Array<{ content: string; type: string; filename: string; disposition: string; content_id?: string }>;
}) {
  const payload: Json = {
    personalizations: [{
      to: [{ email: params.to, name: params.toName || undefined }],
      custom_args: params.customArgs || {},
    }],
    from: { email: fromEmail, name: fromName },
    reply_to: { email: replyToEmail, name: fromName },
    subject: params.subject,
    content: [
      { type: "text/plain", value: params.text || params.subject },
      { type: "text/html", value: params.html },
    ],
    categories: [params.marketing ? "rentmect_marketing" : "rentmect_transactional"],
  };
  if (params.attachments) payload.attachments = params.attachments;
  if (params.marketing && marketingGroupId > 0) payload.asm = { group_id: marketingGroupId };

  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sendGridApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`SendGrid rejected the email (${response.status}): ${detail.slice(0, 600)}`);
  }
  return response.headers.get("x-message-id") || "";
}

async function processOutbox(limit = 25, balanceJobId?: string) {
  let query = adminClient!
    .from("email_outbox")
    .select("*, email_templates(*)")
    .in("status", ["pending", "failed"])
    .lte("next_attempt_at", new Date().toISOString())
    .lt("attempts", 5)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (balanceJobId) query = query.eq("id", balanceJobId).eq("email_type", "renter_balance_statement");
  const { data: jobs, error } = await query;
  if (error) throw error;

  const results = [];
  for (const job of jobs || []) {
    const { data: claim, error: claimError } = await adminClient!.from("email_outbox")
      .update({ status: "processing", attempts: job.attempts + 1 })
      .eq("id", job.id).eq("status", job.status).eq("attempts", job.attempts).select("id,payload").maybeSingle();
    if (claimError) throw claimError;
    if (!claim) continue;
    const template = Array.isArray(job.email_templates) ? job.email_templates[0] : job.email_templates;
    if (!template?.enabled) {
      await adminClient!.from("email_outbox").update({ status: "cancelled", last_error: "Template disabled." }).eq("id", job.id);
      continue;
    }
    let messageId: string;
    try {
      const variables = claim.payload || {};
      const subject = render(template.subject, variables);
      const breakdown = job.email_type === "renter_balance_statement" ? balanceBreakdown(variables.statement) : undefined;
      const financial = financialEmail(job.email_type, template.template_key, template.subject, template.text_body);
      const rental = financial && job.rental_id ? await emailRental(job.rental_id, job.user_id) : null;
      if (rental && String(rental.profiles?.email || rental.customer_email_snapshot || "").trim().toLowerCase() !== String(job.recipient_email).trim().toLowerCase()) {
        const isBookingDocument = ["booking_confirmation", "signed_renter_copy"].includes(job.email_type);
        if (!isBookingDocument) throw Error("Rental recipient changed. Review the queued email.");
        const {data: destination, error} = await adminClient!.from("rental_receipt_destinations").select("email")
          .eq("rental_id", job.rental_id).eq("user_id", job.user_id).maybeSingle();
        if (error) throw error;
        if (destination?.email !== job.recipient_email) throw Error("Booking document recipient changed.");
      }
      const details = reservationEmail(rental,escapeHtml);
      const html = renderTransactionalHtml(template, variables, breakdown, details.html);
      const text = breakdown ? String(template.text_body || "{{statement}}").replace(/{{\s*(\w+)\s*}}/g, (_, key) => key === "statement" ? balanceText(breakdown) : String(variables[key] ?? "")) : render(template.text_body || template.subject, variables);
      messageId = await sendMail({
        to: job.recipient_email,
        toName: job.recipient_name,
        subject,
        html,
        text: details.text + text,
        customArgs: { outbox_id: job.id, rental_id: job.rental_id || "", email_type: job.email_type },
      });
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const retryMinutes = Math.min(60, 2 ** attempts);
      await adminClient!.from("email_outbox").update({
        status: "failed",
        last_error: error instanceof Error ? error.message : "Email send failed.",
        next_attempt_at: new Date(Date.now() + retryMinutes * 60_000).toISOString(),
      }).eq("id", job.id);
      results.push({ id: job.id, status: "failed" });
      continue;
    }
    const { error: saveError } = await adminClient!.from("email_outbox").update({
      status: "sent", sent_at: new Date().toISOString(), provider_message_id: messageId, last_error: null
    }).eq("id", job.id);
    if (saveError) throw saveError;
    results.push({ id: job.id, status: "sent" });
  }
  return results;
}

async function sendRentalBalance(req: Request) {
  assertConfigured();
  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "Sign in to send the balance." }, 401);
  const { rentalId, requestId, statement } = await req.json();
  const caller = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY") || "", {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  // The RPC authorizes operations staff, validates the preview and reuses the same job on retries.
  const { data: id, error } = await caller.rpc("email_rental_balance_statement", {
    p_rental_id: rentalId, p_request_id: requestId, p_preview: statement
  });
  if (error) return json({ error: error.message }, error.code === "42501" ? 403 : 400);
  await processOutbox(1, id);
  const { data: job, error: readError } = await adminClient!.from("email_outbox")
    .select("status,attempts,last_error,next_attempt_at").eq("id", id).single();
  if (readError) throw readError;
  return json(job);
}

async function campaignAudience(campaign: Json): Promise<Recipient[]> {
  const { data: profiles, error } = await adminClient!
    .from("profiles")
    .select("id,email,full_name,email_marketing_opt_in,email_marketing_unsubscribed_at")
    .eq("email_marketing_opt_in", true)
    .is("email_marketing_unsubscribed_at", null)
    .not("email", "is", null);
  if (error) throw error;
  let recipients = (profiles || []).map((profile) => ({ user_id: profile.id, email: String(profile.email).trim().toLowerCase(), full_name: profile.full_name }));
  const audienceType = String(campaign.audience_type || "marketing_opted_in");
  const selectedIds = new Set((campaign.selected_user_ids as string[] || []).map(String));
  if (audienceType === "selected") return recipients.filter((recipient) => recipient.user_id && selectedIds.has(recipient.user_id));
  if (audienceType === "marketing_opted_in") return recipients;

  const { data: rentals, error: rentalsError } = await adminClient!
    .from("rentals")
    .select("user_id,status,pickup_date,payment_status");
  if (rentalsError) throw rentalsError;
  const today = new Date().toISOString().slice(0, 10);
  const ids = new Set((rentals || []).filter((rental) => {
    const status = String(rental.status || "").toLowerCase();
    if (audienceType === "active_rentals") return ["ready_for_pickup", "approved", "active", "overdue", "return_initiated"].includes(status);
    if (audienceType === "upcoming_pickups") return rental.pickup_date >= today && String(rental.payment_status || "").toLowerCase() === "paid" && !["completed", "cancelled"].includes(status);
    if (audienceType === "past_customers") return status === "completed";
    return false;
  }).map((rental) => rental.user_id));
  return recipients.filter((recipient) => recipient.user_id && ids.has(recipient.user_id));
}

async function processCampaign(campaignId: string, batchSize = 60) {
  const { data: campaign, error } = await adminClient!.from("email_campaigns").select("*").eq("id", campaignId).single();
  if (error || !campaign) throw new Error(error?.message || "Campaign not found.");
  if (["completed", "cancelled"].includes(campaign.status)) return { campaignId, status: campaign.status };

  const { count } = await adminClient!.from("email_campaign_recipients").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId);
  if (!count) {
    const recipients = await campaignAudience(campaign);
    if (!recipients.length) {
      await adminClient!.from("email_campaigns").update({ status: "failed", last_error: "No eligible opted-in recipients matched this audience." }).eq("id", campaignId);
      return { campaignId, status: "failed", recipients: 0 };
    }
    const { error: recipientError } = await adminClient!.from("email_campaign_recipients").insert(recipients.map((recipient) => ({
      campaign_id: campaignId,
      user_id: recipient.user_id,
      email: recipient.email,
      customer_name: recipient.full_name,
    })));
    if (recipientError) throw recipientError;
    await adminClient!.from("email_campaigns").update({ recipient_count: recipients.length, status: "sending", last_error: null }).eq("id", campaignId);
  } else {
    await adminClient!.from("email_campaigns").update({ status: "sending" }).eq("id", campaignId);
  }

  const { data: pending, error: pendingError } = await adminClient!
    .from("email_campaign_recipients")
    .select("*")
    .eq("campaign_id", campaignId)
    .eq("status", "pending")
    .limit(batchSize);
  if (pendingError) throw pendingError;

  for (const recipient of pending || []) {
    const variables = {
      customer_name: recipient.customer_name || "Customer",
      customer_first_name: String(recipient.customer_name || "Customer").split(/\s+/)[0],
      business_address: "12 Holmes Circle, Farmington, CT",
    };
    try {
      const messageId = await sendMail({
        to: recipient.email,
        toName: recipient.customer_name,
        subject: render(campaign.subject, variables),
        html: emailShell(render(sanitizeTemplateHtml(campaign.html_body), variables), render(campaign.preheader, variables), true),
        text: render(campaign.text_body || campaign.subject, variables),
        marketing: true,
        customArgs: { campaign_id: campaignId, recipient_id: recipient.id },
      });
      await adminClient!.from("email_campaign_recipients").update({ status: "processed", processed_at: new Date().toISOString(), provider_message_id: messageId, error: null }).eq("id", recipient.id);
    } catch (error) {
      await adminClient!.from("email_campaign_recipients").update({ status: "failed", error: error instanceof Error ? error.message : "Send failed." }).eq("id", recipient.id);
    }
  }

  const { data: totals } = await adminClient!.from("email_campaign_recipients").select("status").eq("campaign_id", campaignId);
  const sentCount = (totals || []).filter((item) => ["processed", "delivered"].includes(item.status)).length;
  const failedCount = (totals || []).filter((item) => ["failed", "bounced", "spam"].includes(item.status)).length;
  const pendingCount = (totals || []).filter((item) => item.status === "pending").length;
  await adminClient!.from("email_campaigns").update({
    status: pendingCount ? "sending" : "completed",
    sent_count: sentCount,
    failed_count: failedCount,
    sent_at: pendingCount ? null : new Date().toISOString(),
  }).eq("id", campaignId);
  return { campaignId, status: pendingCount ? "sending" : "completed", sentCount, failedCount, pendingCount };
}

async function processDueCampaigns() {
  const now = new Date().toISOString();
  const [sendingResult, scheduledResult] = await Promise.all([
    adminClient!
      .from("email_campaigns")
      .select("id")
      .eq("status", "sending")
      .limit(10),
    adminClient!
    .from("email_campaigns")
    .select("id")
      .eq("status", "scheduled")
      .lte("scheduled_for", now)
      .limit(10),
  ]);
  if (sendingResult.error) throw sendingResult.error;
  if (scheduledResult.error) throw scheduledResult.error;
  const data = [...(sendingResult.data || []), ...(scheduledResult.data || [])]
    .filter((campaign, index, items) => items.findIndex((item) => item.id === campaign.id) === index)
    .slice(0, 10);
  const results = [];
  for (const campaign of data) results.push(await processCampaign(campaign.id));
  return results;
}

async function handleCampaign(req: Request) {
  const user = await requireAdmin(req, "communications.templates");
  const payload = await req.json();
  const scheduledFor = payload.scheduledFor ? new Date(payload.scheduledFor) : null;
  if (!payload.name || !payload.subject || !payload.htmlBody) return json({ error: "Campaign name, subject, and email body are required." }, 400);
  if (payload.audienceType === "selected" && !payload.selectedUserIds?.length) return json({ error: "Select at least one opted-in customer." }, 400);
  const status = scheduledFor && scheduledFor.getTime() > Date.now() ? "scheduled" : "sending";
  const { data: campaign, error } = await adminClient!.from("email_campaigns").insert({
    name: String(payload.name).trim(),
    template_id: payload.templateId || null,
    subject: String(payload.subject).trim(),
    preheader: String(payload.preheader || "").trim(),
    html_body: sanitizeTemplateHtml(payload.htmlBody),
    text_body: String(payload.textBody || "").trim(),
    audience_type: payload.audienceType || "marketing_opted_in",
    selected_user_ids: payload.selectedUserIds || [],
    scheduled_for: scheduledFor?.toISOString() || null,
    status,
    created_by: user.id,
  }).select("*").single();
  if (error) return json({ error: error.message }, 400);
  if (status === "scheduled") return json({ campaign, queued: true });
  return json({ campaign, result: await processCampaign(campaign.id) });
}

async function handleTest(req: Request) {
  await requireAdmin(req, "communications.templates");
  const payload = await req.json();
  const to = String(payload.to || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(to)) return json({ error: "Enter a valid test email address." }, 400);
  const variables = { customer_name: "Test Customer", customer_first_name: "Test", booking_number: "TEST123456", vehicle_name: "Rent Me CT Test Vehicle", pickup_date: "Jul 25, 2026", pickup_time: "9:00 AM", return_date: "Jul 27, 2026", return_time: "9:00 AM", rental_total: "$200.00", tax_amount: "$12.70", deposit_amount: "$300.00", manage_booking_url: "https://login.rentmect.com", agreement_signing_url: "https://login.rentmect.com?agreement=1&rental=test", business_address: "12 Holmes Circle, Farmington, CT" };
  const messageId = await sendMail({
    to,
    subject: `[TEST] ${render(payload.subject, variables)}`,
    html: emailShell(render(sanitizeTemplateHtml(payload.htmlBody), variables), render(payload.preheader, variables)),
    text: render(payload.textBody || payload.subject, variables),
    customArgs: { email_type: "admin_test" },
  });
  return json({ sent: true, messageId });
}

function dateLabel(value: unknown) {
  const raw = String(value || "");
  if (!raw) return "your scheduled date";
  const date = new Date(`${raw}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? raw : new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
  }).format(date);
}

async function handleCustomerEmail(req: Request) {
  const admin = await requireAdmin(req, "communications.send");
  const payload = await req.json();
  const customerId = String(payload.customerId || "").trim();
  const templateId = String((payload.preview === true ? payload.previewTemplateId : payload.emailTemplateId) || "").trim();
  const rentalId = String(payload.rentalId || "").trim();
  const chargeId = String(payload.chargeId || "").trim();
  const extensionRequestId = String(payload.extensionRequestId || "").trim();
  if (!customerId || !templateId) return json({ error: "Customer and email template are required." }, 400);

  const [{ data: profile, error: profileError }, { data: template, error: templateError }] = await Promise.all([
    adminClient!.from("profiles").select("id,email,full_name").eq("id", customerId).single(),
    adminClient!.from("email_templates").select("*").eq("id", templateId).eq("category", "manual").eq("enabled", true).single(),
  ]);
  if (profileError || !profile) return json({ error: profileError?.message || "Customer not found." }, 404);
  if (templateError || !template) return json({ error: templateError?.message || "Email template is unavailable." }, 404);
  const recipient = String(profile.email || "").trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(recipient)) return json({ error: "This customer does not have a valid email address." }, 400);

  const invoice = template.template_key === "manual_contact_invoice";
  const custom = template.template_key === "manual_custom_contact";
  const bodyText = String(payload.customBody || "").trim();
  if ((invoice || custom) && !rentalId) return json({error:"Select the related rental."},400);
  if (custom && (!bodyText || bodyText.length > 5000)) return json({error:"Enter a message of 1 to 5,000 characters."},400);
  let rental: Record<string, unknown> | null = null;
  if (rentalId) {
    const rentalResult = await adminClient!.from("rentals").select(rentalEmailSelect).eq("id", rentalId).eq("user_id", customerId).single();
    if (rentalResult.error) return json({ error: "The selected rental does not belong to this customer." }, 400);
    rental = rentalResult.data;
  }
  let charge: Record<string, unknown> | null = null;
  if (chargeId) {
    const chargeResult = await adminClient!.from("rental_charge_items").select("id,rental_id,user_id,name,description,total_amount,status").eq("id", chargeId).eq("user_id", customerId).single();
    if (chargeResult.error || (rentalId && chargeResult.data?.rental_id !== rentalId)) return json({ error: "The selected charge does not belong to this customer and rental." }, 400);
    charge = chargeResult.data;
  }
  let extension: Record<string, unknown> | null = null;
  let extensionVehicleName = "";
  if (extensionRequestId) {
    const extensionResult = await adminClient!
      .from("rental_extension_requests")
      .select("id,rental_id,user_id,status,request_kind,replacement_vehicle_id,requested_return_date,requested_return_time,extension_total_amount,payment_due_at")
      .eq("id", extensionRequestId)
      .eq("user_id", customerId)
      .single();
    if (
      extensionResult.error ||
      !extensionResult.data ||
      (rentalId && extensionResult.data.rental_id !== rentalId) ||
      extensionResult.data.status !== "approved_pending_payment" ||
      (extensionResult.data.payment_due_at && new Date(extensionResult.data.payment_due_at).getTime() <= Date.now())
    ) {
      return json({ error: "The selected approved extension does not belong to this customer and rental." }, 400);
    }
    extension = extensionResult.data;
    if (extension.replacement_vehicle_id) {
      const vehicleResult = await adminClient!.from("vehicles").select("name").eq("id", extension.replacement_vehicle_id).single();
      if (vehicleResult.error) return json({ error: "The extension replacement vehicle could not be loaded." }, 400);
      extensionVehicleName = String(vehicleResult.data?.name || "");
    }
  }
  const vehicleRelation = rental?.vehicles;
  const vehicle = Array.isArray(vehicleRelation) ? vehicleRelation[0] : vehicleRelation as Record<string, unknown> | null;
  if (template.template_key === "manual_agreement_signature_required") {
    if (!rentalId || !rental) return json({ error: "Choose the unsigned rental before sending this agreement email." }, 400);
    if (rental.agreement_signed === true) return json({ error: "This rental agreement is already signed. Nothing was sent." }, 409);
  }
  const agreementSigningUrl = rentalId ? `${clientPortalUrl}?agreement=1&rental=${encodeURIComponent(rentalId)}` : clientPortalUrl;
  const reference = String(rental?.merchant_reservation_number || rentalId.slice(0,6).toUpperCase());
  const variables: Json = {
    booking_number: reference, custom_body: bodyText,
    customer_name: profile.full_name || "Customer",
    customer_first_name: String(profile.full_name || "Customer").trim().split(/\s+/)[0],
    vehicle_name: extensionVehicleName || vehicle?.name || "your rental vehicle",
    pickup_date: dateLabel(rental?.pickup_date),
    pickup_time: rental?.pickup_time || "your scheduled time",
    return_date: dateLabel(rental?.return_date),
    return_time: rental?.return_time || "your scheduled time",
    manage_booking_url: charge || extension || template.template_key === "manual_payment_due" ? `${clientPortalUrl}?billing=1` : clientPortalUrl,
    agreement_signing_url: agreementSigningUrl,
    business_phone: businessPhone,
    business_address: "12 Holmes Circle, Farmington, CT",
    charge_name: charge?.name || "additional rental charge",
    charge_description: charge?.description || "Please contact Rent Me CT with any questions.",
    charge_total: charge?.total_amount == null ? "$0.00" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(charge.total_amount)),
    continuation_type: extension?.request_kind === "switch_car_continuation" ? "vehicle switch" : "rental extension",
    requested_return_date: dateLabel(extension?.requested_return_date),
    requested_return_time: extension?.requested_return_time || "the approved return time",
    extension_total: extension?.extension_total_amount == null ? "$0.00" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(extension.extension_total_amount)),
    payment_due_at: extension?.payment_due_at ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(String(extension.payment_due_at))) : "the deadline shown in your portal",
  };
  const collection = await allocatedPaymentMessage(adminClient, String(payload.paymentReceiptId || ''), rentalId, customerId);
  const subject = collection ? `Rent Me CT payment request · ${collection.amount}` : render(template.subject, variables);
  const financial = invoice || collection || charge || extension || financialEmail(template.template_key, template.subject, template.text_body, bodyText);
  if (financial && !rental) return json({error:"Select the rental for this financial email."},400);
  const details = reservationEmail(financial ? rental : null, escapeHtml);
  let file;
  const balanceRequest = Boolean(rental && (invoice || collection || charge || template.template_key === "manual_payment_due"));
  let statement = "";
  if (balanceRequest) {
    const sessionClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY") || "", {
      global: { headers: { Authorization: req.headers.get("authorization") || "" } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const staff = await sessionClient.rpc("rental_operations_staff_name");
    if (staff.error) throw staff.error;
    if (invoice || staff.data) {
      const balance = await sessionClient.rpc("rental_balance_statement", { p_rental_id: rentalId });
      if (balance.error) throw balance.error;
      if (String(balance.data?.recipient || "").trim().toLowerCase() !== recipient) throw new Error("The customer email changed. Refresh before sending.");
      statement = String(balance.data.statement);
      if (invoice) file = await invoiceAttachment(adminClient!,rental,balance.data);
      variables.manage_booking_url = `${clientPortalUrl}?billing=1&statement=${encodeURIComponent(rentalId)}`;
    }
  }
  const renderText = (value: unknown) => String(value || "").replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (_m,key) => String(variables[key] ?? ""));
  const paymentBody = collection?.text || renderText(template.text_body || template.subject);
  const renderedBody = details.text + (statement ? `${statement}\n\n${paymentBody}` : paymentBody);
  const statementHtml = statement ? `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(statement)}</pre>` : "";
  const html = invoice
    ? renderTransactionalHtml(template, variables, balanceBreakdown(statement), details.html)
    : emailShell(details.html + statementHtml + (collection ? `<p>${escapeHtml(collection.text)}</p><p><a href="${escapeHtml(collection.url)}">Pay ${escapeHtml(collection.amount)} securely with Stripe</a></p><p><a href="https://login.rentmect.com/?billing=1">Open your client billing portal</a></p>` : render(sanitizeTemplateHtml(template.html_body), variables)), render(template.preheader, variables));
  const logoSource = `src="${escapeHtml(emailLogoUrl)}"`;
  if (payload.preview === true) return json({ html:html.replace(logoSource,'src="https://admin.rentmect.com/assets/logo.png"'), text:renderedBody, subject, recipient, ...file });
  if (invoice && (payload.invoiceRevision ? payload.invoiceRevision !== file?.revision : payload.previewText !== renderedBody)) return json({error:"The invoice changed. Refresh the preview before sending."},409);
  try {
    const messageId = await sendMail({
      to: recipient,
      toName: profile.full_name,
      subject,
      html:html.replace(logoSource,'src="cid:rentmect-logo"'),
      attachments:[
        { content:agreementLogo.split(",")[1], type:"image/png", filename:"rent-me-ct.png", disposition:"inline", content_id:"rentmect-logo" },
        ...(file ? [file.attachment] : []),
      ],
      text: renderedBody,
      customArgs: { email_type: "admin_customer_manual", customer_id: customerId, rental_id: rentalId, charge_id: chargeId, extension_request_id: extensionRequestId },
    });
    await adminClient!.from("admin_customer_messages").insert({
      user_id: customerId, rental_id: rentalId || null, channel: "email", email_template_id: templateId,
      recipient, subject, rendered_body: renderedBody, status: "sent", provider_message_id: messageId,
      created_by: admin.id, sent_at: new Date().toISOString(),
    });
    await adminClient!.rpc("record_admin_audit_event", { p_action: "customer.email.sent", p_entity_type: "profile", p_entity_id: customerId, p_metadata: { template_id: templateId, rental_id: rentalId || null, extension_request_id: extensionRequestId || null } });
    return json({ sent: true, messageId });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Email send failed.";
    await adminClient!.from("admin_customer_messages").insert({
      user_id: customerId, rental_id: rentalId || null, channel: "email", email_template_id: templateId,
      recipient, subject, rendered_body: renderedBody, status: "failed", last_error: detail, created_by: admin.id,
    });
    throw error;
  }
}

async function handleAgreementEmail(req: Request) {
  const admin = await requireAdmin(req, "communications.send");
  const { rentalId } = await req.json();
  if (!rentalId) return json({ error: "Rental is required." }, 400);
  const { data: rental, error } = await adminClient!.from("rentals")
    .select("id,user_id,pickup_date,return_date,agreement_signed,agreement_signed_at,agreement_snapshot,agreement_signature_name,agreement_version")
    .eq("id", rentalId).single();
  if (error || !rental) return json({ error: "Rental not found." }, 404);
  if (!rental.agreement_signed || !rental.agreement_snapshot) return json({ error: "This rental has no saved signed agreement." }, 409);
  const { data: profile, error: profileError } = await adminClient!.from("profiles").select("email,full_name").eq("id", rental.user_id).single();
  const recipient = String(profile?.email || "").trim();
  if (profileError || !/^\S+@\S+\.\S+$/.test(recipient)) return json({ error: "No valid customer email is on file. Update the customer profile first." }, 400);
  const copy = agreementCopy({ ...rental, profiles: profile });
  let bytes = new TextEncoder().encode(copy.html);
  let attachmentType = "text/html";
  let filename = copy.filename;
  if (rental.agreement_version?.startsWith("paper:")) {
    const doc = await adminClient!.from("rental_documents").select("file_path")
      .eq("id", rental.agreement_version.slice(6)).eq("rental_id", rental.id).eq("document_type", "agreement").single();
    if (doc.error || !doc.data) return json({ error: "Signed scan unavailable." }, 409);
    const scan = await adminClient!.storage.from("rental-documents").download(doc.data.file_path);
    if (scan.error || !scan.data) return json({ error: "Signed scan could not be read." }, 409);
    bytes = new Uint8Array(await scan.data.arrayBuffer());
    attachmentType = scan.data.type;
    filename = doc.data.file_path.split("/").pop() || "signed-agreement";
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  const text = `Hi ${profile!.full_name || "Customer"}, your signed Rent Me CT rental agreement for ${dateLabel(rental.pickup_date)} through ${dateLabel(rental.return_date)} is attached.`;
  const messageId = await sendMail({ to: recipient, toName: profile!.full_name, subject: copy.title,
    html: emailShell(`<p>${escapeHtml(text)}</p>`, "Your signed rental agreement"), text,
    attachments: [{ content: btoa(binary), type: attachmentType, filename, disposition: "attachment" }],
    customArgs: { email_type: "signed_agreement", rental_id: rental.id, customer_id: rental.user_id },
  });
  await adminClient!.from("admin_customer_messages").insert({ user_id: rental.user_id, rental_id: rental.id, channel: "email", recipient,
    subject: copy.title, rendered_body: text, status: "sent", provider_message_id: messageId, created_by: admin.id, sent_at: new Date().toISOString() });
  return json({ sent: true, recipient, messageId });
}

async function handleWebhook(req: Request) {
  const url = new URL(req.url);
  if (!webhookSecret || url.searchParams.get("token") !== webhookSecret) return json({ error: "Webhook authorization failed." }, 401);
  const events = await req.json();
  if (!Array.isArray(events)) return json({ error: "Expected an event array." }, 400);
  for (const event of events) {
    const eventType = String(event.event || "unknown");
    const campaignId = event.campaign_id || null;
    const outboxId = event.outbox_id || null;
    const providerMessageId = event.sg_message_id || null;
    const providerEventId = event.sg_event_id || null;
    await adminClient!.from("email_delivery_events").upsert({
      provider_event_id: providerEventId,
      provider_message_id: providerMessageId,
      email: event.email || null,
      event_type: eventType,
      event_at: event.timestamp ? new Date(Number(event.timestamp) * 1000).toISOString() : new Date().toISOString(),
      campaign_id: campaignId,
      outbox_id: outboxId,
      payload: event,
    }, { onConflict: "provider_event_id", ignoreDuplicates: true });
    if (event.recipient_id) {
      const statusMap: Record<string, string> = { delivered: "delivered", deferred: "deferred", bounce: "bounced", dropped: "failed", spamreport: "spam", unsubscribe: "unsubscribed", group_unsubscribe: "unsubscribed" };
      if (statusMap[eventType]) await adminClient!.from("email_campaign_recipients").update({ status: statusMap[eventType], delivered_at: eventType === "delivered" ? new Date().toISOString() : undefined }).eq("id", event.recipient_id);
    }
    if (["unsubscribe", "group_unsubscribe", "spamreport"].includes(eventType) && event.email) {
      await adminClient!.from("profiles").update({ email_marketing_opt_in: false, email_marketing_unsubscribed_at: new Date().toISOString() }).ilike("email", event.email);
    }
  }
  return json({ received: events.length });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST required." }, 405);
  try {
    const pathname = new URL(req.url).pathname;
    if (pathname.endsWith("/webhook")) {
      assertConfigured();
      return await handleWebhook(req);
    }
    if (pathname.endsWith("/balance-send")) return await sendRentalBalance(req);
    if (pathname.endsWith("/balance-preview")) return await previewRentalBalance(req);
    if (pathname.endsWith("/test")) return await handleTest(req);
    if (pathname.endsWith("/agreement")) return await handleAgreementEmail(req);
    if (pathname.endsWith("/customer")) return await handleCustomerEmail(req);
    if (pathname.endsWith("/campaign")) return await handleCampaign(req);
    if (pathname.endsWith("/process")) {
      requireWorker(req);
      return json({ outbox: await processOutbox(), campaigns: await processDueCampaigns() });
    }
    return json({ error: "Unknown email action." }, 404);
  } catch (error) {
    if (error instanceof Response) return new Response(error.body, { status: error.status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    console.error("send-emails error", error);
    return json({ error: error instanceof Error ? error.message : "Email action failed." }, 500);
  }
});
