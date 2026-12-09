import { createHmac, timingSafeEqual } from "node:crypto";

export const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
export const PUBLIC_URL = () => (process.env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");
export const ELEVEN = process.env.ELEVENLABS_API_URL ?? "https://api.elevenlabs.io";
const HUBSPOT = "https://api.hubapi.com";

export async function hubspot(path, init = {}) {
  const res = await fetch(`${HUBSPOT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env("HUBSPOT_ACCESS_TOKEN")}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`HubSpot ${path} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}

/** Returns the raw Response (the audio endpoint is binary). */
export async function eleven(path, init = {}) {
  const res = await fetch(`${ELEVEN}${path}`, {
    ...init,
    headers: { "xi-api-key": env("ELEVENLABS_API_KEY"), "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`ElevenLabs ${path} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res;
}
export const elevenJson = async (path, init) => (await eleven(path, init)).json();

const equal = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * HubSpot signature v3: method + public URL + body + timestamp, HMAC-SHA256 with
 * the app's client secret, base64. Verify against PUBLIC_URL: behind a proxy
 * that terminates TLS the incoming request is http://.
 */
export function isFromHubSpot(headers, path, rawBody) {
  const signature = headers["x-hubspot-signature-v3"];
  const timestamp = headers["x-hubspot-request-timestamp"];
  if (!(signature && timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300_000) return false;
  const expected = createHmac("sha256", env("HUBSPOT_CLIENT_SECRET"))
    .update(`POST${PUBLIC_URL()}${path}${rawBody}${timestamp}`)
    .digest("base64");
  return equal(expected, signature);
}

/**
 * ElevenLabs webhook signature: `ElevenLabs-Signature: t=<unix>,v0=<hex>`,
 * where hex = HMAC-SHA256(secret, `${t}.${rawBody}`). Same check as the SDK's
 * webhooks.constructEvent, without the dependency. 30-minute tolerance.
 */
export function isFromElevenLabs(headers, rawBody, secret = process.env.ELEVENLABS_WEBHOOK_SECRET) {
  if (!secret) return false;
  const header = String(headers["elevenlabs-signature"] ?? "");
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2)));
  const t = Number(parts.t);
  if (!(t && parts.v0) || Math.abs(Date.now() / 1000 - t) > 30 * 60) return false;
  const expected = createHmac("sha256", secret).update(`${parts.t}.${rawBody}`).digest("hex");
  return equal(expected, parts.v0);
}
