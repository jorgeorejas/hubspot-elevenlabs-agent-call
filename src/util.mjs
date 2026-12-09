import { CALLING_WINDOW, DEFAULT_COUNTRY_CODE } from "../config.mjs";

export function toE164(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("00")) digits = digits.slice(2);
  else if (!trimmed.startsWith("+") && digits.length <= 9) digits = `${DEFAULT_COUNTRY_CODE}${digits}`;
  return /^[1-9]\d{9,14}$/.test(digits) ? `+${digits}` : null;
}

export function isWithinCallingWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CALLING_WINDOW.timezone, weekday: "short", hour: "numeric", hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(get("hour"));
  return CALLING_WINDOW.days.includes(get("weekday")) && hour >= CALLING_WINDOW.startHour && hour < CALLING_WINDOW.endHour;
}

/** Fills {{firstname}}-style placeholders; an empty one is dropped, never read aloud. */
export const render = (template, props) =>
  String(template ?? "")
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, name) => String(props[name.toLowerCase()] ?? "").trim())
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

/** HubSpot sends unset optional fields as "". */
export const dropEmpty = (fields) => Object.fromEntries(Object.entries(fields ?? {}).filter(([, v]) => v !== "" && v != null));

export const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export const safeJson = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

/** The ElevenLabs user_id for a HubSpot contact: Memory and the Users list key on it. */
export const userIdFor = (contactId) => `hubspot-contact-${contactId}`;
