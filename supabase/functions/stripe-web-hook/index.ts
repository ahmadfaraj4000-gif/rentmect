import { adminErrorMessage } from "../_shared/admin-errors.js";
import { chargeCollectionCents } from '../_shared/charge-collection-amount.js';
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@19.2.0";
import { closeTollCollectionPaths } from "../_shared/external-toll-payment.js";
import { requireMerchantRental } from "../_shared/merchant-access.ts";

// Supabase provides this global in the Edge worker, outside the standard Deno types.
declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey, stripe-signature, x-rentmect-deposit-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type CheckoutPayload = {
  discountCode?: string;
  action?: "admin_card_config" | "admin_card_start" | "admin_card_resolve" | "prepare_booking_checkout" | "apply_booking_discount" | "review_deposit" | "admin_create_allocated_stripe" | "admin_charge_allocated_stripe" | "admin_cancel_allocated_stripe" | "admin_record_external_payment" | "admin_cancel_external_payment" | "admin_record_external_tolls" | "admin_cancel_external_tolls" | "merchant_create_checkout" | "create_checkout" | "confirm_checkout" | "admin_create_checkout" | "admin_create_installment_checkout" | "admin_create_charge_checkout" | "admin_create_extension_checkout" | "admin_charge_saved_card" | "admin_waive_rental_charge" | "admin_record_external_charge" | "admin_apply_manual_discount" | "admin_apply_rental_amendment" | "admin_apply_vehicle_swap" | "admin_apply_rental_extension_revision" | "admin_apply_rental_extension" | "admin_record_external_balance" | "refund_rental_payment" | "cancel_before_pickup_refund_deposit" | "release_deposit" | "deduct_deposit_charges" | "settle_deposit_charges" | "release_due_deposits" | "create_identity_verification" | "get_identity_verification";
  presentation?: "inline";
  targetType?: "rental" | "extension" | "charge";
  rentalId?: string;
  extensionRequestId?: string;
  chargeId?: string;
  chargeIds?: string[];
  balanceItems?: BalanceItem[];
  bookingRequestId?: string;
  combinedBookingCents?: number;
  externalPayment?: Record<string, unknown>;
  tollPayment?: { charges: { id: string; amountCents: number }[]; amountCents: number; paymentMethod: string; receivedDate: string; reference: string };
  allocationId?: string;
  expectedRemaining?: number;
  includeCredit?: boolean;
  expectedCreditCents?: number;
  recordExternalReturn?: boolean;
  expectedExternalCents?: number;
  expectedHeld?: number;
  expectedApplied?: number;
  expectedRefund?: number;
  amountCents?: number;
  reuseOpenInstallment?: boolean;
  refundRequestId?: string;
  successUrl?: string;
  cancelUrl?: string;
  reason?: string;
  returnUrl?: string;
  sessionId?: string;
  discountMode?: "fixed" | "percentage" | "remove" | "target";
  discountValue?: number;
  idempotencyKey?: string;
  paymentMethod?: string;
  paymentReference?: string;
  vehicleId?: string;
  pickupDate?: string;
  pickupTime?: string;
  returnDate?: string;
  returnTime?: string;
  dailyRate?: number | null;
  securityDeposit?: number | null;
  adminNotes?: string;
  waiveLateFees?: boolean;
  effectiveAt?: string;
  swapKind?: string;
  outgoingMileage?: number;
  incomingMileage?: number;
  expectedRevision?: string;
};

const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const stripeSecretKey = Deno.env.get("STRIPE_SECRET_KEY") || "";
const stripeIdentityRestrictedKey = Deno.env.get("STRIPE_IDENTITY_RESTRICTED_KEY")
  || Deno.env.get("STRIPE_ID_RESULTS")
  || "";
const stripeWebhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
const depositReleaseSecret = Deno.env.get("RENTMECT_DEPOSIT_RELEASE_SECRET") || "";
const siteUrl = Deno.env.get("RENTMECT_CLIENT_PORTAL_URL") || Deno.env.get("SITE_URL") || "";
const livePaymentsEnabled = Deno.env.get("RENTMECT_LIVE_PAYMENTS_ENABLED") === "true";
const BOOKING_FLOW_TEST_VEHICLE_ID = "00000000-0000-4000-8000-000000000015";

const adminClient = supabaseUrl && serviceRoleKey
  ? createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
  : null;

const stripe = stripeSecretKey
  ? new Stripe(stripeSecretKey, { httpClient: Stripe.createFetchHttpClient() })
  : null;
const identityResultsStripe = stripeIdentityRestrictedKey
  ? new Stripe(stripeIdentityRestrictedKey, { httpClient: Stripe.createFetchHttpClient() })
  : null;

const IDENTITY_RESULTS_ACCESS_ERROR = "identity_results_access_required";

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function publicApiErrorMessage(error: unknown) {
  const message = adminErrorMessage(error, "Complete this payment action");
  if (isIdentityResultsPermissionError(error)) {
    return "Your Stripe submission was received, but Rent Me CT must finish secure Identity-results setup. Do not submit your ID again.";
  }
  return message || "The secure Stripe service could not complete this request.";
}

function cents(amount: number) {
  return Math.round(Number(amount || 0) * 100);
}

function moneyDescription(amountCents: number) {
  return `$${(amountCents / 100).toFixed(2)}`;
}

class HttpError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function assertPaymentCreationEnabled() {
  if (stripeSecretKey.startsWith("sk_live_") && !livePaymentsEnabled) {
    throw new HttpError(
      "Live payments are paused until production acceptance testing is complete.",
      503,
    );
  }
}

function fallbackPortalUrl(req: Request) {
  if (siteUrl) return siteUrl;
  const requestOrigin = req.headers.get("origin") || "";
  if (
    stripeSecretKey.startsWith("sk_test_") &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(requestOrigin)
  ) {
    return requestOrigin;
  }
  return "http://localhost:5173";
}

function checkoutUrls(req: Request, payload: CheckoutPayload) {
  const baseUrl = fallbackPortalUrl(req).replace(/\/$/, "");
  const allowedOrigin = new URL(baseUrl).origin;
  const safeUrl = (requested: string | undefined, fallbackPath: string) => {
    if (!requested) return `${baseUrl}${fallbackPath}`;
    try {
      const candidate = new URL(requested);
      return candidate.origin === allowedOrigin ? candidate.toString() : `${baseUrl}${fallbackPath}`;
    } catch {
      return `${baseUrl}${fallbackPath}`;
    }
  };
  const successUrl = new URL(safeUrl(payload.successUrl, "/?payment=stripe_success"));
  // Stripe replaces this literal after payment. Keeping the session id in the
  // return URL lets the customer portal reconcile a successful charge even if
  // webhook delivery is delayed or the endpoint was temporarily unavailable.
  successUrl.searchParams.set("session_id", "__CHECKOUT_SESSION_ID__");
  return {
    successUrl: successUrl.toString().replace("__CHECKOUT_SESSION_ID__", "{CHECKOUT_SESSION_ID}"),
    cancelUrl: safeUrl(payload.cancelUrl, "/?payment=stripe_cancelled"),
  };
}

async function reusableCheckout(
  storedSessionId: string | null | undefined,
  targetType: "rental" | "extension" | "charge",
  targetId: string,
  expectedAmountCents?: number,
  inline = false,
  expectedDiscount?: {code:string; cents:number},
) {
  if (storedSessionId) {
    try {
      const existing = await stripe!.checkout.sessions.retrieve(storedSessionId);
      if (
        existing.status === "open" &&
        expectedAmountCents !== undefined &&
        (Number(existing.amount_total || 0) !== expectedAmountCents ||
         (expectedDiscount && !stripeDiscountMatches(existing, expectedDiscount)))
      ) {
        await stripe!.checkout.sessions.expire(existing.id);
      } else if (existing.status === "open" && targetType === "rental" && (inline || existing.ui_mode === "custom")) {
        if (existing.metadata?.rental_id !== targetId || existing.metadata?.target_type !== "rental") {
          throw new Error("The previous session does not match this rental.");
        }
        if (inline && existing.ui_mode === "custom" && existing.client_secret && existing.payment_method_types.includes("klarna") && existing.payment_method_types.includes("link")) {
          return { url: null, sessionId: existing.id, clientSecret: existing.client_secret };
        }
        await stripe!.checkout.sessions.expire(existing.id);
      } else if (existing.status === "open" && existing.ui_mode === "custom" && targetType !== "rental") {
        return {url:accountLink(existing),sessionId:existing.id,idempotencyKey:`${targetType}-${targetId}-existing`};
      } else if (existing.status === "open" && existing.url) {
        return {
          url: existing.url,
          sessionId: existing.id,
          idempotencyKey: `${targetType}-${targetId}-existing`,
        };
      }
      if (existing.status === "complete" || existing.payment_status === "paid") {
        throw new Error("Payment was completed and is still being confirmed. Refresh in a moment.");
      }
    } catch (error) {
      if ((error as { code?: string })?.code !== "resource_missing") throw error;
    }
  }
  return {
    url: null,
    sessionId: null,
    idempotencyKey: storedSessionId
      ? `${targetType}-${targetId}-after-${storedSessionId}`
      : `${targetType}-${targetId}-initial`,
  };
}

function accountLink(session:Stripe.Checkout.Session) {
  const url = new URL(Deno.env.get("RENTMECT_CLIENT_PORTAL_URL") || "https://login.rentmect.com");
  url.searchParams.set("billing","1");
  url.searchParams.set("statement",session.metadata!.rental_id);
  return url.toString();
}

function accountPresentation(email:string | undefined,returnUrl:string) {
  return {ui_mode:"custom" as const, return_url:returnUrl, customer_email:email || undefined,
    payment_method_types:["card","link","klarna"] as Stripe.Checkout.SessionCreateParams.PaymentMethodType[],
    payment_method_options:{card:{setup_future_usage:"off_session" as const}}};
}

function inlineAccountSession(session:Stripe.Checkout.Session) {
  const publishableKey = Deno.env.get("STRIPE_PUBLISHABLE_KEY") || "";
  if (!session.client_secret || !publishableKey.startsWith(session.livemode ? "pk_live_" : "pk_test_")) {
    throw new Error("Payment methods could not be loaded. Please retry.");
  }
  return {clientSecret:session.client_secret,sessionId:session.id,amountCents:session.amount_total,publishableKey};
}

// A staff-issued checkout may already own the balance. Retire that link before
// handing out the replacement secret, and bind only if the same unpaid record still owns it.
async function inlineOwnedCollection(sessionId:string, user:{id:string;email?:string}, returnUrl:string) {
  const old = await stripe!.checkout.sessions.retrieve(sessionId);
  const meta = old.metadata;
  if (!meta || meta.user_id !== user.id || old.status !== "open" ||
      old.payment_status !== "unpaid" || old.currency !== "usd" || !old.amount_total) {
    throw new Error("This payment has changed. Refresh your balance.");
  }
  if (old.ui_mode === "custom") return inlineAccountSession(old);
  const allocated = meta.target_type === "allocated_payment";
  const extension = meta.target_type === "extension";
  if (!allocated && !extension && meta.target_type !== "charge") throw new Error("Refresh your reservation before paying.");
  const id = allocated ? meta.receipt_id : extension ? meta.extension_request_id : meta.charge_id;
  if (!id || old.client_reference_id !== id) throw new Error("Payment details could not be verified.");
  const lines = await stripe!.checkout.sessions.listLineItems(old.id,{limit:2});
  const line = lines.data[0];
  if (lines.data.length !== 1 || line?.amount_total !== old.amount_total) throw new Error("Payment details could not be verified.");
  const replacement = await stripe!.checkout.sessions.create({
    mode:"payment",customer_creation:"always",...accountPresentation(user.email,returnUrl),
    client_reference_id:id,metadata:meta,payment_intent_data:{metadata:meta},
    line_items:[{quantity:1,price_data:{currency:"usd",unit_amount:old.amount_total,product_data:{name:line.description || "Rent Me CT payment"}}}],
  },{idempotencyKey:`portal-collection-${old.id}`});
  const result = inlineAccountSession(replacement);
  await stripe!.checkout.sessions.expire(old.id);
  const table = allocated ? "external_payment_receipts" : extension ? "rental_extension_requests" : "rental_charge_items";
  const {data,error} = await adminClient!.from(table).update({stripe_checkout_session_id:replacement.id})
    .eq("id",id).eq("stripe_checkout_session_id",old.id)
    .in("status",allocated ? ["pending"] : extension ? ["approved_pending_payment"] : ["pending","failed","checkout_open"])
    .select("id").maybeSingle();
  if (error || !data) throw new Error("Your payment changed. Refresh your balance before continuing.");
  return result;
}

async function findActiveAdminInstallment(rentalId: string) {
  const { data: installments, error } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id, user_id, status, description, total_amount, stripe_checkout_session_id, stripe_payment_intent_id, created_at")
    .eq("rental_id", rentalId)
    .eq("charge_type", "rental_installment")
    .in("status", ["pending", "checkout_open", "failed"])
    .order("created_at", { ascending: true });
  if (error) throw error;

  for (const installment of installments || []) {
    const sessionId = String(installment.stripe_checkout_session_id || "");
    const paymentIntentId = String(installment.stripe_payment_intent_id || "");
    let active = false;
    let staleReason = "";

    if (paymentIntentId.startsWith("pi_")) {
      try {
        const intent = await stripe!.paymentIntents.retrieve(paymentIntentId);
        if (["succeeded", "processing", "requires_capture"].includes(intent.status)) {
          throw new HttpError(
            "Stripe is already processing or captured an administrator-started payment. Refresh while it is reconciled.",
            409,
          );
        }
        active = ["requires_payment_method", "requires_confirmation", "requires_action"].includes(intent.status);
      } catch (intentError) {
        if (intentError instanceof HttpError) throw intentError;
        if ((intentError as { code?: string })?.code !== "resource_missing") throw intentError;
        staleReason = "The Stripe PaymentIntent no longer exists.";
      }
    }

    if (sessionId.startsWith("cs_")) {
      try {
        const checkout = await stripe!.checkout.sessions.retrieve(sessionId);
        if (checkout.status === "complete" || checkout.payment_status === "paid") {
          throw new HttpError(
            "Stripe completed an administrator-started payment. Refresh while it is reconciled.",
            409,
          );
        }
        active = checkout.status === "open";
        if (!active) staleReason = `Stripe Checkout ${checkout.status || "closed"} before payment.`;
      } catch (checkoutError) {
        if (checkoutError instanceof HttpError) throw checkoutError;
        if ((checkoutError as { code?: string })?.code !== "resource_missing") throw checkoutError;
        staleReason = "The Stripe Checkout session no longer exists.";
      }
    } else if (!paymentIntentId) {
      const createdAt = new Date(installment.created_at || 0).getTime();
      active = Number.isFinite(createdAt) && Date.now() - createdAt < 5 * 60_000;
      if (!active) staleReason = "The payment attempt did not finish creating a Stripe Checkout session within five minutes.";
    }

    if (active) return installment;

    const { data: retired, error: retireError } = await adminClient!.rpc(
      "retire_expired_stripe_rental_installment",
      {
        p_charge_id: installment.id,
        p_reason: staleReason || "Stripe payment attempt is no longer active.",
        p_checkout_session_id: sessionId || "",
        p_payment_intent_id: paymentIntentId || "",
      },
    );
    if (retireError) throw retireError;
    if (!retired) continue;
  }
  return null;
}

function identityReturnUrl(req: Request, requestedUrl?: string) {
  const baseUrl = fallbackPortalUrl(req).replace(/\/$/, "");
  const configuredOrigin = new URL(baseUrl).origin;
  if (requestedUrl) {
    try {
      const candidate = new URL(requestedUrl);
      if (candidate.origin === configuredOrigin) return candidate.toString();
    } catch {
      // Fall back to the configured portal URL below.
    }
  }
  return `${baseUrl}/?identity=return`;
}

async function getUser(req: Request) {
  const authorization = req.headers.get("authorization") || "";
  const jwt = authorization.replace(/^Bearer\s+/i, "");
  if (!jwt) return null;

  if (!adminClient) throw new Error("Supabase service client is not configured.");

  const { data, error } = await adminClient.auth.getUser(jwt);
  if (error) throw error;
  return data.user || null;
}

async function requireAdmin(req: Request, permissionKey?: string) {
  const user = await getUser(req);
  if (!user?.id) throw new Error("You must be signed in as an admin.");
  const { data: profile, error } = await adminClient!
    .from("profiles")
    .select("id, email, role, staff_role")
    .eq("id", user.id)
    .single();
  if (error || profile?.role !== "admin" || profile?.staff_role === "customer") throw new Error("Staff access is required.");
  if (permissionKey && profile?.staff_role === "employee") {
    const { data: permission, error: permissionError } = await adminClient!
      .from("employee_permissions").select("enabled").eq("permission_key", permissionKey).single();
    if (permissionError || permission?.enabled !== true) throw new Error("Your Employee role does not have permission for this action.");
  }
  return { user, profile };
}

