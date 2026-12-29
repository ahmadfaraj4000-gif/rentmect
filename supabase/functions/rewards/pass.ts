import { Buffer } from "node:buffer";
import { PKPass } from "npm:passkit-generator@3.7.2";
import images from "./art.json" with { type: "json" };
export const type = "pass.com.rentmect.rewards";
export const url = Deno.env.get("SUPABASE_URL") + "/functions/v1/rewards";
const pem = (key: string) =>
  Buffer.from(Deno.env.get("REWARDS_" + key) || "", "base64");
export type Card = {
  id: string;
  name: string;
  points: number;
  coupons: string[];
};
export function sign(card: Card, token: string) {
  const step = card.points % 4 || (card.coupons.length ? 4 : 0);
  const files: Record<string, Buffer> = {};
  for (const suffix of ["", "@2x", "@3x"]) {
    for (const asset of ["logo", "icon", "strip"]) {
      const name = (asset === "strip" ? "step" + step : asset) + suffix;
      files[asset + suffix + ".png"] = Buffer.from(
        images[name as keyof typeof images],
        "base64",
      );
    }
  }
  const pass = new PKPass(
    files,
    { wwdr: pem("WWDR"), signerCert: pem("CERT"), signerKey: pem("KEY") },
    {
      passTypeIdentifier: type,
      teamIdentifier: "4S2C7NQYM2",
      organizationName: "RentMe CT",
      description: "RentMe CT Rewards",
      serialNumber: card.id,
      authenticationToken: token,
      webServiceURL: url,
      backgroundColor: "rgb(255,255,255)",
      foregroundColor: "rgb(31,35,31)",
      labelColor: "rgb(32,115,33)",
      logoText: "Rewards",
    },
  );
  pass.type = "storeCard";
  pass.headerFields.push({
    key: "points",
    label: "RENTALS",
    value: step + " of 4",
    changeMessage: "RentMe CT Rewards • %@",
  });
  pass.secondaryFields.push(
    {
      key: "reward",
      label: card.coupons.length ? "25% OFF • SEE DETAILS" : "YOUR REWARD",
      value: card.coupons.length ? "Reward ready" : "25% off base rate",
      changeMessage: "%@",
    },
    { key: "member", label: "MEMBER", value: card.name },
  );
  pass.backFields.push(
    {
      key: "coupons",
      label: "Your transferable codes",
      value: card.coupons.join("\n") || "Earn a code every four rentals.",
    },
    {
      key: "terms",
      label: "RentMe CT Rewards",
      value:
        "Show your QR at pickup. Each code works once on a new rental’s base rate. Excludes extensions, fees and deposits.\nhttps://rentmect.com/rewards/",
    },
  );
  pass.setBarcodes({
    format: "PKBarcodeFormatQR",
    message: "RM-" + card.id,
    messageEncoding: "iso-8859-1",
  });
  return new Uint8Array(pass.getAsBuffer());
}
export async function push(token: string) {
  const client = Deno.createHttpClient({
    cert: pem("CERT").toString(),
    key: pem("KEY").toString(),
    http2: true,
  });
  try {
    const r = await fetch(
      "https://api.push.apple.com/3/device/" + encodeURIComponent(token),
      {
        method: "POST",
        client,
        headers: {
          "apns-topic": type,
          "apns-push-type": "background",
          "apns-priority": "5",
        },
        body: "{}",
        signal: AbortSignal.timeout(8000),
      },
    );
    await r.text();
    if (!r.ok) console.warn("Apple push status", r.status);
    return r.status;
  } finally {
    client.close();
  }
}
