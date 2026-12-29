import { SignJWT, importPKCS8 } from "npm:jose@6.1.3";
import type { Card } from "./pass.ts";
const issuer = "3388000000023268591",
  classId = issuer + ".rentmect_rewards",
  root = "https://rentmect.com/rewards/";
const cred = JSON.parse(atob(Deno.env.get("REWARDS_GOOGLE") || "e30="));
const active = Deno.env.get("REWARDS_GOOGLE_PUBLIC") === "true";
export const googleEnabled = Boolean(cred.client_email) && active;
let token = "",
  expiry = 0;
async function jwt(data: Record<string, unknown>, aud: string) {
  return new SignJWT(data)
    .setProtectedHeader({ alg: "RS256", kid: cred.private_key_id, typ: "JWT" })
    .setIssuer(cred.client_email)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(await importPKCS8(cred.private_key, "RS256"));
}
async function bearer() {
  if (token && expiry > Date.now()) return token;
  const url = "https://oauth2.googleapis.com/token";
  const assertion = await jwt(
    { scope: "https://www.googleapis.com/auth/wallet_object.issuer" },
    url,
  );
  const res = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) throw Error("Google authorization failed " + res.status);
  const data = await res.json();
  expiry = Date.now() + (data.expires_in - 90) * 1000;
  token = data.access_token;
  return token;
}
async function api(path: string, method = "GET", body?: unknown) {
  const res = await fetch(
    "https://walletobjects.googleapis.com/walletobjects/v1/" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + (await bearer()),
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    },
  );
  if (res.status === 404 && method === "GET") return null;
  if (!res.ok) {
    const detail = await res.json();
    throw Error(
      "Google Wallet " +
        res.status +
        " " +
        detail.error?.message?.slice(0, 160),
    );
  }
  return res.json();
}
export async function setup() {
  const current = await api("loyaltyClass/" + classId);
  return (
    current ||
    (await api("loyaltyClass", "POST", {
      id: classId,
      issuerName: "RentMe CT",
      programName: "RentMe CT Rewards",
      programLogo: {
        sourceUri: { uri: "https://rentmect.com/assets/logo.png" },
      },
      hexBackgroundColor: "#FFFFFF",
      reviewStatus: "UNDER_REVIEW",
      accountNameLabel: "Member",
      homepageUri: { uri: root, description: "Open my rewards card" },
      multipleDevicesAndHoldersAllowedStatus: "ONE_USER_ALL_DEVICES",
    }))
  );
}
export async function googleCard(m: Card, save = false) {
  if (!cred.client_email) return;
  const id = issuer + ".member_" + m.id,
    path = "loyaltyObject/" + id;
  const existing = await api(path);
  if (!existing && !save) return;
  const step = m.points % 4 || (m.coupons.length ? 4 : 0);
  const fields = {
    accountName: m.name,
    loyaltyPoints: { label: "Rentals", balance: { string: step + " of 4" } },
    barcode: { type: "QR_CODE", value: "RM-" + m.id },
    heroImage: { sourceUri: { uri: root + "step" + step + ".png" } },
    textModulesData: [
      {
        id: "benefits",
        header: m.coupons.length
          ? "25% off • Your codes"
          : "25% off a future base rate",
        body:
          m.coupons.join("\n") ||
          "Show this QR at pickup to earn a point. Four points unlock a transferable, single-use code.",
      },
    ],
  };
  if (existing) await api(path, "PATCH", fields);
  else
    await api("loyaltyObject", "POST", {
      id,
      classId,
      state: "ACTIVE",
      ...fields,
    });
  if (save)
    return (
      "https://pay.google.com/gp/v/save/" +
      (await jwt(
        {
          typ: "savetowallet",
          origins: ["https://rentmect.com"],
          payload: { loyaltyObjects: [{ id }] },
        },
        "google",
      ))
    );
}