function authenticatedClient(req: Request) {
  const authorization = req.headers.get("authorization") || "";
  if (!supabaseUrl || !supabaseAnonKey || !authorization) {
    throw new Error("Authenticated Supabase client is not configured.");
  }
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function retireRentalPaymentAttempts(rentalId: string, retireLateFees = false) {
  // Stripe Checkout amounts are immutable. Retire every open rental-payment
  // attempt before repricing so a link created for the old vehicle cannot be
  // paid after the amendment. Temporary admin installments remain typed as
  // rental_installment until Stripe confirms them, so they must be included.
  const [
    { data: paymentRental, error: paymentRentalError },
    { data: openCharges, error: openChargesError },
    { data: lateFeeCharges, error: lateFeeChargesError },
  ] = await Promise.all([
    adminClient!
      .from("rentals")
      .select("id, paid_at, stripe_checkout_session_id, stripe_payment_intent_id")
      .eq("id", rentalId)
      .single(),
    adminClient!
      .from("rental_charge_items")
      .select("id, charge_type, status, stripe_checkout_session_id, stripe_payment_intent_id")
      .eq("rental_id", rentalId)
      .in("charge_type", ["rental_amendment", "rental_installment"])
      .in("status", ["pending", "checkout_open", "failed"])
      .order("created_at", { ascending: false }),
    adminClient!
      .from("rental_charge_items")
      .select("id, status, description, total_amount, stripe_checkout_session_id, stripe_payment_intent_id")
      .eq("rental_id", rentalId)
      .eq("source_type", "late_return")
      .in("status", ["pending", "checkout_open", "failed"])
      .order("created_at", { ascending: true }),
  ]);
  if (paymentRentalError || !paymentRental) {
    throw new HttpError(paymentRentalError?.message || "Rental not found.", 404);
  }
  if (openChargesError) throw openChargesError;
  if (lateFeeChargesError) throw lateFeeChargesError;

  const retireStripePaymentAttempt = async (
    paymentIntentId: string | null | undefined,
    checkoutSessionId: string | null | undefined,
  ) => {
    let retired = false;
    if (paymentIntentId?.startsWith("pi_")) {
      const intent = await stripe!.paymentIntents.retrieve(paymentIntentId);
      if (["succeeded", "processing", "requires_capture"].includes(intent.status)) {
        throw new HttpError(
          "A Stripe rental payment is already processing or captured. Refresh and reconcile it before editing the rental.",
          409,
        );
      }
      if (["requires_payment_method", "requires_confirmation", "requires_action"].includes(intent.status)) {
        await stripe!.paymentIntents.cancel(intent.id);
        retired = true;
      }
    }

    if (checkoutSessionId?.startsWith("cs_")) {
      const checkout = await stripe!.checkout.sessions.retrieve(checkoutSessionId);
      if (checkout.status === "complete" || checkout.payment_status === "paid") {
        throw new HttpError(
          "Stripe already received this rental payment. Refresh and reconcile it before editing the rental.",
          409,
        );
      }
      if (checkout.status === "open") {
        await stripe!.checkout.sessions.expire(checkout.id);
        retired = true;
      }
    }
    return retired;
  };

  let staleStripePaymentExpired = false;
  if (retireLateFees) {
    for (const lateFee of lateFeeCharges || []) {
      staleStripePaymentExpired = await retireStripePaymentAttempt(
        lateFee.stripe_payment_intent_id,
        lateFee.stripe_checkout_session_id,
      ) || staleStripePaymentExpired;
    }
  }
  if (!paymentRental.paid_at) {
    staleStripePaymentExpired = await retireStripePaymentAttempt(
      paymentRental.stripe_payment_intent_id,
      paymentRental.stripe_checkout_session_id,
    ) || staleStripePaymentExpired;
  }

  for (const openCharge of openCharges || []) {
    if (
      openCharge.status === "checkout_open"
      && !openCharge.stripe_checkout_session_id
      && !openCharge.stripe_payment_intent_id
    ) {
      throw new HttpError("A rental payment attempt is starting. Refresh before editing the rental.", 409);
    }
    staleStripePaymentExpired = await retireStripePaymentAttempt(
      openCharge.stripe_payment_intent_id,
      openCharge.stripe_checkout_session_id,
    ) || staleStripePaymentExpired;
  }

  if (!paymentRental.paid_at && (
    paymentRental.stripe_checkout_session_id || paymentRental.stripe_payment_intent_id
  )) {
    const { error: clearRentalPaymentError } = await adminClient!
      .from("rentals")
      .update({
        stripe_checkout_session_id: null,
        stripe_payment_intent_id: null,
        payment_provider: null,
        payment_amount_cents: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", paymentRental.id)
      .is("paid_at", null);
    if (clearRentalPaymentError) throw clearRentalPaymentError;
  }

  for (const openCharge of openCharges || []) {
    const isInstallment = openCharge.charge_type === "rental_installment";
    const { error: resetOpenChargeError } = await adminClient!
      .from("rental_charge_items")
      .update({
        status: isInstallment ? "waived" : "pending",
        description: isInstallment
          ? "Superseded by a rental edit before Stripe payment."
          : "Unpaid portion of the rental invoice after crediting payments already received.",
        stripe_checkout_session_id: null,
        stripe_payment_intent_id: null,
        payment_provider: null,
        payment_amount_cents: null,
        last_admin_charge_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", openCharge.id)
      .in("status", ["pending", "checkout_open", "failed"]);
    if (resetOpenChargeError) throw resetOpenChargeError;
  }

  return { staleStripePaymentExpired, lateFeeCharges };
}

async function applyAdminRentalAmendment(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "rental.edit");
  if (!payload.rentalId || !payload.vehicleId) {
    throw new HttpError("Rental and vehicle are required.", 400);
  }
  const isSwap = payload.action === "admin_apply_vehicle_swap";
  if (isSwap && (!Number.isInteger(payload.outgoingMileage) || !Number.isInteger(payload.incomingMileage)
    || payload.outgoingMileage! < 0 || payload.incomingMileage! < 0
    || payload.outgoingMileage! > 9999999 || payload.incomingMileage! > 9999999)) {
    throw new HttpError("Record both vehicles’ verified odometer readings before confirming the swap.", 400);
  }
  const isRevision = payload.action === "admin_apply_rental_extension_revision";
  const extensionRpc = isRevision ? "admin_apply_rental_extension_revision" : "admin_apply_rental_extension";
  const isExtension = payload.action === "admin_apply_rental_extension" || isRevision;
  const isDatedChange = isSwap || isExtension;
  if ((!isDatedChange && (!payload.pickupDate || !payload.returnDate)) || (isExtension && !payload.returnDate) || !payload.idempotencyKey) {
    throw new HttpError("Rental dates and idempotency key are required.", 400);
  }

  if (isDatedChange) {
    const userClient = authenticatedClient(req);
    const changeArgs = isSwap ? {
      p_rental_id: payload.rentalId, p_vehicle_id: payload.vehicleId,
      p_effective_at: payload.effectiveAt, p_swap_kind: payload.swapKind,
      p_outgoing_mileage: payload.outgoingMileage ?? null, p_incoming_mileage: payload.incomingMileage ?? null,
      p_reason: String(payload.reason || "").trim(), p_daily_rate: payload.dailyRate ?? null,
    } : {
      p_rental_id: payload.rentalId, p_return_date: payload.returnDate, p_return_time: payload.returnTime,
      p_reason: String(payload.reason || "").trim(), p_daily_rate: payload.dailyRate ?? null,
    };
    const { data: existing, error: existingError } = await userClient.from(isSwap ? "rental_vehicle_swaps" : isRevision ? "rental_admin_extension_revisions" : "rental_admin_extensions")
      .select("id").eq("id", payload.idempotencyKey).maybeSingle();
    if (existingError) throw existingError;
    if (existing) {
      const { data, error } = await userClient.rpc(isSwap ? "admin_apply_vehicle_swap" : extensionRpc, {
        ...changeArgs, p_idempotency_key: payload.idempotencyKey, p_expected_revision: payload.expectedRevision,
      });
      if (error) throw error;
      return data;
    }
    const { data: preview, error } = await userClient.rpc(isSwap ? "admin_preview_vehicle_swap" : isRevision ? "admin_preview_rental_extension_revision" : "admin_preview_rental_extension", changeArgs);
    if (error || preview?.revision !== payload.expectedRevision) {
      throw new HttpError(error?.message || `Rental or payments changed. Review the ${isSwap ? "swap" : "extension"} again.`, 409);
    }
  }

  const { staleStripePaymentExpired, lateFeeCharges } = await retireRentalPaymentAttempts(
    payload.rentalId, !isDatedChange && payload.waiveLateFees === true,
  );

  const userClient = authenticatedClient(req);
  const { data, error } = isSwap ? await userClient.rpc("admin_apply_vehicle_swap", {
    p_rental_id: payload.rentalId, p_vehicle_id: payload.vehicleId,
    p_effective_at: payload.effectiveAt, p_swap_kind: payload.swapKind,
      p_outgoing_mileage: payload.outgoingMileage ?? null, p_incoming_mileage: payload.incomingMileage ?? null,
    p_reason: String(payload.reason || "").trim(), p_daily_rate: payload.dailyRate ?? null,
    p_idempotency_key: payload.idempotencyKey, p_expected_revision: payload.expectedRevision,
  }) : isExtension ? await userClient.rpc(extensionRpc, {
    p_rental_id: payload.rentalId, p_return_date: payload.returnDate, p_return_time: payload.returnTime,
    p_reason: String(payload.reason || "").trim(), p_daily_rate: payload.dailyRate ?? null,
    p_idempotency_key: payload.idempotencyKey, p_expected_revision: payload.expectedRevision,
  }) : await userClient.rpc("admin_apply_rental_amendment", {
    p_rental_id: payload.rentalId,
    p_vehicle_id: payload.vehicleId,
    p_pickup_date: payload.pickupDate,
    p_pickup_time: payload.pickupTime || "9:00 AM",
    p_return_date: payload.returnDate,
    p_return_time: payload.returnTime || "9:00 AM",
    p_daily_rate: payload.dailyRate ?? null,
    p_security_deposit: payload.securityDeposit ?? null,
    p_reason: String(payload.reason || "").trim(),
    p_admin_notes: payload.adminNotes || null,
    p_idempotency_key: payload.idempotencyKey,
  });
  if (error || !data) throw new HttpError(error?.message || "The rental changes could not be applied.", 400);

  const lateFeeDecision = payload.waiveLateFees === true ? "waive" : "keep";
  for (const lateFee of isDatedChange ? [] : lateFeeCharges || []) {
    const description = lateFeeDecision === "waive"
      ? `${String(lateFee.description || "Late-return charge.").replace(/\s*\[(?:AUTO-)?WAIVED[^\]]*\]\s*$/i, "")} [WAIVED BY ADMIN DURING RENTAL EXTENSION.]`
      : lateFee.description;
    const { error: lateFeeDecisionError } = await adminClient!
      .from("rental_charge_items")
      .update(lateFeeDecision === "waive" ? {
        status: "waived",
        description,
        stripe_checkout_session_id: null,
        stripe_payment_intent_id: null,
        payment_provider: null,
        last_admin_charge_error: null,
        updated_at: new Date().toISOString(),
      } : {
        status: lateFee.status,
        description,
        stripe_checkout_session_id: lateFee.stripe_checkout_session_id,
        stripe_payment_intent_id: lateFee.stripe_payment_intent_id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", lateFee.id)
      .in("status", ["pending", "checkout_open", "failed", "waived"]);
    if (lateFeeDecisionError) throw lateFeeDecisionError;
  }

  if ((isDatedChange ? [] : lateFeeCharges || []).length > 0) {
    const { error: lateFeeAuditError } = await userClient.rpc("record_admin_audit_event", {
      p_action: lateFeeDecision === "waive"
        ? "rental.late_fees_waived_on_extension"
        : "rental.late_fees_kept_on_extension",
      p_entity_type: "rental",
      p_entity_id: payload.rentalId,
      p_metadata: {
        decision: lateFeeDecision,
        charge_ids: lateFeeCharges!.map((charge) => charge.id),
        charge_count: lateFeeCharges!.length,
        total_amount: lateFeeCharges!.reduce((sum, charge) => sum + Number(charge.total_amount || 0), 0),
      },
    });
    if (lateFeeAuditError) throw lateFeeAuditError;
  }

  const { data: settlement, error: settlementError } = await adminClient!.rpc(
    "sync_rental_remaining_balance",
    { p_rental_id: payload.rentalId, p_actor_id: admin.user.id },
  );
  if (settlementError) throw settlementError;

  const balanceChargeId = settlement?.balance_charge_id || null;
  let balanceCharge = null;
  if (balanceChargeId) {
    const { data: resetCharge, error: resetError } = await adminClient!
      .from("rental_charge_items")
      .update({
        status: "pending",
        stripe_checkout_session_id: null,
        stripe_payment_intent_id: null,
        payment_provider: null,
        payment_amount_cents: Math.round(Number(settlement.balance_due || 0) * 100),
        last_admin_charge_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", balanceChargeId)
      .in("status", ["pending", "checkout_open", "failed"])
      .select("*")
      .maybeSingle();
    if (resetError) throw resetError;
    balanceCharge = resetCharge;
  }

  return {
    ...data,
    settlement,
    balanceCharge,
    lateFeeDecision: (isDatedChange ? [] : lateFeeCharges || []).length > 0 ? lateFeeDecision : null,
    staleStripePaymentExpired,
  };
}

async function applyAdminManualDiscount(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "rental.discount");
  if (!payload.rentalId) throw new HttpError("Rental id is required.", 400);
  if (!payload.discountMode || !["fixed", "percentage", "remove", "target"].includes(payload.discountMode)) {
    throw new HttpError("Choose a valid discount mode.", 400);
  }
  if (!payload.idempotencyKey) throw new HttpError("Idempotency key is required.", 400);

  // An identical retry must not cancel a newer payment attempt. The RPC binds
  // a replay to its original rental and discount request.
  const { data: existingDiscount, error: existingDiscountError } = await adminClient!
    .from("rental_amendments").select("id")
    .eq("idempotency_key", payload.idempotencyKey).maybeSingle();
  if (existingDiscountError) throw existingDiscountError;
  const retirement = existingDiscount ? null : await retireRentalPaymentAttempts(payload.rentalId);

  const { data, error } = await adminClient!.rpc("admin_apply_manual_rental_discount", {
    p_rental_id: payload.rentalId,
    p_mode: payload.discountMode,
    p_value: Number(payload.discountValue || 0),
    p_reason: String(payload.reason || ""),
    p_idempotency_key: payload.idempotencyKey,
    p_actor_id: admin.user.id,
  });
  if (error || !data) throw new HttpError(error?.message || "The discount could not be applied.", 400);

  return { ...data, checkoutExpired: retirement?.staleStripePaymentExpired || false, checkoutWarning: "" };
}

async function recordAdminExternalBalance(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "payment.collect");
  if (!payload.rentalId) throw new HttpError("Rental id is required.", 400);
  const amountCents = Math.trunc(Number(payload.amountCents || 0));
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new HttpError("Enter the external payment amount received.", 400);
  }
  const paymentMethod = String(payload.paymentMethod || "").trim();
  if (!paymentMethod) throw new HttpError("Choose the external payment method.", 400);

  const { data: rental, error: rentalError } = await adminClient!
    .from("rentals")
    .select("id, status, paid_at, stripe_checkout_session_id")
    .eq("id", payload.rentalId)
    .single();
  if (rentalError || !rental) throw new HttpError(rentalError?.message || "Rental not found.", 404);
  if (String(rental.status || "").toLowerCase() === "cancelled") {
    throw new HttpError("Cancelled rentals cannot receive a payment.", 409);
  }

  // Retire an earlier full-invoice checkout before crediting an installment.
  // Otherwise its original amount could still be paid after the balance drops.
  const rentalCheckoutId = rental.paid_at ? "" : String(rental.stripe_checkout_session_id || "");
  if (rentalCheckoutId.startsWith("cs_")) {
    try {
      const checkout = await stripe!.checkout.sessions.retrieve(rentalCheckoutId);
      if (checkout.status === "complete" || checkout.payment_status === "paid") {
        throw new HttpError(
          "Stripe already completed this rental payment. Refresh and reconcile it before recording an external payment.",
          409,
        );
      }
      if (checkout.status === "open") await stripe!.checkout.sessions.expire(checkout.id);
      await adminClient!
        .from("rentals")
        .update({ stripe_checkout_session_id: null })
        .eq("id", payload.rentalId)
        .eq("stripe_checkout_session_id", rentalCheckoutId);
    } catch (checkoutError) {
      if (checkoutError instanceof HttpError) throw checkoutError;
      if ((checkoutError as { code?: string })?.code === "resource_missing") {
        await adminClient!
          .from("rentals")
          .update({ stripe_checkout_session_id: null })
          .eq("id", payload.rentalId)
          .eq("stripe_checkout_session_id", rentalCheckoutId);
      } else {
        throw new HttpError(
          "The earlier Stripe checkout could not be retired safely. Try again before recording this payment.",
          409,
        );
      }
    }
  }

  // Initial installments and post-amendment balances share one canonical
  // ledger. For a never-paid rental this creates the first open balance item;
  // for an existing partial payment it refreshes the amount still due.
  const { error: syncError } = await adminClient!.rpc("sync_rental_remaining_balance", {
    p_rental_id: payload.rentalId,
    p_actor_id: admin.user.id,
  });
  if (syncError) throw new HttpError(syncError.message, 400);

  const { data: balanceCharge, error: chargeError } = await adminClient!
    .from("rental_charge_items")
    .select("id, status, stripe_checkout_session_id, stripe_payment_intent_id")
    .eq("rental_id", payload.rentalId)
    .eq("charge_type", "rental_amendment")
    .in("status", ["pending", "checkout_open", "failed"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (chargeError) throw chargeError;
  if (!balanceCharge?.id) throw new HttpError("This rental has no remaining balance.", 409);

  if (
    balanceCharge.status === "checkout_open"
    && !balanceCharge.stripe_checkout_session_id
    && !balanceCharge.stripe_payment_intent_id
  ) {
    throw new HttpError("A Stripe payment attempt is starting. Refresh before recording an external payment.", 409);
  }

  if (balanceCharge.stripe_payment_intent_id?.startsWith("pi_")) {
    const intent = await stripe!.paymentIntents.retrieve(balanceCharge.stripe_payment_intent_id);
    if (["succeeded", "processing", "requires_capture"].includes(intent.status)) {
      throw new HttpError("Stripe is already processing or has captured this balance. Refresh before recording an external payment.", 409);
    }
    if (["requires_payment_method", "requires_confirmation", "requires_action"].includes(intent.status)) {
      await stripe!.paymentIntents.cancel(intent.id);
    }
  }

  if (balanceCharge.stripe_checkout_session_id?.startsWith("cs_")) {
    const checkout = await stripe!.checkout.sessions.retrieve(balanceCharge.stripe_checkout_session_id);
    if (checkout.status === "open") await stripe!.checkout.sessions.expire(checkout.id);
    if (checkout.status === "complete" || checkout.payment_status === "paid") {
      throw new HttpError("Stripe already received this balance payment. Refresh before recording an external payment.", 409);
    }
  }

  const { data, error } = await adminClient!.rpc("record_admin_rental_balance_payment", {
    p_rental_id: payload.rentalId,
    p_amount: amountCents / 100,
    p_payment_method: paymentMethod,
    p_reference: String(payload.paymentReference || "").trim() || null,
    p_actor_id: admin.user.id,
  });
  if (error || !data) throw new HttpError(error?.message || "The external balance payment could not be recorded.", 400);
  return data;
}

async function createAdminStripeInstallmentCheckout(req: Request, payload: CheckoutPayload) {
  assertPaymentCreationEnabled();
  const admin = await requireAdmin(req, "payment.collect");
  if (!payload.rentalId) throw new HttpError("Rental id is required.", 400);
  const amountCents = Math.trunc(Number(payload.amountCents || 0));
  if (!Number.isSafeInteger(amountCents) || amountCents < 50) {
    throw new HttpError("Stripe installments must be at least $0.50.", 400);
  }

  const { data: rental, error: rentalError } = await adminClient!
    .from("rentals")
    .select("id, user_id, status, paid_at, security_deposit, deposit_status, stripe_checkout_session_id")
    .eq("id", payload.rentalId)
    .single();
  if (rentalError || !rental) throw new HttpError(rentalError?.message || "Rental not found.", 404);
  if (String(rental.status || "").toLowerCase() === "cancelled") {
    throw new HttpError("Cancelled rentals cannot receive a payment.", 409);
  }
  const { data: customerAuth, error: customerAuthError } = await adminClient!.auth.admin.getUserById(rental.user_id);
  if (customerAuthError || !customerAuth.user) {
    throw new HttpError("Payment cannot be started for a deleted customer account.", 409);
  }

  const missing=await missingBookingSteps(rental.id);
  if(missing.length) {
    const {data:parts,error}=await adminClient!.rpc('rentmect_payment_due_parts',{p_rental_id:rental.id});
    if(error || amountCents>parts.bookingDueCents) throw new HttpError('Refresh the remaining booking balance.',409);
    const deposit=Math.min(parts.depositDueCents,amountCents);
    return await allocatedStripePayment(req,{action:'admin_create_allocated_stripe',rentalId:rental.id,
      idempotencyKey:crypto.randomUUID(),externalPayment:{version:2,kind:'rental_payment',amountCents,
      depositAmountCents:deposit,rentalAmountCents:amountCents-deposit,creditAmountCents:0,charges:[],
      expectedRentalDueCents:parts.rentalDueCents,expectedDepositDueCents:parts.depositDueCents,
      allocationPriority:'deposit_first',receivedDate:new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'}).format(new Date())}});
  }
  const { data: settlement, error: settlementError } = await adminClient!.rpc(
    "sync_rental_remaining_balance",
    { p_rental_id: rental.id, p_actor_id: admin.user.id },
  );
  if (settlementError || !settlement) {
    throw new HttpError(settlementError?.message || "The remaining rental balance could not be calculated.", 409);
  }
  const balanceDueCents = cents(Number(settlement.balance_due || 0));
  if (balanceDueCents <= 0) throw new HttpError("This rental has no remaining balance.", 409);
  if (amountCents > balanceDueCents) {
    throw new HttpError(`The Stripe payment cannot exceed the remaining ${moneyDescription(balanceDueCents)} balance.`, 400);
  }

  // Keep the refundable deposit in the final capture so its allocation points
  // to a single Stripe PaymentIntent that can later be refunded safely.
  const depositAlreadyHeld = ["held", "adjustment_refund_due", "release_pending", "released", "transferred"]
    .includes(String(rental.deposit_status || "").toLowerCase());
  const protectedDepositCents = depositAlreadyHeld ? 0 : cents(Number(rental.security_deposit || 0));
  if (amountCents < balanceDueCents && balanceDueCents - amountCents < protectedDepositCents) {
    const largestInstallmentCents = Math.max(0, balanceDueCents - protectedDepositCents);
    throw new HttpError(
      largestInstallmentCents >= 50
        ? `Leave the ${moneyDescription(protectedDepositCents)} security deposit for the final Stripe payment. The largest installment available now is ${moneyDescription(largestInstallmentCents)}.`
        : `The remaining ${moneyDescription(balanceDueCents)} must be collected as one final Stripe payment so the security deposit stays refundable.`,
      400,
    );
  }

  const retireCheckout = async (sessionId: string, completedMessage: string) => {
    if (!sessionId.startsWith("cs_")) return;
    try {
      const checkout = await stripe!.checkout.sessions.retrieve(sessionId);
      if (checkout.status === "complete" || checkout.payment_status === "paid") {
        throw new HttpError(completedMessage, 409);
      }
      if (checkout.status === "open") await stripe!.checkout.sessions.expire(checkout.id);
    } catch (checkoutError) {
      if (checkoutError instanceof HttpError) throw checkoutError;
      if ((checkoutError as { code?: string })?.code !== "resource_missing") {
        throw new HttpError("An earlier Stripe checkout could not be retired safely. Refresh and try again.", 409);
      }
    }
  };

  await retireCheckout(
    rental.paid_at ? "" : String(rental.stripe_checkout_session_id || ""),
    "Stripe already completed the earlier rental checkout. Refresh before starting another payment.",
  );

  const { data: openCharges, error: openChargesError } = await adminClient!
    .from("rental_charge_items")
    .select("id, charge_type, status, total_amount, stripe_checkout_session_id, stripe_payment_intent_id")
    .eq("rental_id", rental.id)
    .in("charge_type", ["rental_amendment", "rental_installment"])
    .in("status", ["checkout_open"]);
  if (openChargesError) throw openChargesError;
  const openInstallment = (openCharges || []).find((charge) => charge.charge_type === "rental_installment");
  if (payload.reuseOpenInstallment && openInstallment) {
    if (!String(openInstallment.stripe_checkout_session_id || "").startsWith("cs_")) {
      throw new HttpError("The existing Stripe installment is still starting. Refresh in a moment.", 409);
    }
    const openAmountCents = cents(Number(openInstallment.total_amount || 0));
    const existingCheckout = await reusableCheckout(
      openInstallment.stripe_checkout_session_id,
      "charge",
      openInstallment.id,
      openAmountCents,
    );
    if (existingCheckout.url) {
      return {
        url: existingCheckout.url,
        sessionId: existingCheckout.sessionId,
        targetType: "charge",
        targetId: openInstallment.id,
        rentalId: rental.id,
        installment: openAmountCents < balanceDueCents,
        installmentAmount: openAmountCents / 100,
        balanceBeforePayment: balanceDueCents / 100,
        balanceAfterPayment: Math.max(0, balanceDueCents - openAmountCents) / 100,
        reused: true,
      };
    }
  }
  for (const charge of openCharges || []) {
    if (!charge.stripe_checkout_session_id && !charge.stripe_payment_intent_id) {
      throw new HttpError("Another Stripe payment attempt is starting. Refresh before choosing a new amount.", 409);
    }
    if (String(charge.stripe_payment_intent_id || "").startsWith("pi_")) {
      const intent = await stripe!.paymentIntents.retrieve(charge.stripe_payment_intent_id);
      if (["succeeded", "processing", "requires_capture"].includes(intent.status)) {
        throw new HttpError("Stripe is already processing or captured an earlier payment. Refresh before continuing.", 409);
      }
      if (["requires_payment_method", "requires_confirmation", "requires_action"].includes(intent.status)) {
        await stripe!.paymentIntents.cancel(intent.id);
      }
    }
    await retireCheckout(
      String(charge.stripe_checkout_session_id || ""),
      "Stripe already completed an earlier rental payment. Refresh before starting another payment.",
    );
    const { error: resetError } = await adminClient!
      .from("rental_charge_items")
      .update({
        status: charge.charge_type === "rental_installment" ? "waived" : "pending",
        updated_at: new Date().toISOString(),
      })
      .eq("id", charge.id)
      .eq("status", "checkout_open");
    if (resetError) throw resetError;
  }

  const { data: installmentCharge, error: prepareError } = await adminClient!.rpc(
    "prepare_admin_stripe_rental_installment",
    {
      p_rental_id: rental.id,
      p_amount: amountCents / 100,
      p_actor_id: admin.user.id,
    },
  );
  if (prepareError || !installmentCharge?.id) {
    throw new HttpError(prepareError?.message || "The Stripe installment could not be prepared.", 409);
  }

  try {
    const checkout = await createRentalChargeCheckout(
      req,
      { ...payload, chargeId: installmentCharge.id },
      rental.user_id,
    );
    return {
      ...checkout,
      installment: amountCents < balanceDueCents,
      installmentAmount: amountCents / 100,
      balanceBeforePayment: balanceDueCents / 100,
      balanceAfterPayment: (balanceDueCents - amountCents) / 100,
    };
  } catch (checkoutError) {
    await adminClient!
      .from("rental_charge_items")
      .update({ status: "failed", last_admin_charge_error: publicApiErrorMessage(checkoutError), updated_at: new Date().toISOString() })
      .eq("id", installmentCharge.id)
      .eq("status", "pending");
    throw checkoutError;
  }
}

async function writeDepositAudit(params: {
  actorUserId?: string | null;
  actorEmail?: string | null;
  action: string;
  rentalId: string;
  metadata?: Record<string, unknown>;
}) {
  if (!adminClient) return;
  const { error } = await adminClient.from("admin_audit_logs").insert({
    actor_user_id: params.actorUserId || null,
    actor_email: params.actorEmail || (params.actorUserId ? null : "system"),
    actor_role: params.actorUserId ? "admin" : "system",
    action: params.action,
    entity_type: "security_deposit",
    entity_id: params.rentalId,
    metadata: params.metadata || {},
  });
  if (error) console.warn("Could not write deposit audit log", error.message);
}

async function writeIdentityAudit(action: string, userId: string, sessionId: string, status: string) {
  if (!adminClient) return;
  const { error } = await adminClient.from("admin_audit_logs").insert({
    actor_user_id: null,
    actor_email: "system",
    actor_role: "system",
    action,
    entity_type: "identity_verification",
    entity_id: userId,
    metadata: { verification_session_id: sessionId, status },
  });
  if (error) console.warn("Could not write identity audit log", error.message);
}

function normalizedDateOfBirth(value?: string | null) {
  const match = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}

function verifiedIdentityDateOfBirthMatches(
  profileDateOfBirth: string,
  session: Stripe.Identity.VerificationSession,
) {
  const dob = session.verified_outputs?.dob;
  if (!dob || typeof dob === "string") return false;
  const year = Number(dob.year);
  const month = Number(dob.month);
  const day = Number(dob.day);
  if (!year || !month || !day) return false;
  const verifiedDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return normalizedDateOfBirth(profileDateOfBirth) === verifiedDate;
}

function isIdentityResultsPermissionError(error: unknown) {
  const stripeError = error as {
    statusCode?: number;
    code?: string;
    raw?: { statusCode?: number; code?: string; message?: string };
  };
  const message = error instanceof Error
    ? error.message
    : stripeError?.raw?.message || String(error || "");
  return stripeError?.statusCode === 403
    || stripeError?.raw?.statusCode === 403
    || stripeError?.code === "permission_denied"
    || stripeError?.raw?.code === "permission_denied"
    || /sensitive verification results|restricted api key|access-verification-results|required permissions?|permission.*identity/i.test(message);
}

async function retrieveIdentitySessionForComparison(sessionId: string, userId: string) {
  const baseSession = await stripe!.identity.verificationSessions.retrieve(
    sessionId,
    { expand: ["verified_outputs"] },
  );
  if (baseSession.status !== "verified") {
    return { session: baseSession, sensitiveResultsAvailable: true };
  }
  // Confirm current Stripe status and owner even when the restricted DOB
  // result is no longer accessible. Never use a profile flag by itself.
  if (baseSession.id !== sessionId || baseSession.metadata?.user_id !== userId ||
      baseSession.metadata?.purpose !== "renter_identity" ||
      (baseSession.client_reference_id && baseSession.client_reference_id !== userId) ||
      baseSession.redaction || baseSession.livemode !== stripeSecretKey.startsWith("sk_live_")) {
    throw new Error("We could not confirm this identity check. Contact Rent Me CT before paying.");
  }
  const { data: matched, error } = await adminClient!.rpc("has_verified_stripe_identity", {
    p_user: userId, p_session: sessionId, p_live: baseSession.livemode,
  });
  if (error) throw error;
  if (matched === true) {
    return { session: baseSession, reused: true, sensitiveResultsAvailable: false };
  }
  if (!identityResultsStripe) {
    return { session: baseSession, sensitiveResultsAvailable: false };
  }
  try {
    const sensitiveSession = await identityResultsStripe.identity.verificationSessions.retrieve(
      sessionId,
      { expand: ["verified_outputs", "verified_outputs.dob"] },
    );
    return {
      session: sensitiveSession,
      sensitiveResultsAvailable: sensitiveSession.status !== "verified" ||
        Boolean(sensitiveSession.verified_outputs?.dob && typeof sensitiveSession.verified_outputs.dob !== "string"),
    };
  } catch (error) {
    if (!isIdentityResultsPermissionError(error)) throw error;
    console.warn("Stripe Identity restricted key cannot access recent sensitive verification results.");
    return { session: baseSession, sensitiveResultsAvailable: false };
  }
}

async function markIdentityResultsAccessRequired(
  userId: string,
  session: Stripe.Identity.VerificationSession,
) {
  const status = "configuration_required";
  const { error } = await adminClient!.from("profiles").update({
    stripe_identity_verification_session_id: session.id,
    identity_verification_status: status,
    identity_verification_updated_at: new Date().toISOString(),
    identity_verification_livemode: session.livemode,
    identity_verification_error_code: IDENTITY_RESULTS_ACCESS_ERROR,
    identity_verified_at: null,
  }).eq("id", userId);
  if (error) {
    console.error("Could not record unavailable Stripe Identity results", error.code);
    throw new Error("We received your ID but could not confirm the results. Contact Rent Me CT. Do not submit your ID again.");
  }
  await writeIdentityAudit("identity_verification.results_access_required", userId, session.id, status);
  return {
    status,
    verified: false,
    submissionReceived: true,
    nameMatched: null,
    dateOfBirthMatched: null,
    errorCode: IDENTITY_RESULTS_ACCESS_ERROR,
  };
}

async function updateIdentityState(
  userId: string,
  session: Stripe.Identity.VerificationSession,
  expectedDateOfBirth?: string | null,
) {
  let dateOfBirth = normalizedDateOfBirth(expectedDateOfBirth);
  if (session.status === "verified" && !dateOfBirth) {
    const { data: profile, error: profileError } = await adminClient!
      .from("profiles")
      .select("date_of_birth")
      .eq("id", userId)
      .single();
    if (profileError) throw profileError;
    if (!dateOfBirth) dateOfBirth = normalizedDateOfBirth(profile?.date_of_birth);
  }

  const dateOfBirthMatched = session.status !== "verified" ||
    verifiedIdentityDateOfBirthMatches(dateOfBirth, session);
  const effectiveStatus = session.status === "verified" && !dateOfBirthMatched
    ? "requires_input"
    : session.status;
  const mismatchErrorCode = "date_of_birth_mismatch";
  const updates: Record<string, unknown> = {
    stripe_identity_verification_session_id: dateOfBirthMatched ? session.id : null,
    identity_verification_status: effectiveStatus,
    identity_verification_updated_at: new Date().toISOString(),
    identity_verification_livemode: session.livemode,
    identity_verification_error_code: dateOfBirthMatched
      ? session.last_error?.code || null
      : mismatchErrorCode,
  };
  if (session.status === "verified" && dateOfBirthMatched) {
    updates.identity_verified_at = new Date().toISOString();
  }
  if (!dateOfBirthMatched) updates.identity_verified_at = null;
  const { error } = await adminClient!.from("profiles").update(updates).eq("id", userId);
  if (error) throw error;

  if (!dateOfBirthMatched) {
    await writeIdentityAudit(`identity_verification.${mismatchErrorCode}`, userId, session.id, effectiveStatus);
    return {
      status: effectiveStatus,
      verified: false,
      nameMatched: null,
      dateOfBirthMatched,
      errorCode: mismatchErrorCode,
    };
  }

  if (session.status === "verified") {
    const { data: rentals } = await adminClient!
      .from("rentals")
      .select("id, status, payment_status")
      .eq("user_id", userId)
      .neq("status", "cancelled")
      .neq("payment_status", "paid");
    for (const rental of rentals || []) {
      const { data: repricedRental, error: pricingError } = await adminClient!.rpc("reprice_unpaid_rental_for_verified_dob", {
        p_rental_id: rental.id,
        p_user_id: userId,
      });
      if (pricingError) console.warn("Could not reprice rental after DOB verification", rental.id, pricingError.message);
      if (!pricingError && repricedRental?.stripe_checkout_session_id) {
        const verifiedAmountCents = cents(
          Number(repricedRental.rental_total || 0) +
          Number(repricedRental.service_fee_total || 0) +
          Number(repricedRental.tax_amount || 0) +
          Number(repricedRental.security_deposit || 0),
        );
        try {
          await reusableCheckout(
            repricedRental.stripe_checkout_session_id,
            "rental",
            rental.id,
            verifiedAmountCents,
          );
        } catch (checkoutError) {
          console.warn("Could not reconcile an existing checkout after DOB repricing", rental.id, checkoutError);
        }
      }
      if (["documents_needed", "document_review", "approved"].includes(String(rental.status || ""))) {
        const { error: syncError } = await adminClient!.rpc("sync_rental_ready_for_pickup_global", { p_rental_id: rental.id });
        if (syncError) console.warn("Could not sync rental after identity verification", rental.id, syncError.message);
      }
    }
  }
  return {
    status: effectiveStatus,
    verified: effectiveStatus === "verified",
    nameMatched: null,
    dateOfBirthMatched: true,
    errorCode: session.last_error?.code || null,
  };
}

async function requireMatchingStoredIdentity(userId: string, rental: {
  id: string; user_id: string; booking_source: string | null; merchant_id: string | null;
} | null) {
  const { data: profile, error } = await adminClient!
    .from("profiles")
    .select("full_name, date_of_birth, identity_verification_status, identity_verification_error_code, stripe_identity_verification_session_id, identity_verification_method, identity_verified_at, identity_verified_by")
    .eq("id", userId)
    .single();
  if (error || !profile) throw new Error(error?.message || "Customer profile not found.");
  if (
    String(profile.identity_verification_error_code || "").toLowerCase() === IDENTITY_RESULTS_ACCESS_ERROR ||
    String(profile.identity_verification_status || "").toLowerCase() === "configuration_required"
  ) {
    throw new Error("We received your ID but could not confirm the results. Contact Rent Me CT before paying. Do not submit your ID again.");
  }
  if (String(profile.identity_verification_status || "").toLowerCase() !== "verified") {
    throw new Error("Complete Stripe Identity verification before payment.");
  }
  // A profile alone never authorizes in-person verification on another booking.
  if (rental?.booking_source === "admin_manual" && rental.merchant_id === null &&
      rental.user_id === userId && profile.identity_verification_method === "admin_in_person" &&
      profile.identity_verified_by && profile.identity_verified_at && !profile.identity_verification_error_code) {
    const { data: proof, error: proofError } = await adminClient!.from("rental_step_completions")
      .select("rental_id").eq("rental_id", rental.id).eq("user_id", userId)
      .eq("step_key", "identity").eq("completion_source", "admin_in_person")
      .eq("completed_by", profile.identity_verified_by).eq("completed_at", profile.identity_verified_at)
      .maybeSingle();
    if (proofError) throw new Error("Staff verification could not be checked. Please try again.");
    if (proof) return "admin_in_person";
  }
  if (!profile.stripe_identity_verification_session_id) {
    throw new Error("Your Stripe Identity record is incomplete. Complete Identity verification once before payment.");
  }

  const identityResult = await retrieveIdentitySessionForComparison(
    profile.stripe_identity_verification_session_id, userId,
  );
  if (identityResult.reused) return "stripe";
  if (!identityResult.sensitiveResultsAvailable) {
    await markIdentityResultsAccessRequired(userId, identityResult.session);
    throw new Error("We received your ID but could not confirm the results. Contact Rent Me CT before paying. Do not submit your ID again.");
  }
  const session = identityResult.session;
  const state = await updateIdentityState(userId, session, profile.date_of_birth);
  if (!state.verified) {
    if (!state.dateOfBirthMatched) {
      throw new Error("The birthday on your Stripe-verified government ID does not match the renter's date of birth. Update the birthday and retry Identity verification.");
    }
    throw new Error("Complete Stripe Identity verification before payment.");
  }
  return "stripe";
}

async function handleIdentityVerification(req: Request, payload: CheckoutPayload, createIfNeeded: boolean) {
  const user = await getUser(req);
  if (!user?.id) throw new Error("You must be signed in to verify your identity.");
  if (createIfNeeded) assertPaymentCreationEnabled();
  if (createIfNeeded && payload.rentalId && payload.presentation === "inline") {
    EdgeRuntime.waitUntil(prepareBookingDuringIdentity(req,payload,user).catch(() => {
      console.warn("Payment preparation unavailable; checkout will create the session on demand.");
    }));
  }
  const { data: profile, error } = await adminClient!
    .from("profiles")
    .select("id, full_name, date_of_birth, stripe_identity_verification_session_id, identity_verification_status, identity_verification_error_code")
    .eq("id", user.id)
    .single();
  if (error || !profile) throw new Error(error?.message || "Customer profile not found.");

  let session: Stripe.Identity.VerificationSession | null = null;
  let identityMismatchErrorCode = "";
  if (profile.stripe_identity_verification_session_id) {
    const identityResult = await retrieveIdentitySessionForComparison(
      profile.stripe_identity_verification_session_id, user.id,
    );
    if (identityResult.reused) {
      return { status: "verified", verified: true, nameMatched: null, dateOfBirthMatched: true };
    }
    session = identityResult.session;
    if (session.status === "verified" && !identityResult.sensitiveResultsAvailable) {
      return await markIdentityResultsAccessRequired(user.id, session);
    }
    const state = await updateIdentityState(user.id, session, profile.date_of_birth);
    if (state.verified || state.status === "processing") {
      return {
        status: state.status,
        verified: state.verified,
        nameMatched: state.nameMatched,
        dateOfBirthMatched: state.dateOfBirthMatched,
      };
    }
    if (session.status === "requires_input" && session.url) {
      return { status: session.status, verified: false, url: session.url };
    }
    if (!state.dateOfBirthMatched) {
      identityMismatchErrorCode = state.errorCode || "date_of_birth_mismatch";
      session = null;
    }
  }

  if (!createIfNeeded) {
    return {
      status: identityMismatchErrorCode ? "requires_input" : session?.status || profile.identity_verification_status || "unverified",
      verified: false,
      errorCode: identityMismatchErrorCode || session?.last_error?.code || profile.identity_verification_error_code || null,
    };
  }

  session = await stripe!.identity.verificationSessions.create({
    type: "document",
    client_reference_id: user.id,
    return_url: identityReturnUrl(req, payload.returnUrl),
    options: { document: { require_matching_selfie: true } },
    metadata: { user_id: user.id, purpose: "renter_identity" },
  }, { idempotencyKey: `rentmect-identity-${user.id}-${Date.now()}` });
  await updateIdentityState(user.id, session, profile.date_of_birth);
  await writeIdentityAudit("identity_verification.started", user.id, session.id, session.status);
  return { status: session.status, verified: false, url: session.url };
}

async function updateRefundState(rentalId: string, refund: Stripe.Refund, fallbackAmount: number) {
  // Legacy webhooks may lack an allocation id. Match their immutable payment
  // source; never write an unsupported refund into the rental summary alone.
  const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  const { data: allocations, error } = await adminClient!.from("rental_deposit_allocations")
    .select("id, stripe_payment_intent_id, refund_id")
    .eq("holder_rental_id", rentalId).eq("payment_provider", "stripe");
  if (error) throw error;
  const matches = (allocations || []).filter((allocation) =>
    allocation.refund_id === refund.id || (paymentIntentId && allocation.stripe_payment_intent_id === paymentIntentId));
  if (matches.length !== 1) throw new Error("The deposit refund needs allocation reconciliation; its payment source is missing or ambiguous.");
  return await updateAllocationRefundState(rentalId, matches[0].id, refund, fallbackAmount);
}

async function refreshDepositAllocationSummary(rentalId: string) {
  const { data, error } = await adminClient!.rpc("refresh_rental_deposit_summary", { p_rental_id: rentalId });
  if (error) throw error;
  return data;
}

async function updateAllocationRefundState(
  rentalId: string,
  allocationId: string,
  refund: Stripe.Refund,
  fallbackAmount: number,
) {
  const paymentIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  const { data, error } = await adminClient!.rpc("apply_stripe_deposit_refund", {
    p_rental_id: rentalId,
    p_allocation_id: allocationId,
    p_refund_id: refund.id,
    p_payment_intent_id: paymentIntentId || null,
    p_status: refund.status || "pending",
    p_amount: Number(refund.amount || fallbackAmount) / 100,
    p_failure_reason: refund.failure_reason || null,
  });
  if (error) throw error;
  return data;
}

async function releaseSecurityDeposit(
  rentalId: string,
  source: "manual" | "automatic",
  actor?: { userId?: string | null; email?: string | null; reason?: string | null },
) {
  const { data: rental, error } = await adminClient!
    .from("rentals")
    .select("id, status, payment_provider, stripe_payment_intent_id, security_deposit, deposit_status, deposit_refund_id, deposit_release_due_at, deposit_decrease_refund_due, cancelled_before_pickup_at")
    .eq("id", rentalId)
    .single();
  if (error || !rental) throw new Error(error?.message || "Rental not found.");
  const cancelledBeforePickup = rental.status === "cancelled" && Boolean(rental.cancelled_before_pickup_at);
  if (String(rental.status || "").toLowerCase() !== "completed" && !cancelledBeforePickup) {
    throw new Error("Use Cancel & refund deposit for a booking that never left the lot; otherwise complete the rental return first.");
  }
  if (rental.deposit_status === "released") {
    return { rentalId, refundId: rental.deposit_refund_id, status: rental.deposit_status, duplicate: true };
  }
  if (!["held", "adjustment_refund_due", "release_pending"].includes(String(rental.deposit_status || "").toLowerCase())) {
    throw new Error("This rental does not have a held security deposit.");
  }

  // Recheck the persisted deadline after the scheduler query. An old queue
  // selection must not refund early after the policy or deadline changes.
  if (source === "automatic") {
    const dueAt = Date.parse(String(rental.deposit_release_due_at || ""));
    if (!Number.isFinite(dueAt) || dueAt > Date.now()) {
      throw new Error("This deposit is not due for automatic refund yet. An administrator may refund it earlier.");
    }
  }

  // A temporary administrator Stripe installment is not money owed. Reconcile
  // it against Stripe before consulting the deposit blocker ledger. Expired,
  // missing, and never-created attempts are retired; a genuinely open or
  // processing payment remains visible and blocks the refund with a precise
  // explanation.
  const activeInstallment = await findActiveAdminInstallment(rental.id);
  if (activeInstallment?.id) {
    const attemptStatus = String(activeInstallment.status || "pending").replaceAll("_", " ");
    throw new Error(
      `A Stripe rental payment attempt is still ${attemptStatus} and must be completed or cancelled before returning the deposit (attempt ${activeInstallment.id}).`,
    );
  }
  await adminClient!.rpc("sync_deposit_action_task", { p_rental_id: rental.id });

  const { data: chainBlockers, error: chainBlockerError } = await adminClient!.rpc(
    "rentmect_deposit_chain_release_blockers",
    { p_rental_id: rental.id },
  );
  if (chainBlockerError) throw new Error(`The continuation-chain deposit check failed: ${chainBlockerError.message}`);
  // The guarded cancellation RPC proves no vehicle pickup occurred. All
  // financial, toll, report and other-rental blockers still apply.
  const effectiveBlockers = Array.isArray(chainBlockers) ? chainBlockers.filter((blocker) =>
    !(cancelledBeforePickup && blocker?.rental_id === rental.id &&
      ["rental_not_completed", "inspection_incomplete"].includes(blocker?.type))
  ) : [];
  if (effectiveBlockers.length > 0) {
    const blockerSummary = effectiveBlockers
      .slice(0, 4)
      .map((blocker) => String(blocker?.detail || blocker?.type || "continuation-chain review required"))
      .join("; ");
    const message = `The security deposit is still protecting the rental continuation chain: ${blockerSummary}`;
    const blockerUpdate: Record<string, unknown> = {
      deposit_release_attempted_at: new Date().toISOString(),
      deposit_release_error: message,
    };
    if (source === "automatic") blockerUpdate.deposit_release_due_at = null;
    await adminClient!.from("rentals").update(blockerUpdate).eq("id", rental.id);
    throw new Error(message);
  }

  if (source === "automatic") {
    const { data: automationSettings, error: automationError } = await adminClient!
      .from("billing_automation_settings")
      .select("automatic_deposit_release_enabled")
      .eq("id", true)
      .maybeSingle();
    if (automationError || automationSettings?.automatic_deposit_release_enabled !== true) {
      throw new Error("Automatic deposit release is disabled in Billing Automation settings.");
    }
  }

  const { data: unpaidCharges, error: unpaidChargesError } = await adminClient!
    .from("rental_charge_items")
    .select("id, total_amount, status")
    .eq("rental_id", rental.id)
    .eq("included_in_initial_payment", false)
    .in("status", ["pending", "checkout_open", "failed"]);
  if (unpaidChargesError) throw unpaidChargesError;
  const unpaidTotal = (unpaidCharges || []).reduce(
    (sum, charge) => sum + Number(charge.total_amount || 0),
    0,
  );
  if (unpaidTotal > 0.005) {
    throw new Error(
      `Collect or waive the outstanding rental charges (${moneyDescription(cents(unpaidTotal))}) before returning the deposit.`,
    );
  }

  await adminClient!.rpc("ensure_rental_deposit_allocation", { p_rental_id: rental.id });
  const { data: allocations, error: allocationError } = await adminClient!.rpc(
    "service_reserve_deposit_refunds", { p_rental_id: rental.id },
  );
  if (allocationError) throw allocationError;
  const refundable = allocations || [];
  if (!refundable.length) {
    throw new Error("No Stripe deposit remainder is available. Refresh the booking; external deposits must be returned outside Stripe.");
  }

  await adminClient!.from("rentals").update({
    deposit_release_attempted_at: new Date().toISOString(),
    deposit_release_error: null,
  }).eq("id", rental.id);

  try {
    const refunds = [];
    for (const allocation of refundable) {
      const refundAmount = cents(Number(allocation.refund_reserved_amount));
      // A committed refund reference must be retrieved, never recreated.
      // If the prior response was lost, recover by immutable allocation metadata.
      const priorRefunds = allocation.refund_id ? [] : await stripe!.refunds.list({
        payment_intent: allocation.stripe_payment_intent_id, limit: 100,
      }).autoPagingToArray({ limit: 10000 });
      if (priorRefunds.length >= 10000) throw new Error("Refund history is too large for automatic reconciliation.");
      const matchingRefunds = priorRefunds.filter((item) => item.metadata?.deposit_allocation_id === allocation.id);
      if (matchingRefunds.length > 1) throw new Error("Multiple deposit refunds require reconciliation before continuing.");
      const existingRefund = allocation.refund_id
        ? await stripe!.refunds.retrieve(allocation.refund_id) : matchingRefunds[0];
      if (existingRefund && existingRefund.amount !== refundAmount) throw new Error("Existing Stripe refund differs from the reserved deposit remainder.");
      const refund = existingRefund || await stripe!.refunds.create({
        payment_intent: allocation.stripe_payment_intent_id,
        amount: refundAmount,
        metadata: {
          rental_id: rental.id,
          deposit_allocation_id: allocation.id,
          refund_type: "security_deposit",
          release_source: "deposit",
        },
      }, { idempotencyKey: `rentmect-security-deposit-allocation-${allocation.id}` });
      await updateAllocationRefundState(rental.id, allocation.id, refund, refundAmount);
      if (["failed", "canceled"].includes(String(refund.status))) {
        throw new Error(`Stripe deposit refund ${refund.status}: ${refund.failure_reason || refund.id}. Review this refund in Stripe before another attempt.`);
      }
      refunds.push({ id: refund.id, status: refund.status, amount: refundAmount });
    }
    const summary = await refreshDepositAllocationSummary(rental.id);
    await writeDepositAudit({
      actorUserId: actor?.userId,
      actorEmail: actor?.email,
      action: source === "manual" ? "security_deposit.manual_release_requested" : "security_deposit.automatic_release_requested",
      rentalId: rental.id,
      metadata: { refunds, amount: refunds.reduce((sum, item) => sum + item.amount, 0) / 100, reason: actor?.reason || null },
    });
    return {
      rentalId: rental.id,
      refundId: refunds[0]?.id,
      refundIds: refunds.map((item) => item.id),
      status: summary?.status || refunds[0]?.status,
      amount: refunds.reduce((sum, item) => sum + item.amount, 0),
    };
  } catch (refundError) {
    const message = refundError instanceof Error ? refundError.message : "Stripe refund failed.";
    await adminClient!.from("rentals").update({
      deposit_release_attempted_at: new Date().toISOString(),
      deposit_release_error: message,
      deposit_release_due_at: null,
    }).eq("id", rental.id);
    await writeDepositAudit({
      actorUserId: actor?.userId,
      actorEmail: actor?.email,
      action: "security_deposit.release_failed",
      rentalId: rental.id,
      metadata: { source, error: message },
    });
    throw refundError;
  }
}

function normalizedRefundStatus(status: string | null) {
  if (status === "succeeded") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "canceled") return "cancelled";
  return "pending";
}

type ReconciliationIssueInput = {
  dedupeKey: string;
  issueType: string;
  status: "processing" | "open" | "resolved" | "refunded";
  stripeEventId?: string;
  checkoutSessionId?: string;
  paymentIntentId?: string;
  refundId?: string;
  targetType?: "rental" | "extension" | "charge" | "unknown";
  targetId?: string;
  rentalId?: string;
  extensionRequestId?: string;
  amountCents?: number;
  currency?: string;
  errorMessage?: string;
  payload?: Record<string, unknown>;
};

function uuidOrNull(value?: string) {
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

async function upsertReconciliationIssue(input: ReconciliationIssueInput) {
  const { data, error } = await adminClient!.rpc("upsert_stripe_reconciliation_issue", {
    p_dedupe_key: input.dedupeKey,
    p_issue_type: input.issueType,
    p_status: input.status,
    p_stripe_event_id: input.stripeEventId || null,
    p_checkout_session_id: input.checkoutSessionId || null,
    p_payment_intent_id: input.paymentIntentId || null,
    p_refund_id: input.refundId || null,
    p_target_type: input.targetType || "unknown",
    p_target_id: uuidOrNull(input.targetId),
    p_rental_id: uuidOrNull(input.rentalId),
    p_extension_request_id: uuidOrNull(input.extensionRequestId),
    p_amount: Math.max(0, Number(input.amountCents || 0)) / 100,
    p_currency: String(input.currency || "usd").toLowerCase(),
    p_error_message: input.errorMessage || null,
    p_payload: input.payload || {},
  });
  if (error) throw new Error(`Stripe reconciliation queue failed: ${error.message}`);
  return Array.isArray(data) ? data[0] : data;
}

async function queueReconciliationAlert(
  issue: Record<string, unknown>,
  input: ReconciliationIssueInput,
) {
  const issueId = String(issue?.id || "");
  if (!issueId) throw new Error("Stripe reconciliation issue was not assigned an id.");
  const { error } = await adminClient!.from("admin_notification_events").upsert({
    event_type: "stripe_reconciliation_required",
    source_id: issueId,
    rental_id: uuidOrNull(input.rentalId),
    dedupe_key: `stripe_reconciliation_required:${issueId}`,
    metadata: {
      issue_type: input.issueType,
      target_type: input.targetType || "unknown",
      target_id: input.targetId || null,
      checkout_session_id: input.checkoutSessionId || null,
      payment_intent_id: input.paymentIntentId || null,
      refund_id: input.refundId || null,
      amount: Math.max(0, Number(input.amountCents || 0)) / 100,
      currency: input.currency || "usd",
      error: input.errorMessage || null,
    },
  }, { onConflict: "dedupe_key", ignoreDuplicates: true });
  if (error) throw new Error(`Stripe reconciliation alert failed: ${error.message}`);
}

async function openReconciliationIssue(input: Omit<ReconciliationIssueInput, "status">) {
  const issue = await upsertReconciliationIssue({ ...input, status: "open" });
  await queueReconciliationAlert(issue, { ...input, status: "open" });
  return issue;
}

async function recordRefundLedger(params: {
  refund: Stripe.Refund;
  rentalId: string;
  paymentIntentId: string;
  sourceType: string;
  reason: string;
  stripeEventId?: string;
  extensionRequestId?: string;
  ledgerId?: string;
}) {
  let existingId = "";
  const { data: existingByStripe, error: lookupError } = await adminClient!
    .from("rental_payment_refunds")
    .select("id")
    .eq("stripe_refund_id", params.refund.id)
    .maybeSingle();
  if (lookupError) throw new Error(`Refund ledger lookup failed: ${lookupError.message}`);
  existingId = existingByStripe?.id || "";
  if (!existingId && uuidOrNull(params.ledgerId)) {
    const { data: existingById, error: idLookupError } = await adminClient!
      .from("rental_payment_refunds")
      .select("id")
      .eq("id", params.ledgerId!)
      .maybeSingle();
    if (idLookupError) throw new Error(`Refund ledger lookup failed: ${idLookupError.message}`);
    existingId = existingById?.id || "";
  }
  const values = {
    rental_id: params.rentalId,
    extension_request_id: uuidOrNull(params.extensionRequestId),
    stripe_payment_intent_id: params.paymentIntentId,
    stripe_refund_id: params.refund.id,
    stripe_event_id: params.stripeEventId || null,
    amount: Number(params.refund.amount || 0) / 100,
    currency: params.refund.currency || "usd",
    reason: params.reason,
    source_type: params.sourceType,
    status: normalizedRefundStatus(params.refund.status),
    failure_reason: params.refund.failure_reason || null,
    updated_at: new Date().toISOString(),
  };
  const query = existingId
    ? adminClient!.from("rental_payment_refunds").update(values).eq("id", existingId)
    : adminClient!.from("rental_payment_refunds").insert({ id: uuidOrNull(params.ledgerId) || crypto.randomUUID(), ...values });
  const { error } = await query;
  if (error) throw new Error(`Refund ledger update failed: ${error.message}`);
}

async function paymentIntentForRefund(refund: Stripe.Refund) {
  const direct = typeof refund.payment_intent === "string"
    ? refund.payment_intent
    : refund.payment_intent?.id || "";
  if (direct) return direct;
  const chargeId = typeof refund.charge === "string" ? refund.charge : refund.charge?.id || "";
  if (!chargeId) return "";
  const charge = await stripe!.charges.retrieve(chargeId);
  return typeof charge.payment_intent === "string"
    ? charge.payment_intent
    : charge.payment_intent?.id || "";
}

async function matchRefundPaymentIntent(paymentIntentId: string) {
  if (!paymentIntentId) return null;
  const { data: rental, error: rentalError } = await adminClient!
    .from("rentals")
    .select("id")
    .or(`stripe_payment_intent_id.eq.${paymentIntentId},stripe_deposit_intent_id.eq.${paymentIntentId}`)
    .limit(1)
    .maybeSingle();
  if (rentalError) throw rentalError;
  if (rental) return { targetType: "rental" as const, targetId: rental.id, rentalId: rental.id };

  const { data: extension, error: extensionError } = await adminClient!
    .from("rental_extension_requests")
    .select("id, rental_id")
    .eq("stripe_payment_intent_id", paymentIntentId)
    .limit(1)
    .maybeSingle();
  if (extensionError) throw extensionError;
  if (extension) {
    return {
      targetType: "extension" as const,
      targetId: extension.id,
      rentalId: extension.rental_id,
      extensionRequestId: extension.id,
    };
  }

  const { data: charge, error: chargeError } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id")
    .eq("stripe_payment_intent_id", paymentIntentId)
    .limit(1)
    .maybeSingle();
  if (chargeError) throw chargeError;
  return charge
    ? { targetType: "charge" as const, targetId: charge.id, rentalId: charge.rental_id }
    : null;
}

async function refundRentalPayment(req: Request, payload: CheckoutPayload) {
  if (!payload.rentalId) throw new Error("Rental id is required.");
  if (!payload.refundRequestId || !/^[0-9a-f-]{36}$/i.test(payload.refundRequestId)) {
    throw new Error("A valid refund request id is required.");
  }
  const amountCents = Math.trunc(Number(payload.amountCents || 0));
  if (!Number.isSafeInteger(amountCents) || amountCents < 50) {
    throw new Error("Refund amount must be at least $0.50.");
  }
  const reason = String(payload.reason || "").trim();
  if (reason.length < 1) throw new Error("Enter a refund reason.");

  const admin = await requireAdmin(req, "payment.refund");
  const creditReturn=await adminClient!.from('rental_return_credit_sources').select('review_id').eq('rental_id',payload.rentalId).limit(1);
  if(creditReturn.error) throw creditReturn.error;
  if(creditReturn.data?.length) throw new Error('Use the deposit and credit return workspace for this account.');
  const { data: existingRequest, error: existingError } = await adminClient!
    .from("rental_payment_refunds")
    .select("*")
    .eq("id", payload.refundRequestId)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existingRequest) {
    if (existingRequest.rental_id !== payload.rentalId || cents(Number(existingRequest.amount)) !== amountCents) {
      throw new HttpError("Refund request does not match the original rental and amount.", 409);
    }
    return {
      refundRequestId: existingRequest.id,
      refundId: existingRequest.stripe_refund_id,
      amount: cents(Number(existingRequest.amount || 0)),
      status: existingRequest.status,
      duplicate: true,
    };
  }

  const { data: rental, error: rentalError } = await adminClient!
    .from("rentals")
    .select("id, user_id, payment_status, payment_provider, stripe_payment_intent_id, payment_amount_cents")
    .eq("id", payload.rentalId)
    .single();
  if (rentalError || !rental) throw new Error(rentalError?.message || "Rental not found.");
  let refundPayment = rental;
  if (payload.chargeId) {
    const { data: balancePayment, error: balanceError } = await adminClient!
      .from("rental_charge_items")
      .select("id, payment_provider, stripe_payment_intent_id, payment_amount_cents, status")
      .eq("id", payload.chargeId)
      .eq("rental_id", rental.id)
      .eq("charge_type", "rental_amendment")
      .eq("status", "paid")
      .single();
    if (balanceError || !balancePayment) throw new HttpError("Paid rental balance payment not found.", 400);
    refundPayment = { ...rental, ...balancePayment };
  }
  if (String(refundPayment.payment_provider || "").toLowerCase() !== "stripe" || !refundPayment.stripe_payment_intent_id) {
    throw new Error("This rental was not paid through Stripe.");
  }
  if (String(rental.payment_status || "").toLowerCase() !== "paid") {
    throw new Error("Only a paid rental can be refunded.");
  }

  const { error: ensureError } = await adminClient!.rpc("ensure_rental_deposit_allocation", { p_rental_id: rental.id });
  if (ensureError) throw ensureError;
  const [{ data: allocations, error: allocationError }, paymentIntent, charges] = await Promise.all([
    adminClient!
      .from("rental_deposit_allocations")
      .select("amount_held, amount_released, amount_applied, status")
      .eq("payment_provider", "stripe")
      .eq("stripe_payment_intent_id", refundPayment.stripe_payment_intent_id),
    stripe!.paymentIntents.retrieve(refundPayment.stripe_payment_intent_id),
    stripe!.charges.list({ payment_intent: refundPayment.stripe_payment_intent_id, limit: 100 }),
  ]);
  if (allocationError) throw allocationError;

  const protectedDepositCents = cents((allocations || [])
    .filter((allocation) => allocation.status !== "released" || Number(allocation.amount_applied || 0) > 0)
    .reduce(
      (sum, allocation) => sum + Math.max(0, Number(allocation.amount_held || 0) - Number(allocation.amount_released || 0)),
      0,
    ));
  const alreadyRefundedCents = charges.data.reduce(
    (sum, charge) => sum + Number(charge.amount_refunded || 0),
    0,
  );
  const {data:allocatedReceipt,error:allocatedRefundError}=await adminClient!.from('external_payment_receipts')
    .select('rental_amount_cents').eq('stripe_payment_intent_id',refundPayment.stripe_payment_intent_id).eq('funding_kind','stripe').eq('status','posted').maybeSingle();
  if(allocatedRefundError)throw allocatedRefundError;
  // Other charge allocations and reusable credit are not rental refund funds.
  const capturedCents = allocatedReceipt ? Number(allocatedReceipt.rental_amount_cents) : Number(paymentIntent.amount_received || refundPayment.payment_amount_cents || 0);
  const refundableRentalCents = Math.max(0, capturedCents - alreadyRefundedCents - protectedDepositCents);
  if (amountCents > refundableRentalCents) {
    throw new Error(
      `The maximum rental-payment refund is ${moneyDescription(refundableRentalCents)}. The unreleased security deposit remains protected separately.`,
    );
  }

  const { data: reservation, error: reservationError } = await adminClient!
    .rpc("reserve_rental_payment_refund", {
      p_id: payload.refundRequestId,
      p_rental_id: rental.id,
      p_stripe_payment_intent_id: refundPayment.stripe_payment_intent_id,
      p_amount: amountCents / 100,
      p_reason: reason,
      p_requested_by: admin.user.id,
      p_stripe_refundable_max: refundableRentalCents / 100,
    });
  if (reservationError) {
    const { data: duplicate } = await adminClient!
      .from("rental_payment_refunds")
      .select("*")
      .eq("id", payload.refundRequestId)
      .maybeSingle();
    if (duplicate) {
      return {
        refundRequestId: duplicate.id,
        refundId: duplicate.stripe_refund_id,
        amount: cents(Number(duplicate.amount || 0)),
        status: duplicate.status,
        duplicate: true,
      };
    }
    throw reservationError;
  }
  const reservedRefund = Array.isArray(reservation) ? reservation[0] : reservation;
  if (!reservedRefund) throw new Error("The refund reservation could not be confirmed.");
  if (reservedRefund.stripe_refund_id || !["processing", "pending"].includes(String(reservedRefund.status || ""))) {
    return {
      refundRequestId: reservedRefund.id,
      refundId: reservedRefund.stripe_refund_id,
      amount: cents(Number(reservedRefund.amount || 0)),
      status: reservedRefund.status,
      duplicate: true,
    };
  }

  try {
    const refund = await stripe!.refunds.create({
      payment_intent: refundPayment.stripe_payment_intent_id,
      amount: amountCents,
      metadata: {
        refund_type: "rental_payment",
        charge_id: payload.chargeId || "",
        refund_request_id: payload.refundRequestId,
        rental_id: rental.id,
        admin_user_id: admin.user.id,
      },
    }, { idempotencyKey: `rental-payment-refund-${payload.refundRequestId}` });
    const status = normalizedRefundStatus(refund.status);
    const { error: updateError } = await adminClient!
      .from("rental_payment_refunds")
      .update({
        stripe_refund_id: refund.id,
        status,
        failure_reason: refund.failure_reason || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", payload.refundRequestId);
    if (updateError) throw updateError;

    await Promise.all([
      adminClient!.from("admin_audit_logs").insert({
        actor_user_id: admin.user.id,
        actor_email: admin.profile.email || admin.user.email,
        actor_role: "admin",
        action: "rental_payment.refund_requested",
        entity_type: "rental_payment",
        entity_id: rental.id,
        metadata: {
          refund_request_id: payload.refundRequestId,
          stripe_refund_id: refund.id,
          amount: amountCents / 100,
          reason,
          protected_deposit: protectedDepositCents / 100,
        },
      }),
      adminClient!.from("rental_audit_events").insert({
        rental_id: rental.id,
        user_id: rental.user_id,
        actor_id: admin.user.id,
        event_type: "admin_rental_payment_refund_requested",
        event_payload: {
          refund_request_id: payload.refundRequestId,
          stripe_refund_id: refund.id,
          amount: amountCents / 100,
          reason,
        },
      }),
    ]);
    return {
      refundRequestId: payload.refundRequestId,
      refundId: refund.id,
      amount: amountCents,
      status,
      refundableRentalAmountRemaining: (refundableRentalCents - amountCents) / 100,
    };
  } catch (refundError) {
    const message = refundError instanceof Error ? refundError.message : "Stripe refund failed.";
    await adminClient!
      .from("rental_payment_refunds")
      .update({
        status: refundError instanceof Stripe.errors.StripeInvalidRequestError ? "failed" : "processing",
        failure_reason: message.slice(0, 1000), updated_at: new Date().toISOString(),
      })
      .eq("id", payload.refundRequestId)
      .is("stripe_refund_id", null);
    throw refundError;
  }
}

async function syncPendingDepositRefunds() {
  const { data: allocations, error } = await adminClient!
    .from("rental_deposit_allocations")
    .select("id, holder_rental_id, refund_id, amount_held")
    .eq("status", "release_pending")
    .not("refund_id", "is", null)
    .limit(100);
  if (error) throw error;
  const results = [];
  for (const allocation of allocations || []) {
    try {
      const refund = await stripe!.refunds.retrieve(allocation.refund_id);
      await updateAllocationRefundState(allocation.holder_rental_id, allocation.id, refund, cents(Number(allocation.amount_held || 0)));
      results.push({ rentalId: allocation.holder_rental_id, status: refund.status });
    } catch (syncError) {
      results.push({ rentalId: allocation.holder_rental_id, status: "sync_failed", error: syncError instanceof Error ? syncError.message : "Unknown error" });
    }
  }
  return results;
}

async function releaseDueSecurityDeposits() {
  const pending = await syncPendingDepositRefunds();
  const { data: rentals, error } = await adminClient!
    .from("rentals")
    .select("id")
    .in("deposit_status", ["held", "adjustment_refund_due"])
    .lte("deposit_release_due_at", new Date().toISOString())
    .not("deposit_release_due_at", "is", null)
    .limit(100);
  if (error) throw error;
  const released = [];
  for (const rental of rentals || []) {
    try {
      released.push(await releaseSecurityDeposit(rental.id, "automatic"));
    } catch (releaseError) {
      released.push({ rentalId: rental.id, status: "failed", error: releaseError instanceof Error ? releaseError.message : "Unknown error" });
    }
  }
  return { pending, released };
}

// A reserved allocation is the authoritative collection for this rental until paid or cancelled.
async function missingBookingSteps(rentalId:string):Promise<string[]> {
  const {data,error}=await adminClient!.rpc('booking_payment_checklist',{p_rental_id:rentalId});
  if(error || !Array.isArray(data)) throw new HttpError('Unable to verify the booking steps. Please refresh.',409);
  return data;
}

// Payment and pickup have different prerequisites. Unknown checklist entries
// remain blocking until explicitly classified.
function clientPaymentBlockers(steps:string[]) {
  return steps.filter(step=>!['driver license','insurance','signed agreement'].includes(step));
}

async function requireBookingSteps(rentalId:string) {
  const missing=await missingBookingSteps(rentalId);
  if(missing.length) throw new HttpError('Complete these booking steps first: '+missing.join(', ')+'.',409);
}

async function resumeAllocatedCheckout(rentalId: string, expectedId?:string) {
  const {data:r,error}=await adminClient!.from('external_payment_receipts').select('id,funding_kind,rental_amount_cents,stripe_checkout_session_id,stripe_payment_intent_id,request')
    .eq('rental_id',rentalId).eq('status','pending').maybeSingle();
  if(error)throw error;
  if(!r)return null;
  if(r.request?.balanceItems)throw new HttpError("Resume the open payment in Billing.",409);
  if(expectedId && expectedId!==r.id) throw new HttpError('This payment link has changed. Reopen your current booking.',409);
  if(r.rental_amount_cents>0 && r.request?.origin!=='admin_checkout') {
    const blockers=clientPaymentBlockers(await missingBookingSteps(rentalId));
    if(blockers.length)throw new HttpError('Complete '+blockers.join(', ')+' first.',409);
  }
  if(r.funding_kind!=='stripe')throw new HttpError('An external payment is being recorded. Please wait for staff to finish it.',409);
  if(!r.stripe_checkout_session_id)throw new HttpError('Staff are processing a card payment. Please wait for confirmation before paying again.',409);
  const session=await stripe!.checkout.sessions.retrieve(r.stripe_checkout_session_id);
  if(session.payment_status==='paid'){
    const pi=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||'';
    await confirmAllocatedStripe(r.id,session.id,pi,session.amount_total||0,session.currency||'');
    throw new HttpError('Your payment was received. Refresh to see the updated balance.',409);
  }
  if(session.status==='expired'){
    const pi=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||null;
    if(pi)await closeTollCollectionPaths(stripe,[{stripe_payment_intent_id:pi}]);
    const {error}=await adminClient!.rpc('service_confirm_allocated_stripe',{p_id:r.id,p_session:session.id,p_intent:r.stripe_payment_intent_id,p_amount:0,p_currency:'usd',p_cancel:true});
    if(error)throw error;return null;
  }
  if(session.ui_mode==='custom' && session.status==='open')return {url:accountLink(session),sessionId:session.id};
  if(!session.url)throw new HttpError('Stripe is processing this payment. Check again shortly.',409);
  if(r.request?.origin==='admin_checkout' && /^https:\/\/checkout\.stripe\.com\//i.test(session.url)) {
    return {url:session.url,sessionId:session.id,hostedCheckout:true};
  }
  return {url:session.url,sessionId:session.id};
}

const bookingCheckoutFields = "id, booking_source, source_pending_booking_id, user_id, vehicle_id, merchant_id, status, payment_status, rental_total, pre_discount_rental_total, discount_code, discount_amount, manual_discount_amount, manual_discount_type, manual_discount_value, service_fee_total, tax_amount, security_deposit, agreement_signed, checkout_expires_at, payment_due_at, stripe_checkout_session_id, vehicles(name, security_deposit)";

async function loadBookingForCheckout(rentalId:string) {
  return await adminClient!.from("rentals").select(bookingCheckoutFields).eq("id", rentalId).single();
}
type BookingRental = NonNullable<Awaited<ReturnType<typeof loadBookingForCheckout>>["data"]>;

function bookingAmount(rental:BookingRental) {
  return cents(Number(rental.rental_total || 0) + Number(rental.service_fee_total || 0) +
    Number(rental.tax_amount || 0) + Number(rental.security_deposit || 0));
}

function bookingDiscount(rental: BookingRental) {
  return {code: rental.discount_code || "", cents: rental.discount_code ? cents(Number(rental.discount_amount || 0)) : 0};
}

function stripeDiscountMatches(session: Stripe.Checkout.Session, discount: {code:string; cents:number}) {
  return (session.metadata?.discount_code || "") === discount.code &&
    (session.total_details?.amount_discount || 0) === discount.cents;
}

async function createBookingSession(params: Stripe.Checkout.SessionCreateParams, rental: BookingRental, key: string) {
  const discount = bookingDiscount(rental);
  if (discount.cents > 0) {
    const id = params.discounts![0].coupon!;
    const coupon = await stripe!.coupons.retrieve(id).catch(async error => {
      if (error.code !== "resource_missing") throw error;
      return await stripe!.coupons.create({
        id, name:discount.code, amount_off:discount.cents, currency:"usd", duration:"once",
      }, {idempotencyKey:id});
    });
    if (coupon.amount_off !== discount.cents || coupon.currency !== "usd" || !coupon.valid) {
      throw new Error("Stripe could not verify the reservation discount.");
    }
  }
  const session = await stripe!.checkout.sessions.create(params,{idempotencyKey:key});
  if (session.amount_total !== bookingAmount(rental) || !stripeDiscountMatches(session,discount)) {
    await stripe!.checkout.sessions.expire(session.id);
    throw new Error("Stripe could not confirm the reservation total. Please retry.");
  }
  return session;
}

function bookingCheckoutParams(rental:BookingRental, renterEmail:string | undefined, amountCents:number,
  successUrl:string, cancelUrl:string, inline:boolean): Stripe.Checkout.SessionCreateParams {
  const vehicle = Array.isArray(rental.vehicles) ? rental.vehicles[0] : rental.vehicles;
  const securityDeposit = Number(rental.security_deposit || 0);
  const discount = bookingDiscount(rental);
  if (inline) {
    // Identity redirects discard transient URL parameters. Use the same payment return on both visits.
    const canonical = new URL(successUrl);
    canonical.search = "";
    canonical.hash = "";
    canonical.searchParams.set("preview","1");
    if (rental.source_pending_booking_id) {
      canonical.searchParams.set("source","cars2");
      canonical.searchParams.set("booking",rental.source_pending_booking_id);
    } else {
      canonical.searchParams.set("resumeRental",rental.id);
    }
    canonical.searchParams.set("payment","stripe_success");
    successUrl = canonical.toString() + "&session_id={CHECKOUT_SESSION_ID}";
  }
  const metadata = {
    target_type: "rental",
    rental_id: rental.id,
    user_id: rental.user_id,
    discount_code: rental.discount_code || "",
    discount_amount: String(Number(rental.discount_amount || 0)),
    manual_discount_amount: String(Number(rental.manual_discount_amount || 0)),
    manual_discount_type: rental.manual_discount_type || "",
    manual_discount_value: String(Number(rental.manual_discount_value || 0)),
  };

  return {
    mode: "payment",
    customer_creation: "always",
    ...(inline ? {
      ui_mode: "custom" as const, return_url: successUrl, payment_method_types: ["card" as const, "link" as const, "klarna" as const],
      payment_method_options: {card:{setup_future_usage:"off_session" as const}},
      customer_email: renterEmail || undefined,
    } : { success_url: successUrl, cancel_url: cancelUrl }),
    client_reference_id: rental.id,
    ...(discount.cents > 0 ? {discounts:[{coupon:`rentmect-${discount.code}-usd-${discount.cents}`}]} : {}),
    metadata,
    payment_intent_data: {
      metadata,
      ...(inline ? {} : {setup_future_usage: "off_session" as const}),
      description: `Rent Me CT rental ${rental.id}`,
    },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: amountCents + discount.cents,
        product_data: {
          name: `Rent Me CT - ${vehicle?.name || "Vehicle rental"}`,
          description: rental.discount_code || Number(rental.manual_discount_amount || 0) > 0
            ? `Rental with reservation savings${securityDeposit > 0 ? ", CT tax, and refundable security deposit" : " and CT tax; security deposit waived"}: ${moneyDescription(amountCents)}`
            : `Rental, CT tax, and refundable security deposit: ${moneyDescription(amountCents)}`,
        },
      },
    }],
  };
}

async function bookingFingerprint(params: Stripe.Checkout.SessionCreateParams, rental:BookingRental) {
  const snapshot = JSON.stringify([params, rental.payment_due_at, rental.checkout_expires_at]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
}

async function prepareBookingDuringIdentity(req:Request, payload:CheckoutPayload, user:{id:string;email?:string}) {
  if (!payload.rentalId) return;
  const {data:rental,error} = await loadBookingForCheckout(payload.rentalId);
  if (error || !rental || rental.user_id !== user.id ||
      rental.merchant_id || rental.vehicle_id === BOOKING_FLOW_TEST_VEHICLE_ID || rental.stripe_checkout_session_id ||
      !["pending","documents_needed","document_review","approved"].includes(rental.status) ||
      !["pending","unpaid","not_due"].includes(rental.payment_status || "pending")) return;
  const deadline = Date.parse(rental.payment_due_at || rental.checkout_expires_at || "");
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return;
  const amount = bookingAmount(rental);
  if (amount < 50) return;
  const {successUrl,cancelUrl} = checkoutUrls(req,{successUrl:payload.returnUrl});
  const params = bookingCheckoutParams(rental,user.email,amount,successUrl,cancelUrl,true);
  const fingerprint = await bookingFingerprint(params,rental);
  const draft = await createBookingSession(params,rental,`booking-id-review-${fingerprint}`);
  const {error:saveError} = await adminClient!.from("booking_payment_preparations").upsert({
    rental_id:rental.id, fingerprint, session_id:draft.id,
    expires_at:new Date(Math.min(draft.expires_at*1000,deadline)).toISOString(),
  });
  if (saveError) throw saveError;
}

async function createRentalCheckout(req: Request, payload: CheckoutPayload, userId: string, adminAssisted = false, renterEmail?: string) {
  if (!adminClient) throw new Error("Payment service is not configured.");
  assertPaymentCreationEnabled();
  if (!payload.rentalId) throw new Error("Rental id is required.");


  const {data:initialRental,error} = await loadBookingForCheckout(payload.rentalId);
  if (error || !initialRental) throw new Error(error?.message || "Rental not found.");
  let rental = initialRental;
  if (rental.user_id !== userId) throw new Error("This rental does not belong to the signed-in customer.");
  if (String(rental.payment_status || "").toLowerCase() === "paid") {
    throw new Error("This rental is already paid.");
  }
  if (String(rental.status || "").toLowerCase() === "cancelled") {
    throw new Error("Cancelled rentals cannot be paid.");
  }
  const allocatedCheckout=await resumeAllocatedCheckout(rental.id,payload.bookingRequestId);
  if(allocatedCheckout)return allocatedCheckout;
  const missing=await missingBookingSteps(rental.id);
  const blockers=adminAssisted || rental.merchant_id ? missing : clientPaymentBlockers(missing);
  if(blockers.length) throw new HttpError('Complete these booking steps first: '+blockers.join(', ')+'.',409);
  if(!adminAssisted && payload.bookingRequestId) {
    const {data:offer,error}=await adminClient.from('booking_payment_requests')
      .select('id,request').eq('id',payload.bookingRequestId).eq('rental_id',rental.id).eq('user_id',userId).maybeSingle();
    if(error || !offer) throw new HttpError('This payment request changed or expired. Check your payment status before continuing.',409);
    if(!rental.merchant_id) await requireMatchingStoredIdentity(userId, rental);
    const {data:prepared,error:prepareError}=await adminClient.rpc('prepare_booking_payment_request',
      {p_id:offer.id,p_rental_id:rental.id,p_user_id:userId,p_request:offer.request});
    if(prepareError || prepared?.status!=='pending') throw new HttpError('This payment request has changed. Contact Rent Me CT for an updated link.',409);
    await closeTollCollectionPaths(stripe,prepared.charges);
    const session=await createAllocatedSession(req,payload,rental,offer.id,offer.request,payload.presentation==='inline');
    const {error:bindError}=await adminClient.rpc('service_bind_allocated_stripe',
      {p_id:offer.id,p_session:session.id,p_intent:null,p_url:session.url});
    if(bindError) {await stripe!.checkout.sessions.expire(session.id);throw bindError;}
    if(session.ui_mode==='custom') return inlineAccountSession(session);
    return {url:session.url,sessionId:session.id};
  }
  if (["partially_paid", "partial"].includes(String(rental.payment_status || "").toLowerCase())) {
    if (!rental.agreement_signed) {
      throw new Error("Sign the revised rental agreement before paying the remaining balance.");
    }
    const { data: balanceCharge, error: balanceError } = await adminClient!
      .from("rental_charge_items")
      .select("id")
      .eq("rental_id", rental.id)
      .eq("charge_type", "rental_amendment")
      .in("status", ["pending", "checkout_open", "failed"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (balanceError) throw balanceError;
    if (!balanceCharge?.id) {
      throw new Error("The remaining rental balance is still being recalculated. Refresh and try again.");
    }
    return await createRentalChargeCheckout(
      req,
      { ...payload, targetType: "charge", chargeId: balanceCharge.id },
      userId, renterEmail,
    );
  }
  const activeAdminInstallment = await findActiveAdminInstallment(rental.id);
  if (activeAdminInstallment?.id) {
    throw new Error("An administrator-started Stripe installment is already open for this rental. Complete or cancel that checkout before starting another payment.");
  }
  if (
    (rental.payment_due_at || rental.checkout_expires_at) &&
    new Date(rental.payment_due_at || rental.checkout_expires_at).getTime() <= Date.now()
  ) {
    throw new Error("This reservation's payment deadline has expired. Please start a new booking or contact Rent Me CT.");
  }
  if (rental.vehicle_id === BOOKING_FLOW_TEST_VEHICLE_ID && !stripeSecretKey.startsWith("sk_test_")) {
    throw new Error("Booking Flow Test Vehicle checkout is restricted to Stripe test mode.");
  }

  const { data: renterProfile, error: profileError } = await adminClient
    .from("profiles")
    .select("date_of_birth, phone_verified, identity_verification_status")
    .eq("id", userId)
    .single();
  if (profileError || !renterProfile?.date_of_birth) {
    throw new Error("Add a valid date of birth to your profile before payment.");
  }
  if (!adminAssisted && !renterProfile.phone_verified) {
    throw new Error("Verify your phone number before payment.");
  }
  // Staff-priced manual bookings keep their agreed amount, as in admin checkout.
  if (!adminAssisted && await requireMatchingStoredIdentity(userId, rental) === "stripe") {
    const { error: pricingError } = await adminClient.rpc("reprice_unpaid_rental_for_verified_dob", {
      p_rental_id: rental.id,
      p_user_id: userId,
    });
    if (pricingError) {
      throw new Error(`Verified age pricing could not be refreshed: ${pricingError.message}`);
    }
    const { data: refreshedRental, error: refreshError } = await adminClient
      .from("rentals")
      .select(bookingCheckoutFields)
      .eq("id", rental.id)
      .single();
    if (refreshError || !refreshedRental) {
      throw new Error(refreshError?.message || "The verified rental price could not be loaded.");
    }
    rental = refreshedRental;
  }
  if (!adminAssisted && payload.combinedBookingCents !== undefined) {
    const expected = payload.combinedBookingCents;
    if (!Number.isSafeInteger(expected) || expected < 50 || payload.presentation !== "inline" || rental.merchant_id) {
      throw new HttpError("Refresh your reservation to review the current balance.",409);
    }
    const {data:reserved,error:reserveError}=await adminClient.rpc("service_prepare_customer_booking",{
      p_rental_id:rental.id,p_user_id:userId,p_expected_cents:expected,
    });
    if (reserveError || !reserved?.receiptId || reserved.status!=="pending") {
      throw new HttpError("Your balance or payment status changed. Refresh your reservation before paying.",409);
    }
    const id=reserved.receiptId;
    let session: Stripe.Checkout.Session | undefined;
    try {
      // Retire the old rental-only link and every charge link before exposing
      // the combined session. A completed or processing payment stops checkout.
      await closeTollCollectionPaths(stripe,reserved.charges);
      session=await createAllocatedSession(req,payload,rental,id,reserved.request,true);
      if (session.amount_total!==expected || session.currency!=="usd") throw new Error("The payment amount changed.");
      const inline=inlineAccountSession(session);
      const {error:bindError}=await adminClient.rpc("service_bind_allocated_stripe",{
        p_id:id,p_session:session.id,p_intent:null,p_url:null,
      });
      if (bindError) throw bindError;
      return inline;
    } catch (error) {
      // Never hand out a secret before binding. A failed cancellation leaves
      // the reservation guarded for reconciliation instead of allowing replay.
      if (session) await stripe!.checkout.sessions.expire(session.id);
      const {error:cancelError}=await adminClient.rpc("service_confirm_allocated_stripe",{
        p_id:id,p_session:null,p_intent:null,p_amount:0,p_currency:"usd",p_cancel:true,
      });
      if (cancelError) throw new HttpError("Check payment status before continuing.",409);
      throw error;
    }
  }
  const amountCents = bookingAmount(rental);
  if (amountCents === 0) {
    const { data: completedRental, error: compError } = await adminClient.rpc(
      "complete_discount_comped_rental",
      { p_rental_id: rental.id, p_user_id: userId },
    );
    if (compError || !completedRental) {
      throw new Error(compError?.message || "The no-charge discount checkout could not be completed.");
    }
    return {
      completed: true,
      noPaymentRequired: true,
      rentalId: completedRental.id,
      paymentStatus: completedRental.payment_status,
    };
  }
  if (amountCents < 50) throw new Error("Payment amount is too small for Stripe Checkout.");
  const inline = !adminAssisted && payload.presentation === "inline";
  const publishableKey = Deno.env.get("STRIPE_PUBLISHABLE_KEY") || "";
  if (inline && !publishableKey.startsWith(stripeSecretKey.includes("_live_") ? "pk_live_" : "pk_test_")) {
    throw new Error("Rental card checkout is not configured for this environment.");
  }
  const { successUrl, cancelUrl } = checkoutUrls(req, payload);
  const priorRentalCheckout = await reusableCheckout(
    rental.stripe_checkout_session_id, "rental", rental.id, amountCents, inline, bookingDiscount(rental),
  );
  if (inline && priorRentalCheckout.clientSecret) {
    return { clientSecret: priorRentalCheckout.clientSecret, sessionId: priorRentalCheckout.sessionId, publishableKey, amountCents };
  }
  if (priorRentalCheckout.url) return { url: priorRentalCheckout.url, sessionId: priorRentalCheckout.sessionId };

  const { data: initialCheckoutToken, error: reservationError } = await adminClient.rpc("service_reserve_booking_checkout", {
    p_expected_session_id: rental.stripe_checkout_session_id,
    p_rental_id: rental.id, p_user_id: userId, p_amount_cents: amountCents, p_token: crypto.randomUUID(),
  });
  if (reservationError || !initialCheckoutToken) throw new Error(reservationError?.message || "Checkout reservation failed.");
  const params = bookingCheckoutParams(rental, renterEmail, amountCents, successUrl, cancelUrl, inline);
  let prepared: Stripe.Checkout.Session | null = null;
  if (inline && !rental.stripe_checkout_session_id) {
    const fingerprint = await bookingFingerprint(params, rental);
    const {data: draft} = await adminClient.from("booking_payment_preparations")
      .select("session_id").eq("rental_id",rental.id).eq("fingerprint",fingerprint)
      .gt("expires_at",new Date().toISOString()).maybeSingle();
    if (draft) {
      try {
        const candidate = await stripe!.checkout.sessions.retrieve(draft.session_id);
        if (candidate.status === "open" && candidate.payment_status === "unpaid" &&
            candidate.client_reference_id === rental.id && candidate.amount_total === amountCents && stripeDiscountMatches(candidate,bookingDiscount(rental)) && candidate.client_secret) {
          prepared = candidate;
        }
      } catch (error) {
        if ((error as {code?:string}).code !== "resource_missing") throw error;
      }
    }
  }
  const session = prepared || await createBookingSession(params, rental, `rental-checkout-${initialCheckoutToken}`);

  const { error: attachError } = await adminClient.rpc("service_attach_initial_checkout", {
    p_rental_id: rental.id, p_token: initialCheckoutToken, p_session_id: session.id,
  });
  if (attachError) throw new Error(attachError.message);


  if (inline) return { clientSecret: session.client_secret, sessionId: session.id, amountCents, publishableKey };
  return { url: session.url, sessionId: session.id };
}

// An admin payment link is another way to collect the same invoice balance.
// Hand the customer the existing verified session; never create a competing one.
async function resumeAdminInstallmentCheckout(
  installment: { id: string; total_amount: number; stripe_checkout_session_id?: string | null },
  rentalId: string,
  userId: string,
) {
  const { data: rental, error: rentalError } = await adminClient!
    .from("rentals")
    .select("id, user_id, status, agreement_signed")
    .eq("id", rentalId)
    .single();
  if (rentalError || !rental) throw new Error(rentalError?.message || "Rental not found.");
  if (rental.user_id !== userId) throw new Error("This rental does not belong to the signed-in customer.");
  if (rental.status === "cancelled") throw new Error("Cancelled rentals cannot be paid.");
  if (!rental.agreement_signed) throw new Error("Sign the revised rental agreement before paying the remaining balance.");

  const sessionId = String(installment.stripe_checkout_session_id || "");
  if (!sessionId.startsWith("cs_")) {
    throw new HttpError("Your payment checkout is still being prepared. Please try again in a moment.", 409);
  }
  const { data: settlement, error: settlementError } = await adminClient!.rpc(
    "sync_rental_remaining_balance", { p_rental_id: rentalId },
  );
  if (settlementError || !settlement) throw new Error(settlementError?.message || "The remaining balance could not be checked.");
  const amountCents = cents(Number(installment.total_amount || 0));
  const balanceDueCents = cents(Number(settlement.balance_due || 0));
  if (amountCents < 50 || amountCents > balanceDueCents) {
    throw new HttpError("This payment link no longer matches your remaining balance. Contact Rent Me CT to refresh it.", 409);
  }
  const checkout = await stripe!.checkout.sessions.retrieve(sessionId);
  if (checkout.status === "complete" || checkout.payment_status === "paid") {
    throw new HttpError("Your payment was received and is being confirmed. Refresh in a moment.", 409);
  }
  if (checkout.status !== "open" || (!checkout.url && checkout.ui_mode !== "custom")) {
    throw new HttpError("Your payment link has closed. Refresh and try again.", 409);
  }
  if (checkout.mode !== "payment" || checkout.currency !== "usd"
    || checkout.amount_total !== amountCents
    || checkout.metadata?.target_type !== "charge"
    || checkout.metadata?.charge_id !== installment.id
    || checkout.metadata?.rental_id !== rentalId
    || checkout.metadata?.user_id !== userId) {
    throw new HttpError("This payment link could not be verified. Contact Rent Me CT to refresh it.", 409);
  }
  return {
    url: checkout.url || accountLink(checkout),
    sessionId: checkout.id,
    targetType: "charge",
    targetId: installment.id,
    rentalId,
    installment: amountCents < balanceDueCents,
    installmentAmount: amountCents / 100,
    balanceBeforePayment: balanceDueCents / 100,
    balanceAfterPayment: (balanceDueCents - amountCents) / 100,
    reused: true,
  };
}

async function createRentalChargeCheckout(req: Request, payload: CheckoutPayload, userId: string, email?: string) {
  const inline = payload.presentation === "inline";
  assertPaymentCreationEnabled();
  if (!payload.chargeId) throw new Error("Rental charge id is required.");
  const { data: charge, error } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id, user_id, name, charge_type, source_type, description, total_amount, allocation_managed, allocated_payment_cents, allocated_deposit_cents, allocated_waiver_cents, included_in_initial_payment, status, stripe_payment_intent_id, admin_charge_attempted_at, stripe_checkout_session_id, external_toll_receipt_id, checkout_creation_token")
    .eq("id", payload.chargeId)
    .single();
  if (error || !charge) throw new Error(error?.message || "Rental charge not found.");
  if (charge.user_id !== userId) throw new Error("This charge does not belong to the signed-in customer.");
  if (['rental_installment','rental_amendment'].includes(charge.charge_type)) await requireBookingSteps(charge.rental_id);
  const allocatedCheckout=await resumeAllocatedCheckout(charge.rental_id);if(allocatedCheckout)return allocatedCheckout;
  if (charge.included_in_initial_payment) throw new Error("This fee is included in the original booking payment.");
  if (charge.status === "paid") throw new Error("This charge is already paid.");
  if (charge.status === "waived") throw new Error("This charge was waived.");
  if (charge.charge_type !== "rental_installment") {
    const activeAdminInstallment = await findActiveAdminInstallment(charge.rental_id);
    if (activeAdminInstallment?.id) {
      if (charge.charge_type === "rental_amendment") {
        return await resumeAdminInstallmentCheckout(activeAdminInstallment, charge.rental_id, userId);
      }
      throw new Error("An administrator-started Stripe installment is already open for this rental. Complete or cancel that checkout before paying another balance.");
    }
  }
  const amountCents = chargeCollectionCents(charge);
  if (amountCents < 50) throw new Error("Charge amount is too small for Stripe Checkout.");
  if (charge.external_toll_receipt_id) throw new Error("This toll belongs to an external payment receipt. Resume or cancel that recording first.");
  if (charge.admin_charge_attempted_at && !charge.stripe_payment_intent_id) throw new Error("A saved-card payment is starting. Resume it before opening checkout.");
  if (charge.stripe_payment_intent_id) {
    let postedIntent = false;
    if (charge.allocation_managed) {
      const { data, error } = await adminClient!.from("external_payment_receipts").select("id")
        .eq("stripe_payment_intent_id", charge.stripe_payment_intent_id).eq("status", "posted").maybeSingle();
      if (error) throw error;
      postedIntent = Boolean(data);
    }
    if (!postedIntent) await closeTollCollectionPaths(stripe!, [{ stripe_payment_intent_id: charge.stripe_payment_intent_id }]);
  }
  let priorSessionId = charge.stripe_checkout_session_id;
  if (charge.allocation_managed && priorSessionId) {
    const { data: posted, error: receiptError } = await adminClient!.from("external_payment_receipts")
      .select("id").eq("stripe_checkout_session_id", priorSessionId).eq("status", "posted").maybeSingle();
    if (receiptError) throw receiptError;
    if (posted) priorSessionId = null; // Prior Stripe funds remain posted after an external portion was refunded.
  }
  const priorChargeCheckout = await reusableCheckout(
    priorSessionId,
    "charge",
    charge.id,
    amountCents,
  );
  if (priorChargeCheckout.url) {
    return {
      url: priorChargeCheckout.url,
      sessionId: priorChargeCheckout.sessionId,
      targetType: "charge",
      targetId: charge.id,
      rentalId: charge.rental_id,
    };
  }
  const { successUrl, cancelUrl } = checkoutUrls(req, payload);
  const metadata = {
    target_type: "charge",
    charge_id: charge.id,
    rental_id: charge.rental_id,
    user_id: userId,
  };
  let chargeCheckoutToken: string | null = null;
  { // Reserve every charge type before contacting Stripe, including rent and manual fees.
    chargeCheckoutToken = charge.checkout_creation_token || crypto.randomUUID();
    if (!charge.checkout_creation_token) {
      const { data: claimed, error: claimError } = await adminClient!.from("rental_charge_items")
        .update({ checkout_creation_token: chargeCheckoutToken })
        .eq("id", charge.id).eq("total_amount", charge.total_amount).eq("allocated_payment_cents", charge.allocated_payment_cents).eq("allocated_deposit_cents", charge.allocated_deposit_cents).eq("allocated_waiver_cents", charge.allocated_waiver_cents).is("checkout_creation_token", null)
        .in("status", ["pending", "failed", "checkout_open"]).select("id").maybeSingle();
      if (claimError) throw claimError;
      if (!claimed) throw new Error("Another collection started. Refresh before creating a payment link.");
    }
  }
  const session = await stripe!.checkout.sessions.create({
    mode: "payment",
    customer_creation: "always",
    ...(inline ? accountPresentation(email,successUrl) : {success_url:successUrl,cancel_url:cancelUrl}),
    client_reference_id: charge.id,
    metadata,
    payment_intent_data: { metadata, ...(inline ? {} : {setup_future_usage:"off_session" as const}) },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: amountCents,
        product_data: {
          name: `Rent Me CT - ${charge.name}`,
          description: charge.description || "Rental payment",
        },
      },
    }],
  }, { idempotencyKey: chargeCheckoutToken ? `toll-checkout-${chargeCheckoutToken}` : priorChargeCheckout.idempotencyKey });
  const { error: updateError } = await adminClient!
    .from("rental_charge_items")
    .update({
      ...(chargeCheckoutToken ? { checkout_creation_token: null } : {}),
      status: "checkout_open",
      payment_provider: Number(charge.allocated_deposit_cents || 0) > 0 ? "deposit" : "stripe",
      stripe_checkout_session_id: session.id,
      stripe_payment_intent_id: null,
      admin_charge_attempted_at: null,
      payment_amount_cents: amountCents,
      payment_currency: "usd",
      updated_at: new Date().toISOString(),
    })
    .eq("id", charge.id);
  if (updateError) throw updateError;
  if (inline) return inlineAccountSession(session);
  return {
    url: session.url,
    sessionId: session.id,
    targetType: "charge",
    targetId: charge.id,
    rentalId: charge.rental_id,
  };
}

async function createAdminRentalChargeCheckout(req: Request, payload: CheckoutPayload) {
  await requireAdmin(req, "payment.collect");
  if (!payload.chargeId) throw new HttpError("Rental charge id is required.", 400);
  const { data: charge, error } = await adminClient!
    .from("rental_charge_items")
    .select("id, user_id")
    .eq("id", payload.chargeId)
    .single();
  if (error || !charge?.user_id) {
    throw new HttpError(error?.message || "Rental charge not found.", 404);
  }
  return await createRentalChargeCheckout(req, payload, charge.user_id);
}

async function createExtensionCheckout(req: Request, payload: CheckoutPayload, userId: string, email?: string) {
  const inline = payload.presentation === "inline";
  if (!adminClient) throw new Error("Payment service is not configured.");
  assertPaymentCreationEnabled();
  if (!payload.extensionRequestId) throw new Error("Extension request id is required.");

  const { data: request, error } = await adminClient
    .from("rental_extension_requests")
    .select("id, rental_id, user_id, request_kind, status, payment_status, payment_due_at, extension_total_amount, existing_deposit_held, replacement_deposit_required, deposit_carried_amount, deposit_increase_amount, deposit_decrease_amount, requested_return_date, requested_return_time, stripe_checkout_session_id, created_at, rentals!rental_extension_requests_rental_id_fkey(id, user_id, booking_source, merchant_id, status, agreement_signed, vehicles(name))")
    .eq("id", payload.extensionRequestId)
    .single();

  if (error || !request) throw new Error(error?.message || "Extension request not found.");
  if (request.user_id !== userId) throw new Error("This extension does not belong to the signed-in customer.");
  if (request.status !== "approved_pending_payment" || request.payment_status !== "pending") {
    throw new Error("Only approved unpaid extensions can be paid.");
  }
  if (request.payment_due_at && new Date(request.payment_due_at).getTime() <= Date.now()) {
    throw new Error("This extension payment window expired. Submit a new request.");
  }
  const agreementRental = Array.isArray(request.rentals) ? request.rentals[0] : request.rentals;
  if (agreementRental?.user_id !== userId || agreementRental.id !== request.rental_id ||
      !["active","rented","overdue"].includes(agreementRental.status)) {
    throw new Error("This rental is no longer available for extension.");
  }
  if (!agreementRental.agreement_signed) {
    throw new Error("Sign the updated rental agreement before paying this extension.");
  }
  await requireMatchingStoredIdentity(userId, agreementRental.id === request.rental_id ? agreementRental : null);

  const { data: extensionInsurance, error: insuranceError } = await adminClient.rpc(
    "rentmect_insurance_packet_complete",
    {
      p_rental_id: request.rental_id,
      p_extension_request_id: request.id,
      p_require_approved: true,
    },
  );
  if (insuranceError) throw new Error(insuranceError.message);
  if (!extensionInsurance) {
    throw new Error("The new proof of insurance for this extension must be approved before payment.");
  }
  const amountCents = cents(Number(request.extension_total_amount || 0));
  if (!Number.isSafeInteger(amountCents) || amountCents < 50) throw new Error("Invalid extension total.");
  const stored = request.stripe_checkout_session_id;
  if (stored) {
    const prior = await stripe!.checkout.sessions.retrieve(stored);
    if (prior.client_reference_id !== request.id || prior.metadata?.target_type !== "extension" ||
        prior.metadata.extension_request_id !== request.id || prior.metadata.rental_id !== request.rental_id ||
        prior.metadata.user_id !== userId || prior.currency !== "usd" || prior.amount_total !== amountCents ||
        prior.payment_status !== "unpaid" || prior.status === "complete") {
      throw new Error("Extension payment changed or is processing. Refresh before continuing.");
    }
    if (prior.status === "open" && prior.ui_mode !== "custom") {
      if (!prior.url || !/^https:\/\/checkout\.stripe\.com\/[^\s]+$/i.test(prior.url)) throw new Error("Invalid Stripe checkout link.");
      return { hostedCheckout: true, url: prior.url, sessionId: prior.id };
    }
    if (prior.status === "open" && inline) return inlineAccountSession(prior);
    // A custom session cannot supply a hosted link. Close it and check its
    // payment intent before staff can create a replacement hosted session.
    await closeTollCollectionPaths(stripe, [{stripe_checkout_session_id: stored}]);
  }

  const rental = Array.isArray(request.rentals) ? request.rentals[0] : request.rentals;
  const vehicle = Array.isArray(rental?.vehicles) ? rental.vehicles[0] : rental?.vehicles;
  const { successUrl, cancelUrl } = checkoutUrls(req, payload);
  const metadata = {
    target_type: "extension",
    extension_request_id: request.id,
    rental_id: request.rental_id,
    user_id: userId,
  };

  const session = await stripe!.checkout.sessions.create({
    mode: "payment",
    ...(inline ? accountPresentation(email,successUrl) : {success_url:successUrl,cancel_url:cancelUrl}),
    customer_creation: "always",
    client_reference_id: request.id,
    metadata,
    payment_intent_data: {
      metadata,
      ...(inline ? {} : {setup_future_usage:"off_session" as const}),
      description: `Rent Me CT extension ${request.id}`,
    },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: amountCents,
        product_data: {
          name: `Rent Me CT - ${request.request_kind === "switch_car_continuation" ? "Vehicle switch" : "Rental extension"}`,
          description: request.request_kind === "switch_car_continuation"
            ? `${vehicle?.name || "Vehicle"} through ${request.requested_return_date}; ${moneyDescription(cents(Number(request.deposit_carried_amount || 0)))} deposit carried, ${moneyDescription(cents(Number(request.deposit_increase_amount || 0)))} additional deposit`
            : `${vehicle?.name || "Vehicle"} through ${request.requested_return_date} ${request.requested_return_time || ""}`.trim(),
        },
      },
    }],
  }, { idempotencyKey: stored ? `extension-${request.id}-after-${stored}` : `extension-${request.id}-initial` });

  const { data: attached, error: attachError } = await adminClient
    .from("rental_extension_requests")
    .update({
      payment_provider: "stripe",
      stripe_checkout_session_id: session.id,
      payment_amount_cents: amountCents,
      payment_currency: "usd",
    })
    .eq("id", request.id).eq("rental_id", request.rental_id).eq("user_id", userId)
    .eq("status", "approved_pending_payment").eq("payment_status", "pending")
    .eq("extension_total_amount", request.extension_total_amount).select("id").maybeSingle();
  if (attachError || !attached) {
    await closeTollCollectionPaths(stripe, [{stripe_checkout_session_id: session.id}]);
    throw new Error(attachError?.message || "Extension changed. Refresh the rental.");
  }
  if (inline) return inlineAccountSession(session);

  return { url: session.url, sessionId: session.id };
}

type BalanceItem = {kind:"rental"|"charge"|"extension"; id:string; cents:number; label?:string};

function selectionKey(items:BalanceItem[]) {
  return items.map(i=>[i.kind,i.id,i.cents].join(":")).sort().join("|");
}

async function requireFullBalance(rentalId:string, submitted?:BalanceItem[]) {
  const {data,error}=await adminClient!.rpc("customer_balance_options",{p_rental_id:rentalId});
  const rows:BalanceItem[]=data?.items;
  if(error || !Array.isArray(rows) || !rows.length ||
     rows.reduce((sum,i)=>sum+i.cents,0)!==data.dueCents ||
     (submitted && selectionKey(rows)!==selectionKey(submitted)))
    throw new HttpError("Open Billing to review and pay the full balance.",409);
  return rows;
}

// Older customer links must cover the same balance as the portal. Staff
// requests are resolved separately against their saved allocations.
async function checkCustomerLink(payload:CheckoutPayload,userId:string) {
  const extension=payload.targetType==="extension", charge=payload.targetType==="charge";
  let rid=payload.rentalId;
  let target:BalanceItem|undefined;
  if(extension || charge) {
    const id=extension?payload.extensionRequestId:payload.chargeId;
    if(!id)throw new HttpError("Payment link unavailable.",400);
    const {data:row,error}=await adminClient!.from(extension?"rental_extension_requests":"rental_charge_items")
      .select("*").eq("id",id).eq("user_id",userId).single();
    if(error || !row)throw new HttpError("Payment link unavailable.",403);
    rid=row.rental_id;
    target=extension ? {id,kind:"extension",cents:cents(Number(row.extension_total_amount))}
      : {id:row.charge_type==="rental_amendment"?row.rental_id:id,
         kind:row.charge_type==="rental_amendment"?"rental":"charge",cents:chargeCollectionCents(row)};
  }
  if(!rid)throw new HttpError("Rental required.",400);
  const {data:rental,error}=await loadBookingForCheckout(rid);
  if(error || !rental || rental.user_id!==userId)throw new HttpError("Payment link unavailable.",403);
  if(rental.merchant_id || (!target && payload.bookingRequestId))return;
  if(!target && payload.combinedBookingCents!==undefined &&
     ["pending","documents_needed","document_review","approved","ready_for_pickup"].includes(rental.status)
     && !["partial","partially_paid"].includes(rental.payment_status))return;
  const rows=await requireFullBalance(rid,target?[target]:undefined);
  if(!target && (rows.length!==1 || rows[0].kind!=="rental"))
    throw new HttpError("Review the full balance in your account before paying.",409);
}

async function releaseBalanceReservation(id:string, session:string|null) {
  const {error}=await adminClient!.rpc("service_confirm_allocated_stripe",{
    p_id:id,p_session:session,p_intent:null,p_amount:0,p_currency:"usd",p_cancel:true,
  });
  if(error) {
    const {data}=await adminClient!.from("external_payment_receipts").select("status").eq("id",id).single();
    if(data?.status!=="cancelled") throw error;
  }
}

// Both a signed Stripe event and a browser return use the same provider proof.
// One database transaction posts the selected rows and activates the trip change.
async function confirmBalanceSession(session:Stripe.Checkout.Session) {
  const meta=session.metadata!;
  const intent=typeof session.payment_intent==="object" ? session.payment_intent : null;
  const charge=intent && typeof intent.latest_charge==="object" ? intent.latest_charge : null;
  if(!intent || !charge || session.payment_status!=="paid" || session.status!=="complete" ||
      intent.status!=="succeeded" || session.currency!=="usd" || intent.amount_received!==session.amount_total ||
      session.client_reference_id!==meta.receipt_id) throw new HttpError("Payment is still being verified. Do not pay again.",409);
  const {data,error}=await adminClient!.rpc("service_confirm_customer_balance",{
    p_id:meta.receipt_id,p_session:session.id,p_intent:intent.id,p_amount:session.amount_total,
    p_currency:session.currency,p_customer:typeof session.customer==="string"?session.customer:session.customer?.id||null,
    p_paid_at:new Date(charge.created*1000).toISOString(),
  });
  if(error?.message?.includes("Extension payment window closed") && meta.extension_id){
    // No component posted. Return the entire capture once, including any extras.
    const refund=await stripe!.refunds.create({payment_intent:intent.id,metadata:{
      refund_type:"expired_extension",extension_request_id:meta.extension_id,checkout_session_id:session.id,
    }},{idempotencyKey:"expired-extension-checkout-"+session.id});
    await releaseBalanceReservation(meta.receipt_id,session.id);
    await recordRefundLedger({refund,rentalId:meta.rental_id,paymentIntentId:intent.id,
      sourceType:"expired_extension",extensionRequestId:meta.extension_id,reason:"Combined checkout completed after the extension deadline."});
    return {expired:true};
  }
  if(error)throw error;
  return {expired:false,data};
}

async function createCustomerBalance(req:Request,payload:CheckoutPayload,user:{id:string;email?:string}) {
  assertPaymentCreationEnabled();
  const rid=payload.rentalId, items=payload.balanceItems;
  if(!rid || !Array.isArray(items) || !items.length || items.length>502 ||
     items.some(i=>!i || !["rental","charge","extension"].includes(i.kind) || !uuidOrNull(i.id) ||
       !Number.isSafeInteger(i.cents) || i.cents<=0) || new Set(items.map(i=>i.id)).size!==items.length)
    throw new HttpError("Review your full balance.",400);
  const {data:rental,error}=await loadBookingForCheckout(rid);
  if(error || !rental || rental.user_id!==user.id || rental.merchant_id)throw new HttpError("Balance unavailable.",403);
  await requireFullBalance(rid,items);
  const extension=items.find(i=>i.kind==="extension");
  const expected=items.reduce((sum,i)=>sum+i.cents,0);
  if(expected<50)throw new HttpError("Select at least $0.50.",400);
  if(extension)await requireMatchingStoredIdentity(user.id,rental);
  const {data:pending,error:readError}=await adminClient!.from("external_payment_receipts")
    .select("id,actor_id,request,stripe_checkout_session_id").eq("rental_id",rid).eq("status","pending").maybeSingle();
  if(readError)throw readError;
  if(pending){
    if(pending.actor_id!==user.id || !pending.request.balanceItems || !pending.stripe_checkout_session_id)
      throw new HttpError("Another payment is in progress. Check your balance before paying.",409);
    const prior=await stripe!.checkout.sessions.retrieve(pending.stripe_checkout_session_id);
    if(prior.metadata?.receipt_id!==pending.id || prior.metadata?.user_id!==user.id || prior.metadata?.target_type!=="customer_balance")
      throw new HttpError("This checkout changed. Refresh your balance.",409);
    if(prior.status==="complete" || prior.payment_status!=="unpaid")throw new HttpError("Payment is processing. Refresh your balance.",409);
    if(prior.status==="open" && selectionKey(pending.request.balanceItems)===selectionKey(items)
        && prior.amount_total===expected && (!prior.metadata.deadline || Date.parse(prior.metadata.deadline)>Date.now()))
      return inlineAccountSession(prior);
    await closeTollCollectionPaths(stripe,[{stripe_checkout_session_id:prior.id}]);
    await releaseBalanceReservation(pending.id,prior.id);
  }
  if(extension && items.length===1) {
    const {data:x}=await adminClient!.from("rental_extension_requests").select("extension_total_amount")
      .eq("id",extension.id).eq("rental_id",rid).eq("user_id",user.id).single();
    if(!x || cents(Number(x.extension_total_amount))!==expected)throw new HttpError("Extension changed. Refresh your balance.",409);
    const result=await createExtensionCheckout(req,{...payload,extensionRequestId:extension.id,presentation:"inline"},user.id,user.email);
    return result;
  }
  const {data:reserved,error:reserveError}=await adminClient!.rpc("service_prepare_customer_balance",{
    p_rental_id:rid,p_user_id:user.id,p_items:items.map(({kind,id,cents})=>({kind,id,cents})),
  });
  if(reserveError || !reserved?.receiptId)throw new HttpError("Balance or approval changed. Refresh and review your full balance.",409);
  const id=reserved.receiptId;
  let session:Stripe.Checkout.Session|undefined;
  try {
    if(reserved.total!==expected)throw new Error("The balance changed.");
    await closeTollCollectionPaths(stripe,reserved.charges);
    const metadata={target_type:"customer_balance",receipt_id:id,rental_id:rid,user_id:user.id,
      extension_id:reserved.extensionId||"",deadline:reserved.deadline||""};
    const summary=reserved.items.map((i:BalanceItem)=>i.label).join(", ").slice(0,350);
    const expires=Math.floor(Date.now()/1000)+1860;
    session=await stripe!.checkout.sessions.create({
      mode:"payment",...accountPresentation(user.email,checkoutUrls(req,payload).successUrl),
      customer_creation:"always",client_reference_id:id,metadata,expires_at:expires,
      payment_intent_data:{metadata},line_items:[{quantity:1,price_data:{currency:"usd",unit_amount:reserved.total,
        product_data:{name:"Rent Me CT — rental balance",description:summary}}}],
    },{idempotencyKey:"balance-"+id});
    if(session.amount_total!==expected || session.currency!=="usd")throw new Error("Check the payment amount.");
    const result=inlineAccountSession(session);
    const {error:bindError}=await adminClient!.rpc("service_bind_allocated_stripe",{p_id:id,p_session:session.id,p_intent:null,p_url:null});
    if(bindError)throw bindError;
    return result;
  } catch(err) {
    if(session)await stripe!.checkout.sessions.expire(session.id);
    await releaseBalanceReservation(id,null);
    throw err;
  }
}

async function createAdminExtensionCheckout(req: Request, payload: CheckoutPayload) {
  await requireAdmin(req, "payment.collect");
  if (!payload.extensionRequestId) throw new HttpError("Extension request id is required.", 400);
  const { data: extension, error } = await adminClient!
    .from("rental_extension_requests")
    .select("id, user_id")
    .eq("id", payload.extensionRequestId)
    .single();
  if (error || !extension?.user_id) {
    throw new HttpError(error?.message || "Extension request not found.", 404);
  }
  return await createExtensionCheckout(req, payload, extension.user_id);
}

async function recordAdminSavedCardCharge(
  charge: Record<string, unknown>,
  paymentIntent: Stripe.PaymentIntent,
  admin: { user: { id: string; email?: string | null }; profile: { email?: string | null } },
) {
  const amountCents = paymentIntent.amount_received;
  const { data, error } = await adminClient!.rpc("record_stripe_rental_charge_payment", {
    p_charge_id: charge.id,
    p_checkout_session_id: `off_session:${paymentIntent.id}`,
    p_payment_intent_id: paymentIntent.id,
    p_amount_total: amountCents,
    p_currency: paymentIntent.currency || "usd",
  });
  if (error) throw error;

  await adminClient!.from("rental_audit_events").insert({
    rental_id: charge.rental_id,
    user_id: charge.user_id,
    actor_id: admin.user.id,
    event_type: "admin_saved_card_charge_succeeded",
    event_payload: {
      charge_id: charge.id,
      charge_name: charge.name,
      payment_intent_id: paymentIntent.id,
      amount_total: amountCents,
      currency: paymentIntent.currency || "usd",
      actor_email: admin.profile.email || admin.user.email || null,
    },
  });
  await adminClient!.from("admin_audit_logs").insert({
    actor_user_id: admin.user.id,
    actor_email: admin.profile.email || admin.user.email || null,
    actor_role: "admin",
    action: "rental_charge.saved_card_succeeded",
    entity_type: "rental_charge",
    entity_id: charge.id,
    metadata: {
      rental_id: charge.rental_id,
      payment_intent_id: paymentIntent.id,
      amount_total: amountCents,
    },
  });
  return data;
}

async function chargeSavedCard(req: Request, payload: CheckoutPayload) {
  if (!payload.chargeId) throw new Error("Rental charge id is required.");
  const admin = await requireAdmin(req, "charge.manage");
  assertPaymentCreationEnabled();
  const { data: charge, error: chargeError } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id, user_id, name, charge_type, total_amount, allocation_managed, allocated_payment_cents, allocated_deposit_cents, allocated_waiver_cents, included_in_initial_payment, status, stripe_customer_id, stripe_checkout_session_id, stripe_payment_intent_id, admin_charge_attempts, admin_charge_attempted_at, checkout_creation_token")
    .eq("id", payload.chargeId)
    .single();
  if (chargeError || !charge) throw new Error(chargeError?.message || "Rental charge not found.");
  if (['rental_installment','rental_amendment'].includes(charge.charge_type)) await requireBookingSteps(charge.rental_id);
  if (charge.included_in_initial_payment) throw new Error("This fee is included in the original booking payment.");
  if (charge.status === "paid") {
    return { status: "already_settled", charge, reason: "This balance is already paid." };
  }
  if (charge.status === "waived") throw new Error("A waived charge cannot be collected.");

  if (charge.checkout_creation_token || (charge.admin_charge_attempted_at && !charge.stripe_payment_intent_id)) return {status:"processing", reason:"A payment is already starting. Resume that collection first."};
  // Posted Stripe funds must not be re-applied after another funding source was refunded.
  let previouslyPosted = false;
  if (charge.allocation_managed && charge.stripe_payment_intent_id) {
    const { data: receipt, error: receiptError } = await adminClient!.from("external_payment_receipts")
      .select("id").eq("stripe_payment_intent_id", charge.stripe_payment_intent_id).eq("status", "posted").maybeSingle();
    if (receiptError) throw receiptError;
    previouslyPosted = Boolean(receipt);
  }
  // Recover safely if Stripe succeeded but the ledger write was interrupted.
  if (charge.stripe_payment_intent_id && !previouslyPosted) {
    const existingIntent = await stripe!.paymentIntents.retrieve(charge.stripe_payment_intent_id);
    if (existingIntent.status === "succeeded") {
      const recorded = await recordAdminSavedCardCharge(charge, existingIntent, admin);
      return { status: "succeeded", charge: recorded, paymentIntentId: existingIntent.id, recovered: true };
    }
    if (["processing", "requires_capture"].includes(existingIntent.status)) {
      return { status: "processing", paymentIntentId: existingIntent.id };
    }
    if (existingIntent.status !== "canceled") await stripe!.paymentIntents.cancel(existingIntent.id);
  }

  const card = await allocatedSavedCard(charge.rental_id,charge.user_id);
  if (!card) return {status:'customer_action_required',reason:'No reusable card is saved for this rental. Use a Stripe payment link.'};
  const {customer:stripeCustomerId,method:paymentMethodId} = card;

  // Close any customer Checkout session before attempting the saved card, so
  // the same charge cannot be paid through both paths.
  if (charge.stripe_checkout_session_id?.startsWith("cs_") && !previouslyPosted) {
    const checkout = await stripe!.checkout.sessions.retrieve(charge.stripe_checkout_session_id);
    if (checkout.payment_status === "paid" || checkout.status === "complete") {
      return { status: "processing", reason: "The customer Checkout payment is already being confirmed." };
    }
    if (checkout.status === "open") await stripe!.checkout.sessions.expire(checkout.id);
  }

  const currentAttempt = Number(charge.admin_charge_attempts || 0);
  const nextAttempt = currentAttempt + 1;
  const { data: claimed, error: claimError } = await adminClient!
    .from("rental_charge_items")
    .update({
      status: "checkout_open",
      admin_charge_attempts: nextAttempt,
      stripe_payment_intent_id: null,
      stripe_checkout_session_id: null,
      admin_charge_attempted_at: new Date().toISOString(),
      last_admin_charge_error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", charge.id)
    .eq("admin_charge_attempts", currentAttempt)
    .eq("total_amount", charge.total_amount)
    .eq("allocated_payment_cents", charge.allocated_payment_cents)
    .eq("allocated_deposit_cents", charge.allocated_deposit_cents)
    .eq("allocated_waiver_cents", charge.allocated_waiver_cents)
    .is("checkout_creation_token", null)
    .in("status", ["pending", "failed", "checkout_open"])
    .select("id")
    .maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) return { status: "processing", reason: "Another payment attempt already started for this charge." };

  const { data: profile } = await adminClient!
    .from("profiles")
    .select("email")
    .eq("id", charge.user_id)
    .maybeSingle();
  const amountCents = chargeCollectionCents(charge);
  let paymentIntent: Stripe.PaymentIntent | null = null;
  try {
    paymentIntent = await stripe!.paymentIntents.create({
      amount: amountCents,
      currency: "usd",
      customer: stripeCustomerId,
      payment_method: paymentMethodId,
      description: `Rent Me CT - ${charge.name}`,
      receipt_email: profile?.email || undefined,
      metadata: {
        target_type: "charge",
        collection_method: "admin_saved_card",
        charge_id: charge.id,
        rental_id: charge.rental_id,
        user_id: charge.user_id,
        admin_user_id: admin.user.id,
      },
    }, { idempotencyKey: `admin-charge-${charge.id}-attempt-${nextAttempt}` });

    const { data: intentClaim, error: intentClaimError } = await adminClient!
      .from("rental_charge_items")
      .update({
      payment_provider: Number(charge.allocated_deposit_cents || 0) > 0 ? "deposit" : "stripe",
      stripe_customer_id: stripeCustomerId,
      stripe_payment_intent_id: paymentIntent.id,
      stripe_checkout_session_id: null,
      payment_amount_cents: amountCents,
      payment_currency: "usd",
      updated_at: new Date().toISOString(),
      })
      .eq("id", charge.id)
      .eq("status", "checkout_open")
      .eq("admin_charge_attempts", nextAttempt)
      .select("id")
      .maybeSingle();
    if (intentClaimError) throw intentClaimError;
    if (!intentClaim) {
      await stripe!.paymentIntents.cancel(paymentIntent.id);
      return { status: "already_settled", reason: "The balance was settled through another payment method before Stripe confirmation." };
    }

    paymentIntent = await stripe!.paymentIntents.confirm(paymentIntent.id, {
      payment_method: paymentMethodId,
      off_session: true,
    }, { idempotencyKey: `admin-charge-confirm-${paymentIntent.id}` });

    if (paymentIntent.status !== "succeeded") {
      const reason = `Saved card requires customer action (${paymentIntent.status}).`;
      await adminClient!.from("rental_charge_items").update({ status: "failed", last_admin_charge_error: reason, updated_at: new Date().toISOString() }).eq("id", charge.id);
      return { status: "customer_action_required", reason, paymentIntentId: paymentIntent.id };
    }
    const recorded = await recordAdminSavedCardCharge(charge, paymentIntent, admin);
    return { status: "succeeded", charge: recorded, paymentIntentId: paymentIntent.id };
  } catch (error) {
    const stripeError = error as { message?: string; payment_intent?: Stripe.PaymentIntent; raw?: { payment_intent?: Stripe.PaymentIntent } };
    const failedIntent = stripeError.payment_intent || stripeError.raw?.payment_intent || paymentIntent;
    const reason = stripeError.message || "The saved card charge failed.";
    const { data: latestCharge } = await adminClient!
      .from("rental_charge_items")
      .select("status, payment_provider, external_payment_method")
      .eq("id", charge.id)
      .maybeSingle();
    if (latestCharge?.status === "paid" && latestCharge.payment_provider !== "stripe") {
      return {
        status: "already_settled",
        reason: `The balance was recorded through ${latestCharge.external_payment_method || latestCharge.payment_provider || "another payment method"}.`,
      };
    }
    if (failedIntent?.status === "succeeded") {
      await openReconciliationIssue({
        dedupeKey: `payment-intent:${failedIntent.id}`,
        issueType: "payment_reconciliation",
        paymentIntentId: failedIntent.id,
        targetType: "charge",
        targetId: charge.id,
        rentalId: charge.rental_id,
        amountCents: failedIntent.amount_received || failedIntent.amount,
        currency: failedIntent.currency || "usd",
        errorMessage: `Stripe captured the saved-card charge but Admin reconciliation failed: ${reason}`,
        payload: { source: "admin_saved_card" },
      });
    }
    await adminClient!.from("rental_charge_items").update({
      status: "failed",
      stripe_payment_intent_id: failedIntent?.id || paymentIntent?.id || null,
      last_admin_charge_error: reason.slice(0, 1000),
      updated_at: new Date().toISOString(),
    }).eq("id", charge.id).neq("status", "paid");
    await adminClient!.from("rental_audit_events").insert({
      rental_id: charge.rental_id,
      user_id: charge.user_id,
      actor_id: admin.user.id,
      event_type: "admin_saved_card_charge_failed",
      event_payload: { charge_id: charge.id, payment_intent_id: failedIntent?.id || null, error: reason.slice(0, 500) },
    });
    return { status: "customer_action_required", reason: `${reason} The customer payment link remains available.`, paymentIntentId: failedIntent?.id || null };
  }
}

async function waiveRentalCharge(req: Request, payload: CheckoutPayload) {
  if (!payload.chargeId) throw new HttpError("Rental charge id is required.", 400);
  const admin = await requireAdmin(req, "charge.manage");
  const { data: charge, error: chargeError } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id, user_id, name, total_amount, included_in_initial_payment, status, stripe_checkout_session_id, stripe_payment_intent_id, admin_charge_attempts")
    .eq("id", payload.chargeId)
    .single();
  if (chargeError || !charge) {
    throw new HttpError(chargeError?.message || "Rental charge not found.", 404);
  }
  if (charge.included_in_initial_payment) {
    throw new HttpError("This fee was included in the original rental payment.", 409);
  }
  if (charge.status === "paid") {
    return { status: "already_paid", charge, reason: "This charge was already paid and cannot be waived." };
  }
  if (charge.status === "waived") {
    return { status: "already_waived", charge, reason: "This charge was already waived." };
  }
  if (!["pending", "failed", "checkout_open"].includes(charge.status)) {
    throw new HttpError("This charge cannot be waived in its current state.", 409);
  }

  const recordStripePayment = async (
    paymentIntent: Stripe.PaymentIntent,
    checkoutSessionId: string,
    amountTotal?: number | null,
    currency?: string | null,
  ) => {
    const { data: recorded, error: recordError } = await adminClient!.rpc(
      "record_stripe_rental_charge_payment",
      {
        p_charge_id: charge.id,
        p_checkout_session_id: checkoutSessionId,
        p_payment_intent_id: paymentIntent.id,
        p_amount_total: amountTotal || paymentIntent.amount_received || paymentIntent.amount,
        p_currency: currency || paymentIntent.currency || "usd",
      },
    );
    if (recordError) throw recordError;
    return recorded;
  };

  let checkoutExpired = false;
  if (charge.stripe_checkout_session_id?.startsWith("cs_")) {
    const checkout = await stripe!.checkout.sessions.retrieve(charge.stripe_checkout_session_id);
    const paymentIntentId = typeof checkout.payment_intent === "string"
      ? checkout.payment_intent
      : checkout.payment_intent?.id || "";
    if (checkout.payment_status === "paid" || checkout.status === "complete") {
      if (!paymentIntentId) {
        throw new HttpError("Stripe Checkout already completed. Wait for payment reconciliation before trying again.", 409);
      }
      const paymentIntent = await stripe!.paymentIntents.retrieve(paymentIntentId);
      if (paymentIntent.status === "succeeded") {
        const recorded = await recordStripePayment(
          paymentIntent,
          checkout.id,
          checkout.amount_total,
          checkout.currency,
        );
        return {
          status: "already_paid",
          charge: recorded,
          reason: "Stripe already collected this charge, so it was recorded as paid instead of waived.",
        };
      }
      throw new HttpError("A Stripe Checkout payment is already processing. Wait for reconciliation before trying again.", 409);
    }
    if (checkout.status === "open") {
      await stripe!.checkout.sessions.expire(checkout.id);
      checkoutExpired = true;
    }
  }

  if (charge.stripe_payment_intent_id?.startsWith("pi_")) {
    const paymentIntent = await stripe!.paymentIntents.retrieve(charge.stripe_payment_intent_id);
    if (paymentIntent.status === "succeeded") {
      const recorded = await recordStripePayment(
        paymentIntent,
        charge.stripe_checkout_session_id || `off_session:${paymentIntent.id}`,
      );
      return {
        status: "already_paid",
        charge: recorded,
        reason: "Stripe already collected this charge, so it was recorded as paid instead of waived.",
      };
    }
    if (["processing", "requires_capture"].includes(paymentIntent.status)) {
      throw new HttpError("A Stripe payment is already processing for this charge. Wait for it to finish before waiving.", 409);
    }
    if (paymentIntent.status !== "canceled") {
      await stripe!.paymentIntents.cancel(paymentIntent.id);
    }
  }

  const { data: waived, error: waiveError } = await adminClient!.rpc(
    "waive_admin_rental_charge_guarded",
    {
      p_charge_id: charge.id,
      p_actor_id: admin.user.id,
      p_expected_status: charge.status,
      p_expected_checkout_session_id: charge.stripe_checkout_session_id || null,
      p_expected_payment_intent_id: charge.stripe_payment_intent_id || null,
      p_expected_admin_charge_attempts: Number(charge.admin_charge_attempts || 0),
    },
  );
  if (waiveError) throw waiveError;

  await adminClient!.from("admin_audit_logs").insert({
    actor_user_id: admin.user.id,
    actor_email: admin.profile.email || admin.user.email || null,
    actor_role: "admin",
    action: "rental_charge.waived",
    entity_type: "rental_charge",
    entity_id: charge.id,
    metadata: {
      rental_id: charge.rental_id,
      amount: charge.total_amount,
      previous_status: charge.status,
      checkout_session_id: charge.stripe_checkout_session_id || null,
      payment_intent_id: charge.stripe_payment_intent_id || null,
      checkout_expired: checkoutExpired,
    },
  });

  return { status: "waived", charge: waived, checkoutExpired };
}

async function recordExternalRentalCharge(req: Request, payload: CheckoutPayload) {
  if (!payload.chargeId) throw new Error("Rental charge id is required.");
  const method = String(payload.paymentMethod || "").trim().toLowerCase();
  if (!["card", "terminal", "cash_app", "cash", "bank_transfer", "other"].includes(method)) {
    throw new Error("Choose how the external payment was received.");
  }
  const reference = String(payload.paymentReference || "").trim().slice(0, 120);
  const admin = await requireAdmin(req, "charge.manage");
  const { data: charge, error: chargeError } = await adminClient!
    .from("rental_charge_items")
    .select("id, rental_id, user_id, name, total_amount, included_in_initial_payment, status, payment_provider, external_payment_method, stripe_checkout_session_id, stripe_payment_intent_id, admin_charge_attempts")
    .eq("id", payload.chargeId)
    .single();
  if (chargeError || !charge) throw new Error(chargeError?.message || "Rental charge not found.");
  if (charge.included_in_initial_payment) throw new Error("This fee was included in the original rental payment.");
  if (charge.status === "waived") throw new Error("A waived charge cannot be recorded as paid.");
  if (charge.status === "paid") {
    return {
      status: "already_settled",
      charge,
      reason: `This charge was already paid through ${charge.external_payment_method || charge.payment_provider || "another method"}.`,
    };
  }

  // Never leave a live Stripe collection path open after cash or another
  // external payment is accepted. A completed/processing Stripe payment wins
  // and must reconcile before an administrator can record external money.
  if (charge.stripe_payment_intent_id?.startsWith("pi_")) {
    const intent = await stripe!.paymentIntents.retrieve(charge.stripe_payment_intent_id);
    if (intent.status === "succeeded") {
      const recorded = await recordAdminSavedCardCharge(charge, intent, admin);
      return { status: "already_settled", charge: recorded, reason: "Stripe already collected this charge." };
    }
    if (["processing", "requires_capture"].includes(intent.status)) {
      throw new Error("A Stripe payment is already processing for this charge. Wait for it to finish before recording external payment.");
    }
    if (intent.status !== "canceled") {
      await stripe!.paymentIntents.cancel(intent.id);
    }
  }
  if (charge.stripe_checkout_session_id?.startsWith("cs_")) {
    const checkout = await stripe!.checkout.sessions.retrieve(charge.stripe_checkout_session_id);
    if (checkout.payment_status === "paid" || checkout.status === "complete") {
      throw new Error("Stripe Checkout already completed for this charge. Wait for payment reconciliation before recording external payment.");
    }
    if (checkout.status === "open") await stripe!.checkout.sessions.expire(checkout.id);
  }

  const { data: recorded, error: recordError } = await adminClient!.rpc(
    "record_admin_external_rental_charge_payment_guarded",
    {
      p_charge_id: charge.id,
      p_payment_method: method,
      p_reference: reference || null,
      p_actor_id: admin.user.id,
      p_expected_status: charge.status,
      p_expected_checkout_session_id: charge.stripe_checkout_session_id || null,
      p_expected_payment_intent_id: charge.stripe_payment_intent_id || null,
      p_expected_admin_charge_attempts: Number(charge.admin_charge_attempts || 0),
    },
  );
  if (recordError) throw recordError;

  await adminClient!.from("admin_audit_logs").insert({
    actor_user_id: admin.user.id,
    actor_email: admin.profile.email || admin.user.email || null,
    actor_role: "admin",
    action: "rental_charge.external_payment_recorded",
    entity_type: "rental_charge",
    entity_id: charge.id,
    metadata: {
      rental_id: charge.rental_id,
      amount: charge.total_amount,
      payment_method: method,
      reference: reference || null,
    },
  });
  return { status: "paid", charge: recorded };
}

async function confirmAllocatedStripe(receiptId: string, sessionId: string | null, intentId: string, amount: number, currency: string) {
  const { data, error } = await adminClient!.rpc('service_confirm_allocated_stripe', {
    p_id: receiptId, p_session: sessionId, p_intent: intentId, p_amount: amount, p_currency: currency,
  });
  if (error) throw error;
  const {error: recoveryError}=await adminClient!.from('stripe_reconciliation_issues')
    .update({status:'resolved',resolved_at:new Date().toISOString(),error_message:null})
    .eq('dedupe_key',`allocated-receipt:${receiptId}`).in('status',['open','processing']);
  if(recoveryError)throw recoveryError;
  return data;
}
// Both staff collection paths use the first reusable card on this rental.
// Allocated receipts may be the only record of a deposit or partial payment.
async function allocatedSavedCard(rentalId: string, userId: string) {
  const [rental,receipts,charges,extensions] = await Promise.all([
    adminClient!.from('rentals').select('stripe_payment_intent_id,stripe_customer_id,paid_at')
      .eq('id',rentalId).eq('user_id',userId).single(),
    adminClient!.from('external_payment_receipts').select('stripe_payment_intent_id,posted_at')
      .eq('rental_id',rentalId).eq('funding_kind','stripe').eq('status','posted')
      .not('stripe_payment_intent_id','is',null).order('posted_at'),
    adminClient!.from('rental_charge_items').select('stripe_payment_intent_id,paid_at')
      .eq('rental_id',rentalId).eq('user_id',userId).eq('status','paid')
      .not('stripe_payment_intent_id','is',null).order('paid_at'),
    adminClient!.from('rental_extension_requests').select('stripe_payment_intent_id,paid_at')
      .eq('rental_id',rentalId).eq('user_id',userId).eq('payment_status','paid')
      .not('stripe_payment_intent_id','is',null).order('paid_at'),
  ]);
  for (const result of [rental,receipts,charges,extensions]) if (result.error) throw result.error;
  if (!rental.data) throw new HttpError('Rental owner changed. Refresh before charging.',409);
  const sources = [rental.data,...(receipts.data||[]),...(charges.data||[]),...(extensions.data||[])];
  const paidTime = (row: {posted_at?:string;paid_at?:string}) =>
    Date.parse(row.posted_at || row.paid_at || '') || Number.MAX_SAFE_INTEGER;
  sources.sort((a,b)=>paidTime(a)-paidTime(b));
  const seen = new Set<string>();
  for (const row of sources) {
    const id = row.stripe_payment_intent_id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const intent = await stripe!.paymentIntents.retrieve(id,{expand:['payment_method']});
    if (intent.status !== 'succeeded' || !intent.customer || !intent.payment_method) continue;
    if ((intent.metadata?.rental_id && intent.metadata.rental_id !== rentalId) ||
        (intent.metadata?.user_id && intent.metadata.user_id !== userId)) continue;
    const customer = typeof intent.customer==='string' ? intent.customer : intent.customer.id;
    const method = typeof intent.payment_method==='string'
      ? await stripe!.paymentMethods.retrieve(intent.payment_method) : intent.payment_method;
    const owner = typeof method.customer==='string' ? method.customer : method.customer?.id;
    if (method.type==='card' && owner===customer) return {customer,method:method.id};
  }
  // Legacy rentals can have a customer reference without an intent.
  if (!seen.size && rental.data.stripe_customer_id) {
    const customer = rental.data.stripe_customer_id;
    const cards = await stripe!.paymentMethods.list({customer,type:'card',limit:2});
    if (cards.data.length===1) return {customer,method:cards.data[0].id};
  }
  return null;
}
async function createAllocatedSession(req:Request,payload:CheckoutPayload,rental:{id:string,user_id:string},id:string,request:Record<string,number>,inline=false) {
  const metadata={target_type:'allocated_payment',receipt_id:id,rental_id:rental.id,user_id:rental.user_id};
  const {successUrl,cancelUrl}=checkoutUrls(req,payload);
  const extra=request.amountCents-request.rentalAmountCents-(request.depositAmountCents||0)-request.creditAmountCents;
  const description=[
    ['Rental',request.rentalAmountCents],['security deposit',request.depositAmountCents||0],
    ['selected additional charges',extra],['customer credit',request.creditAmountCents],
  ].map(([label,amount])=>label+' $'+(Number(amount)/100).toFixed(2)).join('; ')+'.';
  return await stripe!.checkout.sessions.create({
    mode:'payment',customer_creation:'always',client_reference_id:id,metadata,
    ...(inline ? accountPresentation(undefined,successUrl) : {success_url:successUrl,cancel_url:cancelUrl}),
    payment_intent_data:inline ? {metadata} : {metadata,setup_future_usage:'off_session'},
    line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:request.amountCents,
      product_data:{name:'Rent Me CT — rental payment',description}}}],
  },{idempotencyKey:`allocated-checkout-${id}`});
}

// Card fields are mounted without taking a reservation lock. Only Pay starts
// an attempt. Never expose an intent secret until it is bound to this receipt.
async function adminCardPayment(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, 'payment.collect');
  const resolving = payload.action === 'admin_card_resolve';
  if (!resolving) assertPaymentCreationEnabled();
  const publishableKey = Deno.env.get('STRIPE_PUBLISHABLE_KEY') || '';
  if (!resolving && !publishableKey.startsWith(stripeSecretKey.includes('_live_') ? 'pk_live_' : 'pk_test_'))
    throw new HttpError('Card checkout is unavailable.', 503);
  if (payload.action === 'admin_card_config') return {publishableKey};

  const {idempotencyKey:id, rentalId} = payload;
  if (!id || !rentalId) throw new HttpError('A reservation and payment key are required.', 400);
  const {data:receipt,error} = await adminClient!.from('external_payment_receipts').select('*').eq('id',id).maybeSingle();
  if (error) throw error;
  if (receipt && (receipt.rental_id !== rentalId || receipt.funding_kind !== 'stripe' ||
      receipt.request?.adminCard !== true || receipt.stripe_checkout_session_id))
    throw new HttpError('This is not an embedded card payment for this rental.',409);
  if (receipt && receipt.status !== 'pending') return {...receipt.result,status:receipt.status};

  if (resolving) {
    if (!receipt) return {status:'cancelled'};
    const intentId = receipt.stripe_payment_intent_id;
    if (intentId) {
      let intent = await stripe!.paymentIntents.retrieve(intentId);
      if (intent.status === 'succeeded')
        return await confirmAllocatedStripe(id,null,intent.id,intent.amount_received,intent.currency);
      if (['requires_payment_method','requires_confirmation','requires_action'].includes(intent.status))
        intent = await stripe!.paymentIntents.cancel(intentId);
      if (intent.status !== 'canceled') return {status:'pending',receiptId:id};
    }
    // An unbound intent cannot have been submitted. Concurrent bind will fail
    // under the reservation lock if this cancellation wins.
    const {data,error:cancelError} = await adminClient!.rpc('service_confirm_allocated_stripe',
      {p_id:id,p_session:null,p_intent:intentId || null,p_amount:0,p_currency:'usd',p_cancel:true});
    if (cancelError) throw cancelError;
    return data;
  }

  const payment = payload.externalPayment;
  if (!payment || payment.version !== 2 || !Number.isSafeInteger(payment.amountCents) || Number(payment.amountCents)<50)
    throw new HttpError('Enter at least $0.50 for Stripe.',400);
  const {data:rental,error:rentalError} = await adminClient!.from('rentals').select('id,user_id,status').eq('id',rentalId).single();
  if (rentalError || !rental || rental.status === 'cancelled') throw new HttpError('Reservation unavailable.',409);
  const request = {...payment,funding:'stripe',paymentMethod:'card',origin:'admin_checkout',collectionMode:'checkout',adminCard:true};
  const {data:prepared,error:prepareError} = await adminClient!.rpc('service_prepare_external_payment',
    {p_id:id,p_rental_id:rentalId,p_actor_id:admin.user.id,p_request:request});
  if (prepareError) throw prepareError;
  if (prepared.status !== 'pending') return prepared;
  await closeTollCollectionPaths(stripe,prepared.charges);
  const customer = await stripe!.customers.create({
    metadata:{rental_id:rentalId,user_id:rental.user_id},
  },{idempotencyKey:'admin-card-customer-'+id});
  const intent = await stripe!.paymentIntents.create({
    customer:customer.id,setup_future_usage:'off_session',
    amount:Number(payment.amountCents),currency:'usd',payment_method_types:['card'],
    metadata:{target_type:'allocated_payment',receipt_id:id,rental_id:rentalId,user_id:rental.user_id},
  },{idempotencyKey:'admin-card-'+id});
  const {error:bindError} = await adminClient!.rpc('service_bind_allocated_stripe',{p_id:id,p_session:null,p_intent:intent.id});
  if (bindError) {
    const current = await stripe!.paymentIntents.retrieve(intent.id);
    if (current.status === 'requires_payment_method') await stripe!.paymentIntents.cancel(intent.id);
    throw bindError;
  }
  return {status:'ready',clientSecret:intent.client_secret,amountCents:intent.amount};
}

async function allocatedStripePayment(req: Request, payload: CheckoutPayload) {
  assertPaymentCreationEnabled();
  const admin = await requireAdmin(req,'payment.collect');
  const id=payload.idempotencyKey;
  if(!id||!payload.rentalId)throw new HttpError('Rental and payment key required.',400);
  const {data:rental,error:rentalError}=await adminClient!.from('rentals').select('id,user_id').eq('id',payload.rentalId).single();
  if(rentalError||!rental)throw new HttpError('Rental not found.',404);
  const {data:existing,error:readError}=await adminClient!.from('external_payment_receipts').select('*').eq('id',id).maybeSingle();
  if(readError)throw readError;
  if(existing && (existing.rental_id!==rental.id || existing.funding_kind!=='stripe'))throw new HttpError('Payment key belongs to another collection.',409);
  if(existing?.request?.adminCard === true || payload.externalPayment?.adminCard === true)
    throw new HttpError('Use the embedded card payment controls.',409);
  if(existing?.status==='posted')return existing.result;
  if(existing?.status==='cancelled')return {status:'cancelled',receiptId:id};
  const cancel=payload.action==='admin_cancel_allocated_stripe';
  if(cancel&&!existing) {
    const {error}=await adminClient!.from('booking_payment_requests').delete().eq('rental_id',rental.id).eq('id',id);
    if(error)throw error;
    const {data:started,error:checkError}=await adminClient!.from('external_payment_receipts').select('id').eq('id',id).maybeSingle();
    if(checkError || started)throw new HttpError('Payment started during cancellation. Refresh and check this payment.',409);
    return {status:'cancelled',receiptId:id};
  }
  const checkout=payload.action==='admin_create_allocated_stripe';
  const request=payload.externalPayment && !cancel
    ? {...payload.externalPayment,funding:'stripe',paymentMethod:'card',
       collectionMode:existing?.request?.collectionMode || (checkout?'checkout':'saved_card')}
    : existing?.request;
  if(!request)throw new HttpError('Payment allocations are required.',400);
  if(!Number.isSafeInteger(request.amountCents)||request.amountCents<50)throw new HttpError('Enter a Stripe payment of at least $0.50.',400);
  if(!cancel && (Number(request.rentalAmountCents)>0 || Number(request.depositAmountCents)>0)) {
    if(checkout && (!existing || existing.request?.origin==='admin_checkout')) request.origin='admin_checkout';
    if(request.collectionMode==='saved_card' && !existing?.stripe_payment_intent_id) await requireBookingSteps(rental.id);
  }
  const needsCard=request.collectionMode==='saved_card' && !existing?.stripe_payment_intent_id && !cancel;
  const card=needsCard ? await allocatedSavedCard(rental.id,rental.user_id) : null;
  if(needsCard && !card)throw new HttpError('No reusable card is saved for this rental. Use a Stripe payment link.',409);
  const {data:prepared,error:prepareError}=await adminClient!.rpc('service_prepare_external_payment',{p_id:id,p_rental_id:rental.id,p_actor_id:admin.user.id,p_request:request});
  if(prepareError)throw prepareError;if(prepared.status!=='pending')return prepared;
  await closeTollCollectionPaths(stripe,prepared.charges);
  const metadata={target_type:'allocated_payment',receipt_id:id,rental_id:rental.id,user_id:rental.user_id};
  let sessionId=existing?.stripe_checkout_session_id || null, intentId=existing?.stripe_payment_intent_id || null;
  if(!sessionId&&!intentId){
    if(request.collectionMode==='saved_card'){
      const intent=await stripe!.paymentIntents.create({amount:request.amountCents,currency:'usd',customer:card!.customer,payment_method:card!.method,metadata,description:'Rent Me CT — allocated rental payment'}, {idempotencyKey:`allocated-intent-${id}`});
      intentId=intent.id;
    }else{
      const session=await createAllocatedSession(req,payload,rental,id,request as unknown as Record<string,number>);
      sessionId=session.id;
    }
    const {error}=await adminClient!.rpc('service_bind_allocated_stripe',{p_id:id,p_session:sessionId,p_intent:intentId});
    if(error){if(sessionId)await stripe!.checkout.sessions.expire(sessionId);if(intentId)await stripe!.paymentIntents.cancel(intentId);throw error;}
  }
  if(sessionId){
    let session=await stripe!.checkout.sessions.retrieve(sessionId);
    const pi=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||'';
    if(session.payment_status==='paid')return await confirmAllocatedStripe(id,session.id,pi,session.amount_total||0,session.currency||'usd');
    if(cancel || session.status==='expired'){
      if(session.status==='open')session=await stripe!.checkout.sessions.expire(session.id);
      if(session.status!=='expired')throw new HttpError('Stripe is still processing this payment. Check again before changing it.',409);
      if(pi)await closeTollCollectionPaths(stripe,[{stripe_payment_intent_id:pi}]);
    }else{
      if(!session.url || !/^https:\/\/checkout\.stripe\.com\//i.test(session.url))
        return {status:'pending',message:'The client has an open checkout. Check payment status before starting another collection.'};
      const {data,error}=await adminClient!.rpc('service_bind_allocated_stripe',{p_id:id,p_session:session.id,p_intent:null,p_url:session.url});
      if(error)throw error;return {...data,url:session.url};
    }
  }else if(intentId){
    let intent: Stripe.PaymentIntent=await stripe!.paymentIntents.retrieve(intentId);
    if(intent.status==='succeeded')return await confirmAllocatedStripe(id,null,intent.id,intent.amount_received,intent.currency);
    if(cancel){await closeTollCollectionPaths(stripe,[{stripe_payment_intent_id:intent.id}]);}
    else{
      if(intent.status==='requires_confirmation'){
        try {intent=await stripe!.paymentIntents.confirm(intent.id,{off_session:true},{idempotencyKey:`allocated-confirm-${id}`});}
        catch(e){const err=e as {payment_intent?:Stripe.PaymentIntent;raw?:{payment_intent?:Stripe.PaymentIntent}};if(!err.payment_intent&&!err.raw?.payment_intent)throw e;intent=err.payment_intent||err.raw!.payment_intent!;}
      }
      if(intent.status==='succeeded')return await confirmAllocatedStripe(id,null,intent.id,intent.amount_received,intent.currency);
      return {status:'pending',receiptId:id,providerStatus:intent.status,message:'The card has not confirmed payment. Check payment status, or cancel this attempt and send a Stripe link.'};
    }
  }
  const {data,error}=await adminClient!.rpc('service_confirm_allocated_stripe',{p_id:id,p_session:sessionId,p_intent:intentId,p_amount:0,p_currency:'usd',p_cancel:true});
  if(error)throw error;return data;
}

async function recordCombinedExternalPayment(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req);
  if (!payload.rentalId || !payload.idempotencyKey) throw new HttpError("Rental and payment key required.", 400);
  if (payload.action === "admin_cancel_external_payment" && payload.externalPayment?.version === 2) {
    const { data, error } = await adminClient!.rpc("service_cancel_flexible_payment", {p_id:payload.idempotencyKey,p_rental_id:payload.rentalId,p_actor_id:admin.user.id});
    if(error)throw error;return data;
  }
  if (payload.action === "admin_cancel_external_payment") {
    const { data, error } = await adminClient!.rpc("service_finish_external_payment", {
      p_id: payload.idempotencyKey, p_actor_id: admin.user.id, p_cancel: true,
    });
    if (error) throw error;
    return data;
  }
  const { data: prepared, error } = await adminClient!.rpc("service_prepare_external_payment", {
    p_id: payload.idempotencyKey, p_rental_id: payload.rentalId, p_actor_id: admin.user.id, p_request: payload.externalPayment,
  });
  if (error) throw error;
  if (prepared.status !== "pending") return prepared;
  // The DB reservation remains held across provider calls and any lost response.
  await closeTollCollectionPaths(stripe, prepared.charges);
  const { data, error: finishError } = await adminClient!.rpc("service_finish_external_payment", {
    p_id: payload.idempotencyKey, p_actor_id: admin.user.id, p_cancel: false,
  });
  if (finishError) throw finishError;
  return data;
}

async function recordExternalTollPayment(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "charge.manage");
  if (!payload.rentalId || !payload.idempotencyKey) throw new HttpError("A rental and receipt key are required.", 400);
  if (payload.action === "admin_cancel_external_tolls") {
    const { data, error } = await adminClient!.rpc("service_finish_external_toll_receipt", {
      p_id: payload.idempotencyKey, p_actor_id: admin.user.id, p_cancel: true,
    });
    if (error) throw error;
    return data;
  }
  if (!payload.tollPayment) throw new HttpError("Review the selected tolls and received payment.", 400);
  const { data: prepared, error: prepareError } = await adminClient!.rpc("service_prepare_external_toll_receipt", {
    p_id: payload.idempotencyKey, p_rental_id: payload.rentalId, p_actor_id: admin.user.id, p_request: payload.tollPayment,
  });
  if (prepareError) throw prepareError;
  if (prepared.status === "posted") return prepared;
  await closeTollCollectionPaths(stripe, prepared.charges);
  const { data, error } = await adminClient!.rpc("service_finish_external_toll_receipt", {
    p_id: payload.idempotencyKey, p_actor_id: admin.user.id, p_cancel: false,
  });
  if (error) throw error;
  return data;
}

async function confirmCheckout(req: Request, payload: CheckoutPayload) {
  const user = await getUser(req);
  if (!user?.id) throw new HttpError("You must be signed in to confirm checkout.", 401);

  const sessionId = String(payload.sessionId || "").trim();
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) {
    throw new HttpError("A valid Stripe Checkout session is required.", 400);
  }

  const session = await stripe!.checkout.sessions.retrieve(sessionId, {
    expand: ["payment_intent.latest_charge"],
  });
  if (session.status !== "complete" || session.payment_status !== "paid") {
    throw new HttpError("Stripe has not confirmed this payment yet. Refresh in a moment.", 409);
  }

  if(session.metadata?.target_type==="customer_balance") {
    const meta=session.metadata;
    if(meta.user_id!==user.id)throw new HttpError("This payment belongs to another account.",403);
    const result=await confirmBalanceSession(session);
    if(result.expired)throw new HttpError("The extension expired. A refund was requested for this payment.",409);
    return {confirmed:true,targetType:meta.extension_id?"extension":"rental",targetId:meta.extension_id||meta.rental_id};
  }
  if(session.metadata?.target_type==='allocated_payment') {
    const {data:owner,error}=await adminClient!.from('rentals').select('user_id').eq('id',session.metadata.rental_id).single();
    if(error||owner?.user_id!==user.id)throw new HttpError('This payment belongs to another customer.',403);
    const pi=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||'';
    const result=await confirmAllocatedStripe(session.metadata.receipt_id,session.id,pi,session.amount_total||0,session.currency||'');
    return {confirmed:true,targetType:'rental',targetId:session.metadata.rental_id,result};
  }
  const targetType = String(session.metadata?.target_type || "");
  const targetId = targetType === "extension"
    ? session.metadata?.extension_request_id
    : targetType === "charge"
      ? session.metadata?.charge_id
      : session.metadata?.rental_id;
  const paymentIntentId = typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id || "";
  const stripeCustomerId = typeof session.customer === "string"
    ? session.customer
    : session.customer?.id || "";
  const issueBase = {
    dedupeKey: `checkout:${session.id}`,
    issueType: "payment_reconciliation",
    checkoutSessionId: session.id,
    paymentIntentId,
    targetType: (["rental", "extension", "charge"].includes(targetType) ? targetType : "unknown") as "rental" | "extension" | "charge" | "unknown",
    targetId,
    rentalId: targetType === "rental" ? targetId : undefined,
    extensionRequestId: targetType === "extension" ? targetId : undefined,
    amountCents: session.amount_total || 0,
    currency: session.currency || "usd",
    payload: { source: "customer_return_reconciliation" },
  };
  if (!targetId || !["rental", "extension", "charge"].includes(targetType)) {
    await openReconciliationIssue({
      ...issueBase,
      errorMessage: "Paid Stripe Checkout is missing its Rent Me CT booking reference.",
    });
    throw new HttpError("This Stripe payment is missing its Rent Me CT booking reference.", 409);
  }
  if (session.metadata?.user_id && session.metadata.user_id !== user.id) {
    throw new HttpError("This Stripe payment belongs to a different customer account.", 403);
  }

  const paymentIntent = typeof session.payment_intent === "string" ? null : session.payment_intent;
  const latestCharge = paymentIntent && typeof paymentIntent.latest_charge !== "string"
    ? paymentIntent.latest_charge
    : null;
  const paidAtMs = Number(latestCharge?.created || paymentIntent?.created || session.created || 0) * 1000;
  if (targetType === "charge") {
    const { data: charge, error: chargeError } = await adminClient!
      .from("rental_charge_items")
      .select("id, rental_id, user_id, status, stripe_checkout_session_id")
      .eq("id", targetId)
      .single();
    if (chargeError || !charge) {
      await openReconciliationIssue({ ...issueBase, errorMessage: chargeError?.message || "Rental charge not found." });
      throw new HttpError(chargeError?.message || "Rental charge not found.", 404);
    }
    if (charge.user_id !== user.id) throw new HttpError("This charge belongs to a different customer account.", 403);
    if (charge.stripe_checkout_session_id && charge.stripe_checkout_session_id !== session.id) {
      throw new HttpError("Stripe Checkout does not match this rental charge.", 409);
    }
    if (String(charge.status || "").toLowerCase() === "paid") {
      await upsertReconciliationIssue({ ...issueBase, rentalId: charge.rental_id, status: "resolved" });
      return { confirmed: true, alreadyRecorded: true, targetType, targetId };
    }
    await upsertReconciliationIssue({ ...issueBase, status: "processing" });
    const { data, error } = await adminClient!.rpc("record_stripe_rental_charge_payment", {
      p_charge_id: targetId,
      p_checkout_session_id: session.id,
      p_payment_intent_id: paymentIntentId,
      p_amount_total: session.amount_total || 0,
      p_currency: session.currency || "usd",
    });
    if (error) {
      await openReconciliationIssue({ ...issueBase, rentalId: charge.rental_id, errorMessage: error.message });
      throw new HttpError(error.message, 409);
    }
    if (stripeCustomerId) {
      await adminClient!.from("rental_charge_items").update({ stripe_customer_id: stripeCustomerId }).eq("id", targetId);
    }
    await upsertReconciliationIssue({ ...issueBase, rentalId: charge.rental_id, status: "resolved" });
    return { confirmed: true, targetType, targetId, result: data };
  }

  const table = targetType === "extension" ? "rental_extension_requests" : "rentals";
  const targetColumns = targetType === "extension"
    ? "id, rental_id, user_id, status, payment_status, payment_due_at, stripe_checkout_session_id"
    : "id, user_id, status, payment_status, payment_due_at, checkout_expires_at, stripe_checkout_session_id";
  const { data: rawTarget, error: targetError } = await adminClient!
    .from(table)
    .select(targetColumns)
    .eq("id", targetId)
    .single();
  // The two selected relations share these fields; rental_id and the checkout
  // deadline are relation-specific. PostgREST cannot infer a dynamic select union.
  const target = rawTarget as {
    id: string; user_id: string; rental_id?: string; status: string;
    payment_status: string; payment_due_at?: string; checkout_expires_at?: string;
    stripe_checkout_session_id?: string;
  } | null;
  if (targetError || !target) {
    await openReconciliationIssue({ ...issueBase, errorMessage: targetError?.message || "Rental payment record not found." });
    throw new HttpError(targetError?.message || "Rental payment record not found.", 404);
  }
  if (target.user_id !== user.id) throw new HttpError("This payment belongs to a different customer account.", 403);
  if (target.stripe_checkout_session_id && target.stripe_checkout_session_id !== session.id) {
    throw new HttpError("Stripe Checkout does not match this rental payment.", 409);
  }
  if (String(target.payment_status || "").toLowerCase() === "paid") {
    await upsertReconciliationIssue({
      ...issueBase,
      rentalId: targetType === "extension" ? target.rental_id : targetId,
      status: "resolved",
    });
    return { confirmed: true, alreadyRecorded: true, targetType, targetId };
  }

  const deadlineValue = target.payment_due_at || target.checkout_expires_at;
  const deadlineMs = deadlineValue ? new Date(deadlineValue).getTime() : 0;
  const closed = targetType === "extension"
    ? ["cancelled", "rejected"].includes(String(target.status || "").toLowerCase())
    : String(target.status || "").toLowerCase() === "cancelled";
  if (closed || (deadlineMs && paidAtMs && paidAtMs > deadlineMs)) {
    await openReconciliationIssue({
      ...issueBase,
      rentalId: targetType === "extension" ? target.rental_id : targetId,
      errorMessage: "Paid checkout completed after the reservation deadline; automatic refund is pending.",
    });
    throw new HttpError(
      "Stripe received the payment after this reservation closed. Rent Me CT is reviewing the automatic refund; please do not pay again.",
      409,
    );
  }

  const resolvedRentalId = targetType === "extension" ? target.rental_id : targetId;
  await upsertReconciliationIssue({ ...issueBase, rentalId: resolvedRentalId, status: "processing" });
  const { data, error } = await adminClient!.rpc("record_stripe_checkout_payment", {
    p_event_id: `checkout-session:${session.id}`,
    p_event_type: "checkout.session.completed.customer_return",
    p_target_type: targetType,
    p_target_id: targetId,
    p_checkout_session_id: session.id,
    p_payment_intent_id: paymentIntentId,
    p_customer_id: stripeCustomerId,
    p_amount_total: session.amount_total || 0,
    p_currency: session.currency || "usd",
    p_payload: {
      source: "customer_return_reconciliation",
      checkout_session_id: session.id,
    },
  });
  if (error) {
    await openReconciliationIssue({ ...issueBase, rentalId: resolvedRentalId, errorMessage: error.message });
    throw new HttpError(error.message, 409);
  }
  if (targetType === "rental") {
    await adminClient!.from("rentals").update({ checkout_expires_at: null }).eq("id", targetId);
  }
  await upsertReconciliationIssue({ ...issueBase, rentalId: resolvedRentalId, status: "resolved" });
  return { confirmed: true, targetType, targetId, result: data };
}

