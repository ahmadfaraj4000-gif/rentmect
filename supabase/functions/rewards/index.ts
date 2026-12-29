import {
  adminClient,
  normalizeUSPhone,
  twilioVerifyRequest,
  corsHeaders,
} from "../_shared/phone-verification.ts";
import { type, sign, push } from "./pass.ts";
import { googleCard, googleEnabled } from "./google.ts";
const db = adminClient!;
const headers = { ...corsHeaders, "Cache-Control": "no-store" };
const send = (body: unknown, status = 200) =>
  Response.json(body, { status, headers });
const empty = (status = 200) => new Response(null, { status, headers });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
async function limited(key: string, max: number) {
  const { data } = await db.rpc("reward_throttle", { k: key, lim: max });
  return !data;
}
async function card(mid: string) {
  const { data, error } = await db.rpc("reward_card", { mid });
  if (error || !data) throw Error("Unavailable");
  return data;
}
async function wallet(m: { id: string; pass_token: string; changed: string }) {
  return new Response(sign(await card(m.id), m.pass_token), {
    headers: {
      ...headers,
      "Content-Type": "application/vnd.apple.pkpass",
      "Content-Disposition": 'attachment; filename="RentMe.pkpass"',
      "Last-Modified": new Date(m.changed).toUTCString(),
    },
  });
}
async function handler(req: Request) {
  const u = new URL(req.url),
    path = u.pathname.split("/rewards/").pop()!,
    method = req.method;
  if (method === "OPTIONS") return empty();
  if (path.startsWith("v1/")) {
    const [, kind, device, part, passType, serial] = path.split("/");
    if (kind === "log") return empty();
    if (
      kind === "devices" &&
      part === "registrations" &&
      passType === type &&
      device.length <= 160
    ) {
      if (!serial && method === "GET") {
        const { data, error } = await db
          .from("reward_devices")
          .select("member,reward_members(changed)")
          .eq("device", device);
        if (error) return empty(503);
        const since = u.searchParams.get("passesUpdatedSince") || "";
        const rows = (data || [])
          .map((d: any) => ({ id: d.member, tag: d.reward_members.changed }))
          .filter((d) => d.tag > since);
        return rows.length
          ? send({
              serialNumbers: rows.map((d) => d.id),
              lastUpdated: rows
                .map((d) => d.tag)
                .sort()
                .pop(),
            })
          : empty(204);
      }
    } else if (!(kind === "passes" && device === type && method === "GET"))
      return empty(404);
    const id = kind === "passes" ? part : serial;
    if (!uuid.test(id)) return empty(404);
    const { data: m } = await db
      .from("reward_members")
      .select("id,pass_token,changed")
      .eq("id", id)
      .maybeSingle();
    if (!m || req.headers.get("authorization") !== "ApplePass " + m.pass_token)
      return empty(401);
    if (kind === "passes") return wallet(m);
    if (method === "DELETE") {
      const { error } = await db
        .from("reward_devices")
        .delete()
        .eq("device", device)
        .eq("member", id);
      return empty(error ? 503 : 200);
    }
    if (method !== "POST") return empty(405);
    const { pushToken } = await req.json();
    if (!/^[a-f0-9]{32,256}$/i.test(pushToken)) return empty(400);
    const { error } = await db
      .from("reward_devices")
      .upsert({ device, member: id, token: pushToken });
    return empty(error ? 503 : 201);
  }
  if (method !== "POST") return empty(405);
  const b = req.headers
    .get("content-type")
    ?.includes("application/x-www-form-urlencoded")
    ? Object.fromEntries(await req.formData())
    : await req.json();
  if (path === "notify") {
    if (!uuid.test(b.ticket)) return empty(400);
    const { data: n } = await db
      .from("reward_notifications")
      .delete()
      .eq("id", b.ticket)
      .select("member")
      .maybeSingle();
    if (!n) return empty(403);
    const { data: devices } = await db
      .from("reward_devices")
      .select("token")
      .eq("member", n.member);
    const results = await Promise.allSettled([
      card(n.member).then((m) => googleCard(m)),
      ...(devices || []).map(async (d) => {
        const status = await push(d.token);
        if (status !== 200 && status !== 410)
          throw Error("Apple rejected update");
        if (status === 410)
          await db.from("reward_devices").delete().eq("token", d.token);
      }),
    ]);
    const failed = results.some((r) => r.status === "rejected");
    if (failed) console.error("Wallet sync failed");
    return send(
      {
        apple: results.slice(1).map((r) => r.status),
        google: results[0].status,
      },
      failed ? 502 : 200,
    );
  }
  if (path === "send" || path === "verify") {
    const phone = normalizeUSPhone(b.phone),
      name = String(b.name || "")
        .trim()
        .replace(/\s+/g, " ");
    if (!phone || name.length > 80 || !/^\S+ .+/.test(name))
      return send({ error: "Enter your full name and US mobile number." }, 400);
    const ip =
      req.headers.get("cf-connecting-ip") ||
      req.headers.get("x-forwarded-for")?.split(",")[0] ||
      "unknown";
    if (
      (await limited(path + phone, path === "send" ? 3 : 6)) ||
      (await limited(path + ip, 40))
    )
      return send(
        { error: "Please wait 15 minutes before trying again." },
        429,
      );
    if (path === "send") {
      await twilioVerifyRequest("Verifications", { To: phone, Channel: "sms" });
      return send({ sent: true });
    }
    if (
      !/^\d{4,10}$/.test(b.code) ||
      (
        await twilioVerifyRequest("VerificationCheck", {
          To: phone,
          Code: b.code,
        })
      ).status !== "approved"
    )
      return send({ error: "Check your verification code." }, 400);
    const { error } = await db
      .from("reward_members")
      .upsert(
        { phone, full_name: name },
        { onConflict: "phone", ignoreDuplicates: true },
      );
    if (error) throw error;
    const { data: m } = await db
      .from("reward_members")
      .select("card_key")
      .eq("phone", phone)
      .single();
    if (!m) throw Error();
    return send({ key: m.card_key });
  }
  if (!uuid.test(b.key)) return empty(401);
  const { data: m, error } = await db
    .from("reward_members")
    .select("id,pass_token,changed")
    .eq("card_key", b.key)
    .maybeSingle();
  if (error) throw error;
  if (!m) return empty(401);
  if (path === "pass") return wallet(m);
  const member = await card(m.id);
  if (path === "google") {
    if (!googleEnabled && b.test !== true)
      return send(
        { error: "Google Wallet is awaiting publishing access." },
        403,
      );
    return send({ link: await googleCard(member, true) });
  }
  return send({ ...member, google: googleEnabled });
}
Deno.serve(async (req) => {
  try {
    return await handler(req);
  } catch (e) {
    console.error(
      "Rewards request failed",
      e instanceof Error ? e.name : "error",
    );
    return send(
      {
        error:
          "Unable to complete this request. Check your details and try again.",
      },
      503,
    );
  }
});
