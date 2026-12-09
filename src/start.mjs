// Starting conversations from the two HubSpot actions, and the live dropdowns.
import {
  AGENT_TAG, CALL_TYPES, CONTACT_PROPERTIES, DEFAULT_CALL_TYPE, LANGUAGES, RINGING_TIMEOUT_SECS,
  TTS_MODELS, TWILIO_MACHINE_DETECTION, WAIT_FOR_CALL, WAIT_FOR_WHATSAPP_REPLY,
  WHATSAPP_CALL_PERMISSION_TEMPLATE, shouldSkip,
} from "../config.mjs";
import { ELEVEN, elevenJson, hubspot } from "./apis.mjs";
import { watchConversation } from "./finish.mjs";
import { dropEmpty, isWithinCallingWindow, render, toE164, userIdFor } from "./util.mjs";

export const CALL_SOURCE = "hubspot_agent_action";
const DRY_RUN = () => process.env.DRY_RUN === "1";

// ---------------------------------------------------------------- input

/** The "From" dropdown mixes phone lines and WhatsApp numbers: "phone:<id>" or "wa:<id>". */
const parseLine = (value) => {
  const m = /^(phone|wa):([A-Za-z0-9_-]+)$/.exec(value ?? "");
  return m ? { kind: m[1], id: m[2] } : null;
};

function parseCommon(f) {
  const input = {
    agentId: f.agent,
    callType: f.callType ?? DEFAULT_CALL_TYPE,
    campaignContext: String(f.campaignContext ?? "").trim().slice(0, 1500),
    language: f.language,
    waitForResult: f.waitForResult === "yes",
  };
  if (!/^agent_[A-Za-z0-9]+$/.test(input.agentId ?? "")) return { error: `Not an agent id: ${input.agentId}` };
  if (!CALL_TYPES[input.callType]) return { error: `Unknown call type ${input.callType}` };
  if (input.language && !LANGUAGES[input.language]) return { error: `Unknown language ${input.language}` };
  return { input };
}

function parseCallInput(fields) {
  const f = dropEmpty(fields);
  const { input, error } = parseCommon(f);
  if (error) return { error };
  Object.assign(input, {
    line: parseLine(f.fromLine),
    firstMessage: String(f.firstMessage ?? "").trim(),
    voicemailMessage: String(f.voicemailMessage ?? "").trim(),
    voiceModel: f.voiceModel,
    voice: f.voice,
  });
  if (!input.line) return { error: `Not a line: ${f.fromLine}` };
  if (input.voiceModel && !TTS_MODELS[input.voiceModel]) return { error: `Unknown voice model ${input.voiceModel}` };
  if (input.voice && !/^[A-Za-z0-9]{20}$/.test(input.voice)) return { error: "voice is not a voice id" };
  return { input };
}

function parseMessageInput(fields) {
  const f = dropEmpty(fields);
  const { input, error } = parseCommon(f);
  if (error) return { error };
  Object.assign(input, {
    line: parseLine(f.whatsappLine),
    templateName: String(f.templateName ?? "").trim(),
    templateLanguage: String(f.templateLanguage ?? "").trim(),
    templateParams: String(f.templateParams ?? "").split("\n").map((s) => s.trim()).filter(Boolean),
  });
  if (input.line?.kind !== "wa") return { error: `Not a WhatsApp number: ${f.whatsappLine}` };
  if (!/^[a-z0-9_]+$/.test(input.templateName)) return { error: "templateName must be the template's name in Meta" };
  if (!input.templateLanguage) return { error: "templateLanguage is empty" };
  return { input };
}

// ---------------------------------------------------------------- what every conversation carries

/**
 * Dynamic variables are readable in the prompt as {{name}} and by webhook tools.
 * `hs_id`, `channel` and `hs_callback` also let the post-call side log the
 * conversation and resume the workflow without any state on this server.
 */
export function initiationData({ input, contactId, props, channel, callbackId }) {
  const vars = {
    hs_id: String(contactId),
    firstname: props.firstname ?? "",
    lastname: props.lastname ?? "",
    email: props.email ?? "",
    call_type: input.callType,
    call_brief: `${CALL_TYPES[input.callType].brief}\n\nCampaign notes: ${input.campaignContext || "none."}`,
    voicemail_message: render(input.voicemailMessage, props),
    channel,
    call_source: CALL_SOURCE,
    hs_callback: input.waitForResult && callbackId ? String(callbackId) : "",
  };
  // Each key here must be allowed in the agent's Security → Overrides (npm run setup:agents).
  const agent = {
    ...(input.firstMessage ? { first_message: render(input.firstMessage, props) } : {}),
    ...(input.language ? { language: input.language } : {}),
  };
  const tts = {
    ...(input.voiceModel ? { model_id: input.voiceModel } : {}),
    ...(input.voice ? { voice_id: input.voice } : {}),
  };
  return {
    user_id: userIdFor(contactId), // Memory + Users list key on it; groups every conversation with this contact in ElevenLabs
    dynamic_variables: vars,
    conversation_config_override: {
      ...(Object.keys(agent).length ? { agent } : {}),
      ...(channel !== "whatsapp_message" && Object.keys(tts).length ? { tts } : {}),
    },
  };
}