async function cancelBeforePickupAndRefundDeposit(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "deposit.resolve");
  await requireAdmin(req, "rental.cancel");
  await requireAdmin(req, "payment.refund");
  if (!payload.rentalId) throw new Error("Rental id is required.");
  if (String(payload.reason || "").trim().length < 1) throw new Error("Enter a cancellation reason.");
  const { data: rental, error } = await adminClient!.from("rentals")
    .select("id, status, cancelled_before_pickup_at, stripe_payment_intent_id")
    .eq("id", payload.rentalId).single();
  if (error || !rental) throw new Error(error?.message || "Rental not found.");
  // A retry resumes the durable cancellation; it never creates a new refund key.
  if (!(rental.status === "cancelled" && rental.cancelled_before_pickup_at)) {
    const activeAttempt = await findActiveAdminInstallment(rental.id);
    if (activeAttempt) throw new Error("Complete or cancel the open Stripe payment attempt before cancelling this booking.");
    if (!rental.stripe_payment_intent_id) throw new Error("No captured Stripe payment was found.");
    const { error: ensureError } = await adminClient!.rpc("ensure_rental_deposit_allocation", { p_rental_id: rental.id });
    if (ensureError) throw ensureError;
    const { data: allocations, error: allocationError } = await adminClient!.from("rental_deposit_allocations")
      .select("amount_held, amount_released").eq("holder_rental_id", rental.id);
    if (allocationError) throw allocationError;
    const heldCents = cents((allocations || []).reduce((sum, a) => sum + Math.max(0, Number(a.amount_held) - Number(a.amount_released)), 0));
    const charges = await stripe!.charges.list({ payment_intent: rental.stripe_payment_intent_id, limit: 100 });
    const remainingCents = charges.data.filter((charge) => charge.paid && charge.captured)
      .reduce((sum, charge) => sum + charge.amount - charge.amount_refunded, 0);
    if (heldCents <= 0 || remainingCents !== heldCents) {
      throw new Error("Refund the rental payment first using Refund. Stripe must show only the held deposit remaining. If you already refunded in Stripe, reconcile that refund first.");
    }
    const { error: cancelError } = await adminClient!.rpc("prepare_before_pickup_deposit_refund", {
      p_rental_id: rental.id, p_actor_id: admin.user.id, p_reason: payload.reason,
    });
    if (cancelError) throw cancelError;
  }
  try {
    return await releaseSecurityDeposit(rental.id, "manual", {
      userId: admin.user.id, email: admin.profile.email || admin.user.email, reason: payload.reason,
    });
  } catch (error) {
    // Cancellation and its credit remain durable if Stripe is temporarily down.
    // The administrator can retry the same allocation-based refund safely.
    throw new Error(`Reservation cancelled; deposit refund is not confirmed. Use Refund Deposit to retry. ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function deductDepositCharges(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "deposit.resolve");
  await requireAdmin(req, "charge.manage");
  if (!payload.rentalId || !payload.allocationId || !payload.idempotencyKey || !payload.chargeIds?.length
    || !Number.isFinite(payload.expectedApplied) || !Number.isFinite(payload.expectedRemaining)) {
    throw new HttpError("Review the deposit and selected charges before confirming.", 400);
  }
  const apply = async (charges: unknown[], funding: unknown = null) => {
    const { data, error } = await adminClient!.rpc("service_deduct_deposit_charges", {
      p_rental_id: payload.rentalId, p_allocation_id: payload.allocationId, p_charge_ids: payload.chargeIds,
      p_expected_applied: payload.expectedApplied, p_expected_remaining: payload.expectedRemaining,
      p_expected_charges: charges, p_expected_allocation: funding, p_actor_id: admin.user.id, p_reason: payload.reason || "",
      p_idempotency_key: payload.idempotencyKey,
    });
    if (error) throw error;
    return data;
  };
  const { data: prior, error: priorError } = await adminClient!.from("rental_deposit_deductions")
    .select("id").eq("id", payload.idempotencyKey).maybeSingle();
  if (priorError) throw priorError;
  if (prior) return await apply([]); // DB validates the original request, even after a later refund.
  const { data: allocation, error: allocationError } = await adminClient!.from("rental_deposit_allocations")
    .select("*").eq("id", payload.allocationId).eq("holder_rental_id", payload.rentalId).single();
  if (allocationError || !allocation || !["stripe", "local"].includes(allocation.payment_provider)
    || !["held", "refund_due_inspection"].includes(allocation.status) || allocation.refund_id
    || allocation.refund_reserved_amount != null || Number(allocation.amount_released) !== 0) {
    throw new Error("This deposit is unavailable or its refund has started. Refresh the rental.");
  }
  if (allocation.payment_provider === "stripe") {
    if (!allocation.stripe_payment_intent_id) throw new Error("The deposit has no captured Stripe source.");
    const captures = await stripe!.charges.list({ payment_intent: allocation.stripe_payment_intent_id, limit: 100 });
    const available = captures.data.filter(c => c.paid && c.captured && c.currency === "usd")
      .reduce((sum, c) => sum + c.amount - c.amount_refunded, 0);
    const { data: fundedAllocations, error: fundingError } = await adminClient!.from("rental_deposit_allocations")
      .select("amount_held, amount_released").eq("stripe_payment_intent_id", allocation.stripe_payment_intent_id);
    if (fundingError) throw fundingError;
    const protectedCents = (fundedAllocations || []).reduce((sum, a) => sum + cents(Number(a.amount_held) - Number(a.amount_released || 0)), 0);
    if (available < Math.max(protectedCents, cents(Number(allocation.amount_held)))) throw new Error("Stripe no longer holds the recorded deposit. Reconcile refunds first.");
    const refunds = await stripe!.refunds.list({ payment_intent: allocation.stripe_payment_intent_id, limit: 100 })
      .autoPagingToArray({ limit: 10000 });
    if (refunds.length >= 10000 || refunds.some(r => r.metadata?.deposit_allocation_id === allocation.id)) {
      throw new Error("A deposit refund already exists in Stripe. Reconcile it before deducting charges.");
    }
  }
  const { data: charges, error: chargeError } = await adminClient!.from("rental_charge_items")
    .select("*").eq("rental_id", payload.rentalId).in("id", payload.chargeIds);
  if (chargeError) throw chargeError;
  if (!charges || charges.length !== payload.chargeIds.length) throw new Error("A selected charge no longer exists.");
  if (charges.some(charge => charge.charge_type === "rental_amendment")) {
    const activeAttempt = await findActiveAdminInstallment(payload.rentalId);
    if (activeAttempt) throw new Error("Complete or cancel the open rental payment attempt before applying the deposit.");
  }
  for (const charge of charges) {
    if (!["pending", "failed", "checkout_open"].includes(charge.status) || charge.included_in_initial_payment
      || charge.charge_type === "rental_installment") throw new Error("A selected charge is no longer eligible.");
    if (charge.admin_charge_attempted_at && !charge.stripe_payment_intent_id) {
      throw new Error("A saved-card attempt is unresolved. Reconcile it before deducting from the deposit.");
    }
    if (charge.stripe_checkout_session_id) {
      const session = await stripe!.checkout.sessions.retrieve(charge.stripe_checkout_session_id);
      if (session.payment_status === "paid" || session.status === "complete") throw new Error("A charge payment has completed or is processing. Refresh after reconciliation.");
      if (session.status === "open") await stripe!.checkout.sessions.expire(session.id);
      const intentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
      if (intentId && intentId !== charge.stripe_payment_intent_id) {
        const intent = await stripe!.paymentIntents.retrieve(intentId);
        if (["succeeded", "processing", "requires_capture"].includes(intent.status)) throw new Error("A charge payment is processing. Reconcile it first.");
        if (intent.status !== "canceled") await stripe!.paymentIntents.cancel(intent.id);
      }
    }
    if (charge.stripe_payment_intent_id) {
      const intent = await stripe!.paymentIntents.retrieve(charge.stripe_payment_intent_id);
      if (["succeeded", "processing", "requires_capture"].includes(intent.status)) throw new Error("A charge payment is processing or collected. Reconcile it first.");
      if (intent.status !== "canceled") await stripe!.paymentIntents.cancel(intent.id);
    }
  }
  // No refund or new card charge is created: only existing collateral is applied.
  return await apply(charges, allocation);
}

async function finishReturnCredits(reviewId: string) {
  const {data: sources,error} = await adminClient!.from('rental_return_credit_sources').select('*').eq('review_id',reviewId);
  if(error) throw error;
  for(const source of sources || []) {
    if(source.provider!=='stripe' || source.refund_cents<=0 || source.status==='succeeded') continue;
    if(!source.stripe_payment_intent_id) throw new Error('Credit has no original Stripe payment. Reconcile its source.');
    // Search the provider before every retry, including retries beyond Stripe's key retention.
    const refunds=await stripe!.refunds.list({payment_intent:source.stripe_payment_intent_id,limit:100}).autoPagingToArray({limit:10000});
    if(refunds.length>=10000) throw new Error('Refund history needs reconciliation.');
    let refund=refunds.find(f=>f.metadata?.return_review_id===reviewId && f.metadata?.credit_source_id===source.source_receipt_id);
    if(!refund && source.stripe_refund_id) refund=await stripe!.refunds.retrieve(source.stripe_refund_id);
    if(!refund) refund=await stripe!.refunds.create({payment_intent:source.stripe_payment_intent_id,amount:Number(source.refund_cents),metadata:{refund_type:'return_credit',rental_id:source.rental_id,return_review_id:reviewId,credit_source_id:source.source_receipt_id}}, {idempotencyKey:`return-credit-${reviewId}-${source.source_receipt_id}`});
    if(refund.amount!==Number(source.refund_cents)) throw new Error('Credit refund amount differs from its reservation. Reconcile it.');
    const status=refund.status||'pending';
    const saved=await adminClient!.from('rental_return_credit_sources').update({stripe_refund_id:refund.id,status,returned_at:status==='succeeded'?new Date().toISOString():null}).eq('review_id',reviewId).eq('source_receipt_id',source.source_receipt_id).neq('status','succeeded');
    if(saved.error) throw saved.error;
    if(['failed','canceled','requires_action'].includes(status)) throw new Error('Stripe could not return the credit. Its reservation is retained for reconciliation.');
  }
}

async function reviewDeposit(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, 'deposit.resolve');
  if (!payload.rentalId || !payload.idempotencyKey || !Array.isArray(payload.chargeIds)) throw new Error('Rental, review key and charges are required.');
  const request = { chargeIds: [...payload.chargeIds].sort(), expectedHeld: payload.expectedHeld, expectedCharges: payload.expectedApplied, reason: payload.reason, ...(payload.includeCredit ? {includeCredit:true,expectedCreditCents:payload.expectedCreditCents} : {}) };
  const { data: prior, error: priorError } = await adminClient!.from('deposit_review_settlements').select('*').eq('id', payload.idempotencyKey).maybeSingle();
  if (priorError) throw priorError;
  if (prior && (prior.rental_id !== payload.rentalId || JSON.stringify(prior.request.chargeIds) !== JSON.stringify(request.chargeIds)
    || prior.request.expectedHeld !== request.expectedHeld || prior.request.expectedCharges !== request.expectedCharges || prior.request.reason !== request.reason || Boolean(prior.request.includeCredit)!==Boolean(request.includeCredit) || prior.request.expectedCreditCents!==request.expectedCreditCents)) throw new Error('Review key belongs to different details.');
  if(payload.includeCredit || payload.recordExternalReturn) await requireAdmin(req,'payment.refund');
  let result = prior?.result;
  if (!result) {
    if (payload.chargeIds.length) await requireAdmin(req, 'charge.manage');
    const { data: allocations, error: allocationError } = await adminClient!.from('rental_deposit_allocations').select('*').eq('holder_rental_id', payload.rentalId);
    if (allocationError) throw allocationError;
    const { data: charges, error: chargeError } = payload.chargeIds.length
      ? await adminClient!.from('rental_charge_items').select('*').eq('rental_id', payload.rentalId).in('id', payload.chargeIds)
      : { data: [], error: null };
    if (chargeError) throw chargeError;
    if (payload.chargeIds.length) for (const a of allocations || []) {
      if (a.payment_provider !== 'stripe' || Number(a.amount_held) <= Number(a.amount_applied) + Number(a.amount_released)) continue;
      if (!a.stripe_payment_intent_id) throw new Error('A deposit has no captured Stripe source.');
      const captures = await stripe!.charges.list({ payment_intent: a.stripe_payment_intent_id, limit: 100 });
      const available = captures.data.filter(c => c.paid && c.captured && c.currency === 'usd').reduce((sum,c) => sum+c.amount-c.amount_refunded,0);
      const { data: sources, error: sourceError } = await adminClient!.from('rental_deposit_allocations').select('amount_held,amount_released').eq('stripe_payment_intent_id',a.stripe_payment_intent_id);
      if (sourceError) throw sourceError;
      if (available < (sources || []).reduce((sum,s) => sum+cents(Number(s.amount_held)-Number(s.amount_released)),0)) throw new Error('Stripe deposit funds changed. Reconcile the payment before deductions.');
      const refunds = await stripe!.refunds.list({payment_intent:a.stripe_payment_intent_id,limit:100}).autoPagingToArray({limit:10000});
      if (refunds.length>=10000 || refunds.some(f=>f.metadata?.deposit_allocation_id===a.id)) throw new Error('A deposit refund already exists. Reconcile it before deductions.');
    }
    if(payload.includeCredit) {
      const {data: credits,error} = await adminClient!.rpc('service_return_credit_sources',{p_rental_id:payload.rentalId});
      if(error) throw error;
      for(const credit of credits || []) {
        if(!credit.available_cents) continue;
        if(!credit.stripe_payment_intent_id) throw new Error('Credit has no verified Stripe payment.');
        const captures=await stripe!.charges.list({payment_intent:credit.stripe_payment_intent_id,limit:100});
        const available=captures.data.filter(c=>c.paid&&c.captured&&c.currency==='usd').reduce((sum,c)=>sum+c.amount-c.amount_refunded,0);
        const needed=Number(credit.available_cents)+(allocations||[]).filter(a=>a.stripe_payment_intent_id===credit.stripe_payment_intent_id).reduce((sum,a)=>sum+cents(Number(a.amount_held)-Number(a.amount_released)),0);
        if(available<needed) throw new Error('Stripe funds changed. Reconcile previous refunds before returning credit.');
      }
    }
    const applied = await adminClient!.rpc('service_apply_deposit_review', { p_id: payload.idempotencyKey, p_rental_id: payload.rentalId, p_actor_id: admin.user.id, p_request: request, p_charges: charges, p_allocations: allocations });
    if (applied.error) throw applied.error;
    result = applied.data;
  }
  const { data: sources, error: sourceError } = await adminClient!.from('rental_deposit_allocations').select('*').eq('holder_rental_id',payload.rentalId);
  if (sourceError) throw sourceError;
  const remaining = (provider: string) => (sources || []).filter(a=>a.payment_provider===provider).reduce((sum,a)=>sum+Math.max(0,Number(a.amount_held)-Number(a.amount_applied)-Number(a.amount_released)),0);
  let refund = null, refundError = null;
  const { data: blockers, error: blockerError } = await adminClient!.rpc('rentmect_deposit_chain_release_blockers', { p_rental_id: payload.rentalId });
  if (blockerError) refundError = 'Review saved. Could not verify refund blockers; retry before returning money.';
  else if (Array.isArray(blockers) && blockers.length) refundError = `Review saved. Resolve: ${blockers.map(b => b.label || b.type || 'pending review').join(', ')}.`;
  if (!refundError && remaining('stripe') > 0) {
    try { refund = await releaseSecurityDeposit(payload.rentalId,'manual',{userId:admin.user.id,reason:payload.reason}); }
    catch (e) { refundError = e instanceof Error ? e.message : 'The refund needs another review.'; }
  }
  if(!refundError && payload.includeCredit) {
    try { await finishReturnCredits(payload.idempotencyKey); } catch(e) { refundError=e instanceof Error?e.message:'Credit refund needs reconciliation.'; }
  }
  if(payload.recordExternalReturn && !refundError) {
    const recorded=await adminClient!.rpc('service_record_return_external',{p_review_id:payload.idempotencyKey,p_actor_id:admin.user.id,p_method:payload.paymentMethod,p_reference:payload.paymentReference||'',p_expected_cents:payload.expectedExternalCents});
    if(recorded.error) throw recorded.error;
  }
  let creditReturns=[];
  if(payload.includeCredit) {
    const read=await adminClient!.from('rental_return_credit_sources').select('*').eq('review_id',payload.idempotencyKey);
    if(read.error) throw read.error;
    creditReturns=read.data||[];
  }
  return {...result,status:'reviewed',externalRemaining:payload.recordExternalReturn&&!refundError?0:remaining('local')+creditReturns.filter(c=>c.provider==='external'&&c.status!=='succeeded').reduce((sum,c)=>sum+Number(c.refund_cents)/100,0),creditReturns,refund,refundError};
}

async function settleDepositCharges(req: Request, payload: CheckoutPayload) {
  const admin = await requireAdmin(req, "deposit.resolve");
  await requireAdmin(req, "charge.manage");
  if (!payload.rentalId || !Array.isArray(payload.chargeIds) || !payload.chargeIds.length) {
    throw new Error("Choose the rental charges to pay from its deposit.");
  }
  if (!Number.isFinite(payload.expectedApplied) || !Number.isFinite(payload.expectedRefund)) {
    throw new Error("Review the deposit settlement amounts before confirming.");
  }
  const activeAttempt = await findActiveAdminInstallment(payload.rentalId);
  if (activeAttempt) throw new Error("Complete or cancel the open payment attempt before settling the deposit.");
  const { data: allocation, error: allocationError } = await adminClient!.from("rental_deposit_allocations")
    .select("id, amount_held, amount_applied, payment_provider, stripe_payment_intent_id")
    .eq("holder_rental_id", payload.rentalId).single();
  if (allocationError || !allocation || allocation.payment_provider !== "stripe" || !allocation.stripe_payment_intent_id) {
    throw new Error("This settlement requires one captured Stripe deposit.");
  }
  if (Number(allocation.amount_applied || 0) === 0) {
    const captures = await stripe!.charges.list({ payment_intent: allocation.stripe_payment_intent_id, limit: 100 });
    const availableCents = captures.data.filter((charge) => charge.paid && charge.captured && charge.currency === "usd")
      .reduce((sum, charge) => sum + charge.amount - charge.amount_refunded, 0);
    if (availableCents < cents(Number(allocation.amount_held))) {
      throw new Error("Stripe no longer holds the complete deposit. Reconcile prior refunds before applying charges.");
    }
    const previousRefunds = await stripe!.refunds.list({ payment_intent: allocation.stripe_payment_intent_id, limit: 100 })
      .autoPagingToArray({ limit: 10000 });
    if (previousRefunds.length >= 10000 || previousRefunds.some((refund) => refund.metadata?.deposit_allocation_id === allocation.id)) {
      throw new Error("A deposit refund already exists in Stripe. Reconcile it before applying charges.");
    }
  }
  const { data: settlement, error } = await adminClient!.rpc("service_apply_deposit_to_charges", {
    p_rental_id: payload.rentalId, p_charge_ids: payload.chargeIds,
    p_expected_applied: payload.expectedApplied, p_expected_refund: payload.expectedRefund,
    p_actor_id: admin.user.id, p_reason: payload.reason || "",
  });
  if (error) throw error;
  try {
    const result = await releaseSecurityDeposit(payload.rentalId, "manual", {
      userId: admin.user.id, email: admin.profile.email || admin.user.email, reason: payload.reason,
    });
    return { ...result, appliedToCharges: settlement.applied };
  } catch (error) {
    // The charge settlement is durable even when Stripe is unavailable. Normal
    // Refund Deposit resumes the same remainder using the same allocation key.
    throw new Error(`Charges were paid from the deposit (${moneyDescription(cents(settlement.applied))}); the remainder refund is not confirmed. Use Refund Deposit to retry. ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function handleApiAction(req: Request) {
  if (!stripe || !supabaseUrl || !serviceRoleKey) {
    return json({ error: "Stripe function is missing Stripe or Supabase secrets." }, 500);
  }
  if (!adminClient) {
    return json({ error: "Service role key is missing from Edge Function secrets." }, 500);
  }

  const payload = await req.json() as CheckoutPayload;
  if (['admin_card_config','admin_card_start','admin_card_resolve'].includes(payload.action || ''))
    return json(await adminCardPayment(req,payload));
  if (['admin_create_allocated_stripe','admin_charge_allocated_stripe','admin_cancel_allocated_stripe'].includes(payload.action || '')) return json(await allocatedStripePayment(req,payload));
  if (payload.action === "apply_booking_discount") {
    const user = await getUser(req);
    if (!user || !payload.rentalId || !payload.discountCode) throw new Error("Sign in and enter a reservation discount code.");
    const {data:rental,error} = await loadBookingForCheckout(payload.rentalId);
    if (error || !rental || rental.user_id !== user.id) throw new Error("Rental not found.");
    if (rental.stripe_checkout_session_id && !rental.discount_code) {
      const previous = await stripe.checkout.sessions.retrieve(rental.stripe_checkout_session_id);
      if (previous.metadata?.rental_id !== rental.id || previous.metadata?.target_type !== "rental" ||
          previous.payment_status !== "unpaid" || previous.status === "complete") {
        throw new Error("This reservation payment cannot be changed.");
      }
      if (previous.status === "open") await stripe.checkout.sessions.expire(previous.id);
      const cleared = await adminClient.from("rentals").update({stripe_checkout_session_id:null})
        .eq("id",rental.id).eq("stripe_checkout_session_id",previous.id);
      if (cleared.error) throw cleared.error;
    }
    const result = await authenticatedClient(req).rpc("apply_customer_discount_to_rental", {
      p_rental_id:rental.id, p_code:payload.discountCode,
    });
    if (result.error) throw new Error(result.error.message);
    return json(result.data);
  }
  if (payload.action === 'review_deposit') return json(await reviewDeposit(req,payload));
  if (payload.action === "release_due_deposits") {
    const suppliedSecret = req.headers.get("x-rentmect-deposit-secret") || "";
    if (!depositReleaseSecret || suppliedSecret !== depositReleaseSecret) {
      return json({ error: "Invalid deposit-release scheduler secret." }, 401);
    }
    return json(await releaseDueSecurityDeposits());
  }

  if (payload.action === "cancel_before_pickup_refund_deposit") {
    return json(await cancelBeforePickupAndRefundDeposit(req, payload));
  }

  if (payload.action === "deduct_deposit_charges") {
    return json(await deductDepositCharges(req, payload));
  }

  if (payload.action === "settle_deposit_charges") {
    return json(await settleDepositCharges(req, payload));
  }

  if (payload.action === "release_deposit") {
    if (!payload.rentalId) return json({ error: "Rental id is required." }, 400);
    const admin = await requireAdmin(req, "deposit.resolve");
    const result = await releaseSecurityDeposit(payload.rentalId, "manual", {
      userId: admin.user.id,
      email: admin.profile.email || admin.user.email,
      reason: payload.reason || null,
    });
    return json(result);
  }

  if (payload.action === "refund_rental_payment") {
    return json(await refundRentalPayment(req, payload));
  }

  if (payload.action === "admin_charge_saved_card") {
    return json(await chargeSavedCard(req, payload));
  }

  if (payload.action === "admin_waive_rental_charge") {
    return json(await waiveRentalCharge(req, payload));
  }

  if (["admin_record_external_payment", "admin_cancel_external_payment"].includes(payload.action || "")) {
    return json(await recordCombinedExternalPayment(req, payload));
  }
  if (["admin_record_external_tolls", "admin_cancel_external_tolls"].includes(payload.action || "")) {
    return json(await recordExternalTollPayment(req, payload));
  }
  if (payload.action === "admin_record_external_charge") {
    return json(await recordExternalRentalCharge(req, payload));
  }

  if (payload.action === "admin_apply_manual_discount") {
    return json(await applyAdminManualDiscount(req, payload));
  }

  if (payload.action === "admin_apply_rental_amendment" || payload.action === "admin_apply_vehicle_swap" || payload.action === "admin_apply_rental_extension" || payload.action === "admin_apply_rental_extension_revision") {
    return json(await applyAdminRentalAmendment(req, payload));
  }

  if (payload.action === "admin_record_external_balance") {
    return json(await recordAdminExternalBalance(req, payload));
  }

  if (payload.action === "admin_create_installment_checkout") {
    return json(await createAdminStripeInstallmentCheckout(req, payload));
  }

  if (payload.action === "admin_create_charge_checkout") {
    return json(await createAdminRentalChargeCheckout(req, payload));
  }

  if (payload.action === "admin_create_extension_checkout") {
    return json(await createAdminExtensionCheckout(req, payload));
  }

  if (payload.action === "merchant_create_checkout") {
    if (!payload.rentalId) return json({ error: "Rental id is required." }, 400);
    const rental = await requireMerchantRental(adminClient, req, payload.rentalId);
    const portal = (Deno.env.get("RENTMECT_CLIENT_PORTAL_URL") || "https://login.rentmect.com").replace(/\/$/, "");
    return json(await createRentalCheckout(req, {
      ...payload,
      successUrl: `${portal}/?adminRental=${rental.id}&payment=stripe_success`,
      cancelUrl: `${portal}/?merchant=carcraft`,
    }, rental.user_id, true));
  }

  if (payload.action === "admin_create_checkout") {
    if (!payload.rentalId) return json({ error: "Rental id is required." }, 400);
    await requireAdmin(req, "payment.collect");
    const { data: rental, error } = await adminClient
      .from("rentals")
      .select("user_id")
      .eq("id", payload.rentalId)
      .single();
    if (error || !rental?.user_id) return json({ error: error?.message || "Rental customer not found." }, 404);
    const { data: customerAuth, error: customerAuthError } = await adminClient.auth.admin.getUserById(rental.user_id);
    if (customerAuthError || !customerAuth.user) return json({ error: "Payment cannot be started for a deleted customer account." }, 409);
    const missing=await missingBookingSteps(payload.rentalId);
    if(missing.length) {
      const {data:parts,error:dueError}=await adminClient.rpc('rentmect_payment_due_parts',{p_rental_id:payload.rentalId});
      if(dueError || !parts?.bookingDueCents) throw new HttpError('No outstanding rental balance. Refresh the reservation.',409);
      return json(await createAdminStripeInstallmentCheckout(req,{...payload,amountCents:parts.bookingDueCents}));
    }
    return json(await createRentalCheckout(req, payload, rental.user_id, true));
  }

  if (payload.action === "prepare_booking_checkout") {
    const user = await getUser(req);
    if (!user?.id) throw new HttpError("Sign in to prepare checkout.", 401);
    assertPaymentCreationEnabled();
    await prepareBookingDuringIdentity(req, payload, user);
    return json({prepared:true});
  }

  if (payload.action === "create_identity_verification") {
    return json(await handleIdentityVerification(req, payload, true));
  }

  if (payload.action === "get_identity_verification") {
    return json(await handleIdentityVerification(req, payload, false));
  }

  if (payload.action === "confirm_checkout") {
    return json(await confirmCheckout(req, payload));
  }

  if (payload.action && payload.action !== "create_checkout") {
    return json({ error: "Unsupported Stripe action." }, 400);
  }

  const user = await getUser(req);
  if (!user?.id) return json({ error: "You must be signed in to start checkout." }, 401);

  if(payload.balanceItems!==undefined)return json(await createCustomerBalance(req,payload,user));
  await checkCustomerLink(payload,user.id);
  const result = payload.targetType === "extension"
    ? await createExtensionCheckout(req, payload, user.id, user.email)
    : payload.targetType === "charge"
      ? await createRentalChargeCheckout(req, payload, user.id, user.email)
      : await createRentalCheckout(req, payload, user.id, false, user.email);

  // Do not replace a hosted staff link with a second, inline session.
  if ("hostedCheckout" in result && result.hostedCheckout) return json(result);
  if (payload.presentation === "inline" && "url" in result && "sessionId" in result && result.sessionId) {
    return json(await inlineOwnedCollection(result.sessionId,user,checkoutUrls(req,payload).successUrl));
  }
  return json(result);
}

async function handleWebhook(req: Request) {
  if (!stripe || !stripeWebhookSecret || !supabaseUrl || !serviceRoleKey) {
    return json({ error: "Stripe webhook is missing required secrets." }, 500);
  }
  if (!adminClient) {
    return json({ error: "Service role key is missing from Edge Function secrets." }, 500);
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) return json({ error: "Missing Stripe signature." }, 400);

  const payload = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(payload, signature, stripeWebhookSecret);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Invalid Stripe webhook signature." }, 400);
  }

  const allocatedObject = event.data.object as unknown as {metadata?:Record<string,string>};
  if(allocatedObject.metadata?.target_type==="customer_balance"){
    const meta=allocatedObject.metadata;
    if(!["checkout.session.completed","checkout.session.async_payment_succeeded","checkout.session.expired"].includes(event.type))
      return json({received:true,ignored:true});
    const id=(event.data.object as Stripe.Checkout.Session).id;
    try{
      const session=await stripe.checkout.sessions.retrieve(id,{expand:["payment_intent.latest_charge"]});
      if(session.status==="expired" && session.payment_status==="unpaid") {
        await closeTollCollectionPaths(stripe,[{stripe_checkout_session_id:id}]);
        await releaseBalanceReservation(meta.receipt_id,id);
      } else if(session.payment_status==="paid")await confirmBalanceSession(session);
      return json({received:true});
    }catch(error){
      await openReconciliationIssue({dedupeKey:"customer-balance:"+meta.receipt_id,issueType:"payment_reconciliation",
        stripeEventId:event.id,targetType:"rental",targetId:meta.rental_id,rentalId:meta.rental_id,
        errorMessage:error instanceof Error?error.message:String(error),payload:event as unknown as Record<string,unknown>});
      return json({error:"Balance confirmation queued for review."},500);
    }
  }
  if (allocatedObject.metadata?.target_type === 'allocated_payment') {
    const metadata=allocatedObject.metadata;
    try {
      if(event.type==='checkout.session.completed') {
        const session=event.data.object as Stripe.Checkout.Session;
        if(session.payment_status!=='paid')return json({received:true,pending:true});
        const intent=typeof session.payment_intent==='string'?session.payment_intent:session.payment_intent?.id||'';
        return json({received:true,result:await confirmAllocatedStripe(metadata.receipt_id,session.id,intent,session.amount_total||0,session.currency||'usd')});
      }
      if(event.type==='payment_intent.succeeded') {
        const intent=event.data.object as Stripe.PaymentIntent;
        const {data:receipt,error}=await adminClient.from('external_payment_receipts').select('stripe_checkout_session_id').eq('id',metadata.receipt_id).single();
        if(error)throw error;
        return json({received:true,result:await confirmAllocatedStripe(metadata.receipt_id,receipt.stripe_checkout_session_id,intent.id,intent.amount_received,intent.currency)});
      }
      return json({received:true,ignored:event.type});
    } catch(error) {
      await openReconciliationIssue({dedupeKey:`allocated-receipt:${metadata.receipt_id}`,issueType:'payment_reconciliation',stripeEventId:event.id,targetType:'rental',targetId:metadata.rental_id,rentalId:metadata.rental_id,errorMessage:error instanceof Error?error.message:String(error),payload:event as unknown as Record<string,unknown>});
      return json({error:'Stripe payment confirmation is queued for recovery.',reconciliationQueued:true},500);
    }
  }

  if (event.type.startsWith("identity.verification_session.")) {
    const verificationSession = event.data.object as Stripe.Identity.VerificationSession;
    const userId = verificationSession.metadata?.user_id || verificationSession.client_reference_id || "";
    if (!userId || verificationSession.metadata?.purpose !== "renter_identity") {
      return json({ received: true, ignored: "unrelated_identity_verification" });
    }
    const { data: profile } = await adminClient
      .from("profiles")
      .select("stripe_identity_verification_session_id")
      .eq("id", userId)
      .single();
    if (profile?.stripe_identity_verification_session_id !== verificationSession.id) {
      return json({ received: true, ignored: "superseded_identity_verification" });
    }
    const identityResult = verificationSession.status === "verified"
      ? await retrieveIdentitySessionForComparison(verificationSession.id, userId)
      : { session: verificationSession, sensitiveResultsAvailable: true, reused: false };
    if (identityResult.reused) {
      return json({ received: true, identityStatus: "verified", verified: true });
    }
    if (verificationSession.status === "verified" && !identityResult.sensitiveResultsAvailable) {
      const configurationState = await markIdentityResultsAccessRequired(userId, identityResult.session);
      return json({
        received: true,
        identityStatus: configurationState.status,
        verified: false,
        submissionReceived: true,
        errorCode: configurationState.errorCode,
      });
    }
    const hydratedSession = identityResult.session;
    const identityState = await updateIdentityState(userId, hydratedSession);
    await writeIdentityAudit(`identity_verification.${identityState.status}`, userId, verificationSession.id, identityState.status);
    return json({
      received: true,
      identityStatus: identityState.status,
      verified: identityState.verified,
      nameMatched: identityState.nameMatched,
      dateOfBirthMatched: identityState.dateOfBirthMatched,
      errorCode: identityState.errorCode,
    });
  }

  if (event.type === "charge.dispute.created") {
    const dispute = event.data.object as Stripe.Dispute;
    const charge = typeof dispute.charge === "string"
      ? await stripe.charges.retrieve(dispute.charge)
      : dispute.charge;
    const paymentIntentId = typeof charge?.payment_intent === "string"
      ? charge.payment_intent
      : charge?.payment_intent?.id || "";

    let rentalId = "";
    if (paymentIntentId) {
      const { data: rental } = await adminClient
        .from("rentals")
        .select("id")
        .or(`stripe_payment_intent_id.eq.${paymentIntentId},stripe_deposit_intent_id.eq.${paymentIntentId}`)
        .limit(1)
        .maybeSingle();
      rentalId = rental?.id || "";

      if (!rentalId) {
        const { data: chargeItem } = await adminClient
          .from("rental_charge_items")
          .select("rental_id")
          .eq("stripe_payment_intent_id", paymentIntentId)
          .limit(1)
          .maybeSingle();
        rentalId = chargeItem?.rental_id || "";
      }
    }

    if (!rentalId) {
      return json({ received: true, ignored: "unmatched_chargeback" });
    }

    const dedupeKey = `chargeback_created:${dispute.id}`;
    const { error } = await adminClient
      .from("admin_notification_events")
      .upsert({
        event_type: "chargeback_created",
        source_id: rentalId,
        rental_id: rentalId,
        dedupe_key: dedupeKey,
        metadata: {
          dispute_id: dispute.id,
          payment_intent_id: paymentIntentId,
          amount: Number(dispute.amount || 0) / 100,
          currency: dispute.currency,
          reason: dispute.reason,
          status: dispute.status,
        },
      }, {
        onConflict: "dedupe_key",
        ignoreDuplicates: true,
      });
    if (error) return json({ error: error.message }, 500);
    return json({ received: true, chargebackQueued: true });
  }

  if (["refund.created", "refund.updated", "refund.failed"].includes(event.type)) {
    const refund = event.data.object as Stripe.Refund;
    if(refund.metadata?.refund_type==='return_credit') {
      const latest=await stripe!.refunds.retrieve(refund.id);
      if (!latest.metadata?.return_review_id || !latest.metadata.credit_source_id) {
        throw new Error('Missing return credit reference on Stripe refund.');
      }
      const saved=await adminClient!.from('rental_return_credit_sources').update({stripe_refund_id:latest.id,status:latest.status||'pending',returned_at:latest.status==='succeeded'?new Date().toISOString():null})
        .eq('review_id',latest.metadata.return_review_id).eq('source_receipt_id',latest.metadata.credit_source_id)
        .neq('status','succeeded').eq('provider','stripe').eq('refund_cents',latest.amount).eq('stripe_payment_intent_id',await paymentIntentForRefund(latest));
      if(saved.error) throw saved.error;
      return json({received:true});
    }
    const rentalId = refund.metadata?.rental_id || "";
    const refundType = refund.metadata?.refund_type || "";
    const paymentIntentId = await paymentIntentForRefund(refund);
    if (rentalId && refund.metadata?.refund_type === "rental_payment") {
      const refundRequestId = refund.metadata?.refund_request_id || "";
      if (!paymentIntentId) {
        await openReconciliationIssue({
          dedupeKey: `refund:${refund.id}`,
          issueType: "refund_reconciliation",
          stripeEventId: event.id,
          refundId: refund.id,
          targetType: "rental",
          targetId: rentalId,
          rentalId,
          amountCents: refund.amount,
          currency: refund.currency,
          errorMessage: "Stripe refund is missing its payment intent.",
        });
        return json({ received: true, reconciliationQueued: true });
      }
      await recordRefundLedger({
        refund,
        rentalId,
        paymentIntentId,
        sourceType: "admin_rental_payment",
        reason: refund.metadata?.reason || "Rental payment refund processed through Stripe.",
        stripeEventId: event.id,
        ledgerId: refundRequestId,
      });
      return json({ received: true, refundStatus: refund.status });
    }

    if (["expired_reservation", "expired_extension"].includes(refundType)) {
      const matched = await matchRefundPaymentIntent(paymentIntentId);
      const matchedRentalId = rentalId || matched?.rentalId || "";
      const extensionRequestId = refund.metadata?.extension_request_id || matched?.extensionRequestId || "";
      if (!matchedRentalId || !paymentIntentId) {
        await openReconciliationIssue({
          dedupeKey: `refund:${refund.id}`,
          issueType: "expired_checkout_refund_reconciliation",
          stripeEventId: event.id,
          checkoutSessionId: refund.metadata?.checkout_session_id || "",
          paymentIntentId,
          refundId: refund.id,
          targetType: refundType === "expired_extension" ? "extension" : "rental",
          targetId: extensionRequestId || rentalId,
          rentalId: matchedRentalId,
          extensionRequestId,
          amountCents: refund.amount,
          currency: refund.currency,
          errorMessage: "Expired-checkout refund could not be matched to a rental ledger.",
        });
        return json({ received: true, reconciliationQueued: true });
      }
      await recordRefundLedger({
        refund,
        rentalId: matchedRentalId,
        paymentIntentId,
        sourceType: refundType,
        reason: refundType === "expired_extension"
          ? "Automatic refund for an extension payment received after its deadline."
          : "Automatic refund for a reservation payment received after its deadline.",
        stripeEventId: event.id,
        extensionRequestId,
      });
      await upsertReconciliationIssue({
        dedupeKey: `checkout:${refund.metadata?.checkout_session_id || refund.id}`,
        issueType: "expired_checkout_refund",
        status: "refunded",
        stripeEventId: event.id,
        checkoutSessionId: refund.metadata?.checkout_session_id || "",
        paymentIntentId,
        refundId: refund.id,
        targetType: refundType === "expired_extension" ? "extension" : "rental",
        targetId: extensionRequestId || matchedRentalId,
        rentalId: matchedRentalId,
        extensionRequestId,
        amountCents: refund.amount,
        currency: refund.currency,
      });
      return json({ received: true, refundStatus: refund.status, ledgerRecorded: true });
    }

    if (rentalId && refundType === "security_deposit") {
      const allocationId = refund.metadata?.deposit_allocation_id || "";
      if (allocationId) {
        const { data: allocation } = await adminClient
          .from("rental_deposit_allocations")
          .select("amount_held")
          .eq("id", allocationId)
          .eq("holder_rental_id", rentalId)
          .single();
        await updateAllocationRefundState(
          rentalId,
          allocationId,
          refund,
          cents(Number(allocation?.amount_held || 0)),
        );
      } else {
        const { data: rental } = await adminClient
          .from("rentals")
          .select("security_deposit")
          .eq("id", rentalId)
          .single();
        await updateRefundState(rentalId, refund, cents(Number(rental?.security_deposit || 0)));
      }
      await writeDepositAudit({
        action: `security_deposit.${String(refund.status || "updated")}`,
        rentalId,
        metadata: { stripe_event_id: event.id, refund_id: refund.id, refund_status: refund.status },
      });
      return json({ received: true, refundStatus: refund.status });
    }

    // Refunds created manually in Stripe often contain no Rent Me CT metadata.
    // Match them by the immutable PaymentIntent, record them in the normal
    // refund ledger, and require an admin classification review rather than
    // silently changing rental/deposit accounting.
    const matched = await matchRefundPaymentIntent(paymentIntentId);
    if (matched?.rentalId && paymentIntentId) {
      await recordRefundLedger({
        refund,
        rentalId: matched.rentalId,
        paymentIntentId,
        sourceType: "stripe_manual_review",
        reason: "Stripe Dashboard refund; review rental and deposit classification.",
        stripeEventId: event.id,
        extensionRequestId: matched.extensionRequestId,
      });
    }
    await openReconciliationIssue({
      dedupeKey: `refund:${refund.id}`,
      issueType: matched ? "manual_refund_review" : "unmatched_refund",
      stripeEventId: event.id,
      paymentIntentId,
      refundId: refund.id,
      targetType: matched?.targetType || "unknown",
      targetId: matched?.targetId,
      rentalId: matched?.rentalId,
      extensionRequestId: matched?.extensionRequestId,
      amountCents: refund.amount,
      currency: refund.currency,
      errorMessage: matched
        ? "Manual Stripe refund requires rental/deposit classification review."
        : "Stripe refund could not be matched to a Rent Me CT payment.",
      payload: { stripe_refund_status: refund.status, stripe_refund_reason: refund.reason || null },
    });
    return json({ received: true, reconciliationQueued: true, ledgerRecorded: Boolean(matched) });
  }

  if (["payment_intent.succeeded", "payment_intent.payment_failed"].includes(event.type)) {
    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const chargeId = paymentIntent.metadata?.charge_id || "";
    const isAdminSavedCardCharge = paymentIntent.metadata?.target_type === "charge"
      && paymentIntent.metadata?.collection_method === "admin_saved_card";
    if (!chargeId || !isAdminSavedCardCharge) {
      return json({ received: true, ignored: "unrelated_payment_intent" });
    }
    if (event.type === "payment_intent.payment_failed") {
      await adminClient.from("rental_charge_items").update({
        status: "failed",
        stripe_payment_intent_id: paymentIntent.id,
        last_admin_charge_error: paymentIntent.last_payment_error?.message || "Stripe reported that the saved-card payment failed.",
        updated_at: new Date().toISOString(),
      }).eq("id", chargeId).neq("status", "paid");
      return json({ received: true, chargeStatus: "failed" });
    }
    const { data: savedCardCharge } = await adminClient
      .from("rental_charge_items")
      .select("rental_id")
      .eq("id", chargeId)
      .maybeSingle();
    const savedCardIssueBase = {
      dedupeKey: `payment-intent:${paymentIntent.id}`,
      issueType: "payment_reconciliation",
      stripeEventId: event.id,
      paymentIntentId: paymentIntent.id,
      targetType: "charge" as const,
      targetId: chargeId,
      rentalId: savedCardCharge?.rental_id,
      amountCents: paymentIntent.amount_received || paymentIntent.amount,
      currency: paymentIntent.currency || "usd",
      payload: event as unknown as Record<string, unknown>,
    };
    await upsertReconciliationIssue({ ...savedCardIssueBase, status: "processing" });
    const { data, error } = await adminClient.rpc("record_stripe_rental_charge_payment", {
      p_charge_id: chargeId,
      p_checkout_session_id: `off_session:${paymentIntent.id}`,
      p_payment_intent_id: paymentIntent.id,
      p_amount_total: paymentIntent.amount_received || paymentIntent.amount,
      p_currency: paymentIntent.currency || "usd",
    });
    if (error) {
      await openReconciliationIssue({ ...savedCardIssueBase, errorMessage: error.message });
      return json({ error: error.message, reconciliationQueued: true }, 500);
    }
    await upsertReconciliationIssue({ ...savedCardIssueBase, status: "resolved" });
    return json({ received: true, result: data });
  }

  if (event.type !== "checkout.session.completed") {
    return json({ received: true, ignored: event.type });
  }

  const session = event.data.object as Stripe.Checkout.Session;
  if (session.payment_status !== "paid") {
    return json({ received: true, ignored: "checkout_not_paid" });
  }

  const targetType = session.metadata?.target_type || "";
  const targetId = targetType === "extension"
    ? session.metadata?.extension_request_id
    : targetType === "charge"
      ? session.metadata?.charge_id
      : session.metadata?.rental_id;
  const checkoutPaymentIntentId = typeof session.payment_intent === "string"
    ? session.payment_intent
    : session.payment_intent?.id || "";
  const webhookIssueBase = {
    dedupeKey: `checkout:${session.id}`,
    issueType: "payment_reconciliation",
    stripeEventId: event.id,
    checkoutSessionId: session.id,
    paymentIntentId: checkoutPaymentIntentId,
    targetType: (["rental", "extension", "charge"].includes(targetType) ? targetType : "unknown") as "rental" | "extension" | "charge" | "unknown",
    targetId,
    rentalId: targetType === "rental" ? targetId : undefined,
    extensionRequestId: targetType === "extension" ? targetId : undefined,
    amountCents: session.amount_total || 0,
    currency: session.currency || "usd",
    payload: event as unknown as Record<string, unknown>,
  };

  if (!targetId || !["rental", "extension", "charge"].includes(targetType)) {
    await openReconciliationIssue({
      ...webhookIssueBase,
      errorMessage: "Paid Stripe Checkout is missing Rent Me CT metadata.",
    });
    return json({ received: true, reconciliationQueued: true });
  }

  await upsertReconciliationIssue({ ...webhookIssueBase, status: "processing" });

  if (targetType === "rental") {
    const { data: deadlineRental, error: deadlineError } = await adminClient
      .from("rentals")
      .select("id, user_id, status, payment_status, checkout_expires_at, payment_due_at, stripe_checkout_session_id")
      .eq("id", targetId)
      .single();
    if (deadlineError || !deadlineRental) {
      await openReconciliationIssue({
        ...webhookIssueBase,
        errorMessage: deadlineError?.message || "Rental not found for paid checkout.",
      });
      return json({ received: true, reconciliationQueued: true });
    }
    if (
      String(deadlineRental.payment_status || "").toLowerCase() === "paid" &&
      deadlineRental.stripe_checkout_session_id === session.id
    ) {
      await upsertReconciliationIssue({ ...webhookIssueBase, status: "resolved" });
      return json({ received: true, alreadyRecorded: true, targetType, targetId });
    }

    const deadlineValue = deadlineRental.payment_due_at || deadlineRental.checkout_expires_at;
    const deadlineMs = deadlineValue ? new Date(deadlineValue).getTime() : 0;
    const paidAfterDeadline = Boolean(deadlineMs && event.created * 1000 > deadlineMs);
    const reservationClosed = String(deadlineRental.status || "").toLowerCase() === "cancelled";

    if (
      String(deadlineRental.payment_status || "").toLowerCase() !== "paid" &&
      (paidAfterDeadline || reservationClosed)
    ) {
      const paymentIntentId = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || "";
      if (!paymentIntentId) {
        return json({ error: "Expired checkout was paid but has no refundable payment intent." }, 500);
      }

      const refund = await stripe!.refunds.create({
        payment_intent: paymentIntentId,
        reason: "requested_by_customer",
        metadata: {
          refund_type: "expired_reservation",
          rental_id: targetId,
          checkout_session_id: session.id,
        },
      }, { idempotencyKey: `expired-rental-checkout-${session.id}` });

      await recordRefundLedger({
        refund,
        rentalId: targetId,
        paymentIntentId,
        sourceType: "expired_reservation",
        reason: "Automatic refund for a reservation payment received after its deadline.",
        stripeEventId: event.id,
      });

      await adminClient.from("rentals").update({
        status: "cancelled",
        cancellation_reason: "Stripe payment completed after the reservation deadline; payment automatically refunded.",
        cancelled_at: new Date().toISOString(),
        stripe_checkout_session_id: session.id,
        stripe_payment_intent_id: paymentIntentId,
        payment_provider: "stripe",
        checkout_expires_at: null,
        payment_due_at: null,
      }).eq("id", targetId);

      await adminClient.from("stripe_webhook_events").upsert({
        id: event.id,
        event_type: event.type,
        target_type: "rental",
        rental_id: targetId,
        payload: event as unknown as Record<string, unknown>,
      }, { onConflict: "id", ignoreDuplicates: true });

      await adminClient.from("rental_audit_events").insert({
        rental_id: targetId,
        user_id: deadlineRental.user_id,
        actor_id: null,
        event_type: "expired_checkout_auto_refunded",
        event_payload: {
          stripe_event_id: event.id,
          checkout_session_id: session.id,
          payment_intent_id: paymentIntentId,
          refund_id: refund.id,
          refund_status: refund.status,
          deadline: deadlineValue,
        },
      });

      await upsertReconciliationIssue({
        ...webhookIssueBase,
        issueType: "expired_checkout_refund",
        refundId: refund.id,
        status: "refunded",
      });

      return json({
        received: true,
        expired: true,
        automaticallyRefunded: true,
        refundId: refund.id,
        refundStatus: refund.status,
      });
    }
  }

  if (targetType === "extension") {
    const { data: deadlineExtension, error: deadlineError } = await adminClient
      .from("rental_extension_requests")
      .select("id, rental_id, user_id, status, payment_status, payment_due_at, stripe_checkout_session_id")
      .eq("id", targetId)
      .single();
    if (deadlineError || !deadlineExtension) {
      await openReconciliationIssue({
        ...webhookIssueBase,
        errorMessage: deadlineError?.message || "Extension request not found for paid checkout.",
      });
      return json({ received: true, reconciliationQueued: true });
    }
    if (
      String(deadlineExtension.payment_status || "").toLowerCase() === "paid" &&
      deadlineExtension.stripe_checkout_session_id === session.id
    ) {
      await upsertReconciliationIssue({
        ...webhookIssueBase,
        rentalId: deadlineExtension.rental_id,
        status: "resolved",
      });
      return json({ received: true, alreadyRecorded: true, targetType, targetId });
    }
    const deadlineMs = deadlineExtension.payment_due_at
      ? new Date(deadlineExtension.payment_due_at).getTime()
      : 0;
    const paidAfterDeadline = Boolean(deadlineMs && event.created * 1000 > deadlineMs);
    const requestClosed = ["cancelled", "rejected"].includes(String(deadlineExtension.status || "").toLowerCase());
    if (
      String(deadlineExtension.payment_status || "").toLowerCase() !== "paid" &&
      (paidAfterDeadline || requestClosed)
    ) {
      const paymentIntentId = typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id || "";
      if (!paymentIntentId) {
        return json({ error: "Expired extension checkout has no refundable payment intent." }, 500);
      }
      const refund = await stripe!.refunds.create({
        payment_intent: paymentIntentId,
        reason: "requested_by_customer",
        metadata: {
          refund_type: "expired_extension",
          extension_request_id: targetId,
          checkout_session_id: session.id,
        },
      }, { idempotencyKey: `expired-extension-checkout-${session.id}` });
      await recordRefundLedger({
        refund,
        rentalId: deadlineExtension.rental_id,
        paymentIntentId,
        sourceType: "expired_extension",
        reason: "Automatic refund for an extension payment received after its deadline.",
        stripeEventId: event.id,
        extensionRequestId: targetId,
      });
      await adminClient.from("rental_extension_requests").update({
        status: "cancelled",
        payment_due_at: null,
        stripe_checkout_session_id: session.id,
        stripe_payment_intent_id: paymentIntentId,
      }).eq("id", targetId);
      await adminClient.rpc("release_extension_calendar_hold", { p_extension_request_id: targetId });
      await adminClient.from("stripe_webhook_events").upsert({
        id: event.id,
        event_type: event.type,
        target_type: "extension",
        extension_request_id: targetId,
        payload: event as unknown as Record<string, unknown>,
      }, { onConflict: "id", ignoreDuplicates: true });
      await adminClient.from("rental_audit_events").insert({
        rental_id: deadlineExtension.rental_id,
        user_id: deadlineExtension.user_id,
        actor_id: null,
        event_type: "expired_extension_checkout_auto_refunded",
        event_payload: {
          extension_request_id: targetId,
          stripe_event_id: event.id,
          refund_id: refund.id,
          refund_status: refund.status,
        },
      });
      await upsertReconciliationIssue({
        ...webhookIssueBase,
        issueType: "expired_checkout_refund",
        rentalId: deadlineExtension.rental_id,
        refundId: refund.id,
        status: "refunded",
      });
      return json({
        received: true,
        expired: true,
        automaticallyRefunded: true,
        refundId: refund.id,
        refundStatus: refund.status,
      });
    }
  }

  if (targetType === "charge") {
    const stripeCustomerId = typeof session.customer === "string" ? session.customer : session.customer?.id || "";
    const { data: chargeRecord } = await adminClient
      .from("rental_charge_items")
      .select("rental_id")
      .eq("id", targetId)
      .maybeSingle();
    const { data, error } = await adminClient.rpc("record_stripe_rental_charge_payment", {
      p_charge_id: targetId,
      p_checkout_session_id: session.id,
      p_payment_intent_id: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || "",
      p_amount_total: session.amount_total || 0,
      p_currency: session.currency || "usd",
    });
    if (error) {
      await openReconciliationIssue({
        ...webhookIssueBase,
        rentalId: chargeRecord?.rental_id,
        errorMessage: error.message,
      });
      return json({ error: error.message, reconciliationQueued: true }, 500);
    }
    if (stripeCustomerId) {
      await adminClient.from("rental_charge_items").update({ stripe_customer_id: stripeCustomerId }).eq("id", targetId);
    }
    await upsertReconciliationIssue({
      ...webhookIssueBase,
      rentalId: chargeRecord?.rental_id,
      status: "resolved",
    });
    return json({ received: true, result: data });
  }

  const { data, error } = await adminClient.rpc("record_stripe_checkout_payment", {
    p_event_id: event.id,
    p_event_type: event.type,
    p_target_type: targetType,
    p_target_id: targetId,
    p_checkout_session_id: session.id,
    p_payment_intent_id: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id || "",
    p_customer_id: typeof session.customer === "string" ? session.customer : session.customer?.id || "",
    p_amount_total: session.amount_total || 0,
    p_currency: session.currency || "usd",
    p_payload: event as unknown as Record<string, unknown>,
  });

  if (error) {
    const reconciliationRentalId = targetType === "extension"
      ? (await adminClient.from("rental_extension_requests").select("rental_id").eq("id", targetId).maybeSingle()).data?.rental_id
      : targetId;
    await openReconciliationIssue({
      ...webhookIssueBase,
      rentalId: reconciliationRentalId,
      errorMessage: error.message,
    });
    return json({ error: error.message, reconciliationQueued: true }, 500);
  }
  if (targetType === "rental") {
    await adminClient
      .from("rentals")
      .update({ checkout_expires_at: null })
      .eq("id", targetId);
  }
  const resolvedRentalId = targetType === "extension"
    ? (await adminClient.from("rental_extension_requests").select("rental_id").eq("id", targetId).maybeSingle()).data?.rental_id
    : targetId;
  await upsertReconciliationIssue({
    ...webhookIssueBase,
    rentalId: resolvedRentalId,
    status: "resolved",
  });
  return json({ received: true, result: data });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ error: "POST required." }, 405);
  }

  try {
    const pathname = new URL(req.url).pathname;
    // Stripe may be configured with either the function base URL or the
    // explicit /webhook route. A valid Stripe signature is the authoritative
    // signal, and prevents a successful charge from being mistaken for an
    // unauthenticated customer API request.
    if (pathname.endsWith("/webhook") || req.headers.has("stripe-signature")) {
      return await handleWebhook(req);
    }
    return await handleApiAction(req);
  } catch (error) {
    console.error("stripe-web-hook error", error);
    return json(
      { error: publicApiErrorMessage(error) },
      error instanceof HttpError ? error.status : 500,
    );
  }
});
