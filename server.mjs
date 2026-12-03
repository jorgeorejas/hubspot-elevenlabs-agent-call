// HubSpot workflow action → ElevenLabs agent phone call. No dependencies.
//
//   POST /hubspot/agent-call          execution of the action (signed by HubSpot)
//   POST /hubspot/agent-call/voices   options of the "Voice" field (signed by HubSpot)
//   GET  /recordings/:sig/:id.mp3     recording linked from the HubSpot call
//   POST /post-call                   log a call by hand: {"conversation_id":"conv_…"}
//   GET  /health
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import {
  AGENTS, CALL_TYPES, CALLING_WINDOW, CONTACT_PROPERTIES, DEFAULT_CALL_TYPE,
  DEFAULT_COUNTRY_CODE, DEFAULT_TTS_MODEL, NUMBERS, TTS_MODELS,
} from "./config.mjs";

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "http://localhost:3000").replace(/\/$/, "");
const DRY_RUN = process.env.DRY_RUN === "1";
const ELEVEN = "https://api.elevenlabs.io";
const HUBSPOT = "https://api.hubapi.com";

// ---------------------------------------------------------------- HubSpot signature (v3)

/** HubSpot signs method + full public URL + body + timestamp with the app's client secret. */
function isFromHubSpot(req, path, rawBody) {
  const signature = req.headers["x-hubspot-signature-v3"];
  const timestamp = req.headers["x-hubspot-request-timestamp"];
  if (!(signature && timestamp) || Date.now() - Number(timestamp) > 300_000) return false;
  const expected = createHmac("sha256", env("HUBSPOT_CLIENT_SECRET"))
    .update(`POST${PUBLIC_URL}${path}${rawBody}${timestamp}`)
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- small helpers

function toE164(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("00")) digits = digits.slice(2);
  else if (!trimmed.startsWith("+") && digits.length <= 9) digits = `${DEFAULT_COUNTRY_CODE}${digits}`;
  return /^[1-9]\d{9,14}$/.test(digits) ? `+${digits}` : null;
}

function isWithinCallingWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CALLING_WINDOW.timezone, weekday: "short", hour: "numeric", hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(get("hour"));
  return CALLING_WINDOW.days.includes(get("weekday")) && hour >= CALLING_WINDOW.startHour && hour < CALLING_WINDOW.endHour;
}

/** Fills {{firstname}}-style placeholders; an empty one is dropped, never read aloud. */
const renderFirstMessage = (template, props) =>
  template
    .replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, name) => (props[name.toLowerCase()] ?? "").trim())
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