export const pickNumber = (props, channel) =>
  channel === "phone"
    ? toE164(props.phone) ?? toE164(props.mobilephone)
    : toE164(props.hs_whatsapp_phone_number) ?? toE164(props.mobilephone) ?? toE164(props.phone);

async function readContact(contactId) {
  const contact = await hubspot(`/crm/v3/objects/contacts/${contactId}?properties=${CONTACT_PROPERTIES.join(",")}`);
  return contact.properties ?? {};
}

function guard(props, channel) {
  const number = pickNumber(props, channel);
  if (!number) return { outcome: "skipped_no_phone", detail: `No number to reach on ${channel}` };
  const reason = shouldSkip(props, channel);
  if (reason) return { outcome: "skipped_do_not_call", detail: reason };
  if (!isWithinCallingWindow()) return { outcome: "skipped_outside_hours", detail: "Outside the calling window" };
  return { number };
}

const block = (duration) => ({ hs_execution_state: "BLOCK", hs_expiration_duration: duration });

// ---------------------------------------------------------------- action: AI agent call (phone or WhatsApp)

/** Builds the ElevenLabs request for a call. Exported for tests and DRY_RUN. */
export async function buildCallRequest({ input, contactId, props, number, callbackId }) {
  if (input.line.kind === "wa") {
    const channel = "whatsapp_call";
    return {
      channel,
      path: "/v1/convai/whatsapp/outbound-call",
      body: {
        agent_id: input.agentId,
        whatsapp_phone_number_id: input.line.id,
        whatsapp_user_id: number.slice(1), // WhatsApp ids are the number without "+"
        whatsapp_call_permission_request_template_name: WHATSAPP_CALL_PERMISSION_TEMPLATE.name,
        whatsapp_call_permission_request_template_language_code: WHATSAPP_CALL_PERMISSION_TEMPLATE.language,
        conversation_initiation_client_data: initiationData({ input, contactId, props, channel, callbackId }),
      },
    };
  }
  const channel = "phone";
  // The number decides the route: Twilio numbers and SIP trunks have different endpoints.
  const line = await elevenJson(`/v1/convai/phone-numbers/${input.line.id}`);
  const common = {
    agent_id: input.agentId,
    agent_phone_number_id: input.line.id,
    to_number: number,
    conversation_initiation_client_data: initiationData({ input, contactId, props, channel, callbackId }),
  };
  if (line.provider === "twilio") {
    return {
      channel,
      path: "/v1/convai/twilio/outbound-call",
      body: {
        ...common,
        telephony_call_config: {
          ringing_timeout_secs: RINGING_TIMEOUT_SECS,
          ...(TWILIO_MACHINE_DETECTION ? { twilio_machine_detection: TWILIO_MACHINE_DETECTION } : {}),
        },
      },
    };
  }
  if (line.provider === "sip_trunk") {
    // async: returns once dispatched; busy / no-answer arrive as call_initiation_failure.
    return { channel, path: "/v1/convai/sip-trunk/outbound-call", body: { ...common, async: true, telephony_call_config: { ringing_timeout_secs: RINGING_TIMEOUT_SECS } } };
  }
  throw new Error(`Phone numbers from ${line.provider} are not supported`);
}

export async function runCallAction(body) {
  const contactId = body?.object?.objectId;
  const parsed = parseCallInput(body?.inputFields);
  if (!contactId || parsed.error) return { outcome: "failed", detail: parsed.error ?? "No contact in the request" };
  const { input } = parsed;
  if (!input.firstMessage) return { outcome: "failed", detail: "firstMessage is empty" };

  const props = await readContact(contactId);
  const channel = input.line.kind === "wa" ? "whatsapp_call" : "phone";
  const checked = guard(props, channel);
  if (!checked.number) return checked;

  const request = await buildCallRequest({ input, contactId, props, number: checked.number, callbackId: body.callbackId });
  if (DRY_RUN()) return { outcome: "called", channel, detail: `DRY_RUN POST ${request.path} ${JSON.stringify(request.body)}` };

  // Resolves when the provider accepts the call, not when the lead picks up.
  const data = await elevenJson(request.path, { method: "POST", body: JSON.stringify(request.body) });
  if (!(data.success && data.conversation_id)) return { outcome: "failed", channel, detail: data.message ?? "ElevenLabs did not start the call" };
  watchConversation(data.conversation_id);
  const started = { outcome: "called", channel, conversationId: data.conversation_id, callSid: data.callSid ?? data.sip_call_id ?? "" };
  return input.waitForResult && body.callbackId ? { ...started, ...block(WAIT_FOR_CALL) } : started;
}