async function hubspot(path, init = {}) {
  const res = await fetch(`${HUBSPOT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env("HUBSPOT_ACCESS_TOKEN")}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`HubSpot ${path} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function eleven(path, init = {}) {
  const res = await fetch(`${ELEVEN}${path}`, {
    ...init,
    headers: { "xi-api-key": env("ELEVENLABS_API_KEY"), "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`ElevenLabs ${path} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  return res;
}

// ---------------------------------------------------------------- the action

function parseInput(fields) {
  // HubSpot sends unset optional fields as "".
  const f = Object.fromEntries(Object.entries(fields ?? {}).filter(([, v]) => v !== ""));
  const input = {
    agent: f.agent,
    fromNumber: f.fromNumber,
    firstMessage: String(f.firstMessage ?? "").trim(),
    voiceModel: f.voiceModel ?? DEFAULT_TTS_MODEL,
    callType: f.callType ?? DEFAULT_CALL_TYPE,
    campaignContext: String(f.campaignContext ?? "").trim().slice(0, 1500),
    voice: f.voice,
  };
  if (!AGENTS[input.agent]) return { error: `Unknown agent ${input.agent}` };
  if (!NUMBERS[input.fromNumber]) return { error: `Unknown number ${input.fromNumber}` };
  if (!TTS_MODELS[input.voiceModel]) return { error: `Unknown voice model ${input.voiceModel}` };
  if (!CALL_TYPES[input.callType]) return { error: `Unknown call type ${input.callType}` };
  if (!input.firstMessage) return { error: "firstMessage is empty" };
  if (input.voice && !/^[A-Za-z0-9]{20}$/.test(input.voice)) return { error: "voice is not a voice id" };
  return { input };
}

function buildOutboundCallBody({ input, contactId, props, toNumber }) {
  const agent = AGENTS[input.agent];
  const voiceId = input.voice ?? agent.voiceId;
  return {
    agent_id: agent.agentId,
    agent_phone_number_id: NUMBERS[input.fromNumber].phoneNumberId,
    to_number: toNumber,
    conversation_initiation_client_data: {
      // Readable in the agent's prompt as {{name}} and in its tools as dynamic variables.
      dynamic_variables: {
        hs_id: String(contactId),
        firstname: props.firstname ?? "",
        lastname: props.lastname ?? "",
        email: props.email ?? "",
        call_type: input.callType,
        call_brief: `${CALL_TYPES[input.callType].brief}\n\nCampaign notes: ${input.campaignContext || "none."}`,
        call_source: "hubspot_agent_call",
      },
      // Each key here must be allowed in the agent's Security → Overrides.
      conversation_config_override: {
        agent: { first_message: renderFirstMessage(input.firstMessage, props) },
        tts: { model_id: input.voiceModel, ...(voiceId ? { voice_id: voiceId } : {}) },
      },
    },
  };
}

async function runAction(body) {
  const contactId = body?.object?.objectId;
  const parsed = parseInput(body?.inputFields);
  if (!contactId || parsed.error) return { outcome: "failed", detail: parsed.error ?? "No contact in the request" };

  const contact = await hubspot(`/crm/v3/objects/contacts/${contactId}?properties=${CONTACT_PROPERTIES.join(",")}`);
  const props = contact.properties ?? {};
  const toNumber = toE164(props.phone);
  if (!toNumber) return { outcome: "skipped_no_phone", detail: `Phone "${props.phone ?? ""}" can't be dialled` };
  if (props.lifecyclestage === "customer") return { outcome: "skipped_do_not_call", detail: "contact is a customer" };
  if (!isWithinCallingWindow()) return { outcome: "skipped_outside_hours", detail: "Outside the calling window" };

  const callBody = buildOutboundCallBody({ input: parsed.input, contactId, props, toNumber });
  if (DRY_RUN) return { outcome: "called", detail: `DRY_RUN ${JSON.stringify(callBody)}`, conversationId: "", callSid: "" };

  // Resolves when Twilio accepts the call, not when the lead picks up.
  const res = await eleven("/v1/convai/twilio/outbound-call", { method: "POST", body: JSON.stringify(callBody) });
  const data = await res.json();
  if (!(data.success && data.conversation_id)) return { outcome: "failed", detail: data.message ?? "ElevenLabs did not start the call" };
  watchCallUntilLogged(data.conversation_id);
  return { outcome: "called", detail: "", conversationId: data.conversation_id, callSid: data.callSid ?? "" };
}

// ---------------------------------------------------------------- voices dropdown

async function voiceOptions(fetchOptions = {}) {
  const url = new URL(`${ELEVEN}/v2/voices`);
  url.searchParams.set("voice_type", "saved");
  url.searchParams.set("page_size", "50");
  if (typeof fetchOptions.q === "string" && fetchOptions.q) url.searchParams.set("search", fetchOptions.q);
  if (typeof fetchOptions.after === "string") url.searchParams.set("next_page_token", fetchOptions.after);
  const data = await (await eleven(url.pathname + url.search)).json();
  return {
    options: data.voices.map((v) => ({
      label: v.name.trim(),
      description: [v.labels?.language, v.labels?.accent, v.labels?.gender].filter(Boolean).join(" · ") || v.name.trim(),
      value: v.voice_id,
    })),
    ...(data.has_more && data.next_page_token ? { after: data.next_page_token } : {}),
    searchable: true,
  };
}

// ---------------------------------------------------------------- logging the call on the contact

const recordingSignature = (conversationId) =>
  createHmac("sha256", env("HUBSPOT_CLIENT_SECRET")).update(`recording:${conversationId}`).digest("hex").slice(0, 32);

const escapeHtml = (text) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function logCall(conversationId) {
  const conv = await (await eleven(`/v1/convai/conversations/${conversationId}`)).json();
  const vars = conv.conversation_initiation_client_data?.dynamic_variables ?? {};
  if (vars.call_source !== "hubspot_agent_call" || !vars.hs_id) return { logged: false, reason: "not started by the action" };
  if (!["done", "failed"].includes(conv.status)) return { logged: false, reason: `status ${conv.status}` };

  const seconds = conv.metadata?.call_duration_secs ?? 0;
  const answered = seconds > 0 && (conv.transcript?.length ?? 0) > 1;
  const recording = conv.has_audio ? `${PUBLIC_URL}/recordings/${recordingSignature(conversationId)}/${conversationId}.mp3` : "";
  const transcript = (conv.transcript ?? [])
    .map((t) => ({ ...t, message: (t.message ?? "").replace(/\[[^\]\n]{1,40}\]\s*/g, "").trim() })) // drop audio tags
    .filter((t) => t.message)
    .map((t) => `<p><strong>${clock(t.time_in_call_secs ?? 0)} ${t.role === "agent" ? "Agent" : "Lead"}:</strong> ${escapeHtml(t.message)}</p>`)
    .join("");
  const summary = conv.analysis?.transcript_summary?.trim();

  const call = await hubspot("/crm/v3/objects/calls", {
    method: "POST",
    body: JSON.stringify({
      properties: {
        hs_timestamp: (conv.metadata?.start_time_unix_secs ?? Math.floor(Date.now() / 1000)) * 1000,
        hs_call_title: `AI agent call${answered ? "" : " (no answer)"}`,
        hs_call_body: `${summary ? `<p>${escapeHtml(summary)}</p>` : ""}${recording ? `<p><a href="${recording}">Recording</a></p>` : ""}${transcript}`,
        hs_call_direction: "OUTBOUND",
        hs_call_status: answered ? "COMPLETED" : "NO_ANSWER",
        hs_call_duration: seconds * 1000,
        hs_call_from_number: conv.metadata?.phone_call?.agent_number ?? "",
        hs_call_to_number: conv.metadata?.phone_call?.external_number ?? "",
        ...(recording ? { hs_call_recording_url: recording } : {}),
      },
      // 194 = call → contact
      associations: [{ to: { id: String(vars.hs_id) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 194 }] }],
    }),
  });
  return { logged: true, callId: call.id };
}

/**
 * Polls the conversation until it ends, then logs it. An ElevenLabs post-call
 * webhook pointed at /post-call does the same job without polling; this keeps
 * the example self-contained. A restart loses pending watches.
 */
function watchCallUntilLogged(conversationId, deadline = Date.now() + 45 * 60_000) {
  setTimeout(async () => {
    try {
      const result = await logCall(conversationId);
      if (result.logged || result.reason === "not started by the action") return console.log("[call-log]", conversationId, result);
    } catch (error) {
      console.error("[call-log]", conversationId, String(error));
    }
    if (Date.now() < deadline) watchCallUntilLogged(conversationId, deadline);
  }, 30_000).unref();
}

// ---------------------------------------------------------------- http

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const safeJson = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

export const server = createServer(async (req, res) => {
  const path = new URL(req.url, PUBLIC_URL).pathname;
  try {
    if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true });

    if (req.method === "POST" && path === "/hubspot/agent-call") {
      const raw = await readBody(req);
      if (!isFromHubSpot(req, path, raw)) return json(res, 401, { error: "Invalid signature" });
      // Always 200: a non-2xx makes HubSpot retry for up to three days.
      let fields;
      try {
        fields = await runAction(safeJson(raw));
      } catch (error) {
        fields = { outcome: "failed", detail: String(error).slice(0, 500) };
      }
      const state = fields.outcome === "failed" ? "FAIL_CONTINUE" : "SUCCESS";
      return json(res, 200, { outputFields: { conversationId: "", callSid: "", ...fields, hs_execution_state: state } });
    }

    if (req.method === "POST" && path === "/hubspot/agent-call/voices") {
      const raw = await readBody(req);
      if (!isFromHubSpot(req, path, raw)) return json(res, 401, { error: "Invalid signature" });
      return json(res, 200, await voiceOptions(safeJson(raw)?.fetchOptions));
    }

    if (req.method === "POST" && path === "/post-call") {
      const body = safeJson(await readBody(req));
      const id = body?.conversation_id ?? body?.data?.conversation_id;
      // Only the id is trusted; the conversation is read back from ElevenLabs.
      if (!/^conv_[a-z0-9]+$/.test(id ?? "")) return json(res, 400, { error: "conversation_id required" });
      return json(res, 200, await logCall(id));
    }

    const recording = path.match(/^\/recordings\/([a-f0-9]{32})\/(conv_[a-z0-9]+)\.mp3$/);
    if (req.method === "GET" && recording) {
      const [, signature, id] = recording;
      if (signature !== recordingSignature(id)) return json(res, 404, { error: "Not found" });
      const audio = await eleven(`/v1/convai/conversations/${id}/audio`);
      res.writeHead(200, { "content-type": "audio/mpeg" });
      return res.end(Buffer.from(await audio.arrayBuffer()));
    }

    return json(res, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: "Internal error" });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, () => console.log(`listening on :${port}, public URL ${PUBLIC_URL}`));
}