// ---------------------------------------------------------------- action: AI agent WhatsApp message

export function buildMessageRequest({ input, contactId, props, number, callbackId }) {
  const channel = "whatsapp_message";
  // Template parameters fill the template text only; the agent sees dynamic variables.
  const params = input.templateParams.map((line) => ({ type: "text", text: render(line, props) || "-" }));
  return {
    channel,
    path: "/v1/convai/whatsapp/outbound-message",
    body: {
      agent_id: input.agentId,
      whatsapp_phone_number_id: input.line.id,
      whatsapp_user_id: number.slice(1),
      template_name: input.templateName,
      template_language_code: input.templateLanguage,
      template_params: params.length ? [{ type: "body", parameters: params }] : [],
      conversation_initiation_client_data: initiationData({ input, contactId, props, channel, callbackId }),
    },
  };
}

export async function runMessageAction(body) {
  const contactId = body?.object?.objectId;
  const parsed = parseMessageInput(body?.inputFields);
  if (!contactId || parsed.error) return { outcome: "failed", detail: parsed.error ?? "No contact in the request" };
  const props = await readContact(contactId);
  const checked = guard(props, "whatsapp_message");
  if (!checked.number) return checked;

  const request = buildMessageRequest({ input: parsed.input, contactId, props, number: checked.number, callbackId: body.callbackId });
  if (DRY_RUN()) return { outcome: "message_sent", channel: request.channel, detail: `DRY_RUN POST ${request.path} ${JSON.stringify(request.body)}` };

  const data = await elevenJson(request.path, { method: "POST", body: JSON.stringify(request.body) });
  if (!data.conversation_id) return { outcome: "failed", channel: request.channel, detail: "ElevenLabs did not send the template" };
  // No polling here: a WhatsApp conversation can stay open for days. It is logged by the post-call webhook.
  const sent = { outcome: "message_sent", channel: request.channel, conversationId: data.conversation_id };
  return parsed.input.waitForResult && body.callbackId ? { ...sent, ...block(WAIT_FOR_WHATSAPP_REPLY) } : sent;
}

// ---------------------------------------------------------------- live dropdowns (HubSpot optionsUrl)

const page = (options, after) => ({ options, ...(after ? { after } : {}), searchable: true });
const matches = (q, ...texts) => !q || texts.some((t) => String(t ?? "").toLowerCase().includes(q.toLowerCase()));

export async function agentOptions({ q, after } = {}) {
  const url = new URL(`${ELEVEN}/v1/convai/agents`);
  url.searchParams.set("page_size", "50");
  url.searchParams.set("sort_by", "call_count_7d");
  if (AGENT_TAG) url.searchParams.set("tags", AGENT_TAG);
  if (typeof q === "string" && q) url.searchParams.set("search", q);
  if (typeof after === "string") url.searchParams.set("cursor", after);
  const data = await elevenJson(url.pathname + url.search);
  return page(
    data.agents.filter((a) => !a.archived).map((a) => ({ label: a.name, description: a.agent_id, value: a.agent_id })),
    data.has_more && data.next_cursor,
  );
}

/** Phone lines (Twilio, SIP trunk) and WhatsApp numbers, in one list. */
export async function lineOptions({ q } = {}, { whatsappOnly = false } = {}) {
  const [phones, wa] = await Promise.all([
    whatsappOnly ? [] : elevenJson("/v1/convai/phone-numbers"),
    elevenJson("/v1/convai/whatsapp-accounts").then((d) => d.items ?? []),
  ]);
  const options = [
    ...phones
      .filter((p) => p.provider === "twilio" || p.provider === "sip_trunk")
      .map((p) => ({ label: `📞 ${p.phone_number} · ${p.label}`, description: `${p.provider}${p.assigned_agent ? ` · ${p.assigned_agent.agent_name}` : ""}`, value: `phone:${p.phone_number_id}` })),
    ...wa
      .filter((a) => !a.is_token_expired)
      .map((a) => ({ label: `💬 ${a.phone_number} · ${a.phone_number_name}`, description: `WhatsApp · ${a.business_account_name}`, value: `wa:${a.phone_number_id}` })),
  ].filter((o) => matches(q, o.label, o.description));
  return page(options);
}

export async function voiceOptions({ q, after } = {}) {
  const url = new URL(`${ELEVEN}/v2/voices`);
  url.searchParams.set("voice_type", "saved");
  url.searchParams.set("page_size", "50");
  if (typeof q === "string" && q) url.searchParams.set("search", q);
  if (typeof after === "string") url.searchParams.set("next_page_token", after);
  const data = await elevenJson(url.pathname + url.search);
  return page(
    data.voices.map((v) => ({
      label: v.name.trim(),
      description: [v.labels?.language, v.labels?.accent, v.labels?.gender].filter(Boolean).join(" · ") || v.name.trim(),
      value: v.voice_id,
    })),
    data.has_more && data.next_page_token,
  );
}
