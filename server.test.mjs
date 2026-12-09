import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

const PORT = 38917;
process.env.PUBLIC_URL = `http://localhost:${PORT}`;
process.env.HUBSPOT_CLIENT_SECRET = "test-secret";
process.env.HUBSPOT_ACCESS_TOKEN = "test-token";
process.env.ELEVENLABS_API_KEY = "test-key";
process.env.ELEVENLABS_WEBHOOK_SECRET = "wh-secret"; // also turns polling off

// ---------------------------------------------------------------- stand-ins for HubSpot and ElevenLabs

const realFetch = globalThis.fetch;
let sent = []; // every request that left the server: { method, url, body }
let conversations = {};
const contact = { firstname: "Ana ", phone: "612 345 678", mobilephone: "", hs_whatsapp_phone_number: "+34 699 000 111" };

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (url.startsWith(process.env.PUBLIC_URL)) return realFetch(input, init);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  sent.push({ method, url, body });
  const reply = (b) => new Response(JSON.stringify(b), { status: 200 });
  const path = new URL(url).pathname;

  if (path.startsWith("/crm/v3/objects/contacts/") && method === "GET") return reply({ properties: contact });
  if (path.startsWith("/crm/v3/objects/contacts/") && method === "PATCH") return reply({});
  if (path === "/crm/v3/objects/calls") return reply({ id: "call_1" });
  if (path === "/crm/v3/objects/communications") return reply({ id: "comm_1" });
  if (path.startsWith("/automation/v4/actions/callbacks/")) return new Response(null, { status: 204 });

  if (path === "/v1/convai/phone-numbers/phnum_twilio") return reply({ provider: "twilio", phone_number_id: "phnum_twilio" });
  if (path === "/v1/convai/phone-numbers/phnum_sip") return reply({ provider: "sip_trunk", phone_number_id: "phnum_sip" });
  if (path === "/v1/convai/phone-numbers") {
    return reply([
      { provider: "twilio", label: "Main", phone_number: "+34910000000", phone_number_id: "phnum_twilio" },
      { provider: "exotel", label: "Other", phone_number: "+91000", phone_number_id: "phnum_x" },
    ]);
  }
  if (path === "/v1/convai/whatsapp-accounts") {
    return reply({ items: [{ phone_number_id: "1234567890", phone_number: "+34600000000", phone_number_name: "Ventas", business_account_name: "Acme" }] });
  }
  if (path === "/v1/convai/twilio/outbound-call") return reply({ success: true, message: "ok", conversation_id: "conv_tw1", callSid: "CA1" });
  if (path === "/v1/convai/sip-trunk/outbound-call") return reply({ success: true, message: "ok", conversation_id: "conv_sip1", sip_call_id: "SIP1" });
  if (path === "/v1/convai/whatsapp/outbound-call") return reply({ success: true, message: "ok", conversation_id: "conv_wa1" });
  if (path === "/v1/convai/whatsapp/outbound-message") return reply({ conversation_id: "conv_wam1" });
  if (path.startsWith("/v1/convai/conversations/")) return reply(conversations[path.split("/").pop()]);
  if (path.endsWith("/user-memory/erase")) return reply({ erased_at_unix_secs: 1765000000, opted_out: true });
  if (path === "/v1/convai/agents") return reply({ agents: [{ agent_id: "agent_abc", name: "Sales", archived: false }], has_more: false });
  throw new Error(`unexpected fetch ${method} ${url}`);
};

const { server } = await import("./server.mjs");
before(() => new Promise((resolve) => server.listen(PORT, resolve)));
after(() => server.close());
beforeEach(() => { sent = []; });

const sign = (path, raw, secret = "test-secret") => {
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret).update(`POST${process.env.PUBLIC_URL}${path}${raw}${timestamp}`).digest("base64");
  return { "x-hubspot-signature-v3": signature, "x-hubspot-request-timestamp": timestamp };
};
const post = (path, body, { signed = true } = {}) => {
  const raw = JSON.stringify(body);
  return realFetch(`${process.env.PUBLIC_URL}${path}`, { method: "POST", body: raw, headers: signed ? sign(path, raw) : {} });
};
const webhook = (event, secret = "wh-secret") => {
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v0 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return realFetch(`${process.env.PUBLIC_URL}/elevenlabs/webhook`, { method: "POST", body: raw, headers: { "elevenlabs-signature": `t=${t},v0=${v0}` } });
};
const outputs = async (res) => (await res.json()).outputFields;
const request = (pathEnd) => sent.findLast((r) => r.url.endsWith(pathEnd));

const execution = (inputFields, extra = {}) => ({ object: { objectId: 42, objectType: "CONTACT" }, callbackId: "cb_1", inputFields, ...extra });
const callFields = {
  agent: "agent_abc", fromLine: "phone:phnum_twilio", firstMessage: "Hola {{firstname}}, soy Ana.", voiceModel: "",
  callType: "reactivation", campaignContext: "New homes.", voice: "B".repeat(20), language: "es", voicemailMessage: "Hola {{firstname}}, te llamo luego.", waitForResult: "",
};
const weekday = (t) => t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-03T10:00:00Z") }); // Thursday 11:00 Madrid

// ---------------------------------------------------------------- tests

test("refuses requests that are not signed", async () => {
  assert.equal((await post("/hubspot/agent-call", execution(callFields), { signed: false })).status, 401);
  assert.equal((await post("/hubspot/options/agents", {}, { signed: false })).status, 401);
  const raw = JSON.stringify({ type: "post_call_transcription", data: { conversation_id: "conv_x" } });
  const forged = await realFetch(`${process.env.PUBLIC_URL}/elevenlabs/webhook`, { method: "POST", body: raw, headers: { "elevenlabs-signature": `t=${Math.floor(Date.now() / 1000)},v0=00` } });
  assert.equal(forged.status, 401);
});

test("phone call on a Twilio line: overrides, brief, memory id, ring timeout", async (t) => {
  weekday(t);
  const out = await outputs(await post("/hubspot/agent-call", execution(callFields)));
  assert.equal(out.outcome, "called");
  assert.equal(out.channel, "phone");
  assert.equal(out.conversationId, "conv_tw1");
  assert.equal(out.hs_execution_state, "SUCCESS");
  const { body } = request("/twilio/outbound-call");
  const data = body.conversation_initiation_client_data;
  assert.equal(body.to_number, "+34612345678");
  assert.equal(body.telephony_call_config.ringing_timeout_secs, 30);
  assert.equal(data.user_id, "hubspot-contact-42");
  assert.deepEqual(data.conversation_config_override, {
    agent: { first_message: "Hola Ana, soy Ana.", language: "es" },
    tts: { voice_id: "B".repeat(20) }, // no model chosen: none sent, so no override permission needed
  });
  assert.match(data.dynamic_variables.call_brief, /reactivation call[\s\S]*New homes\./);
  assert.equal(data.dynamic_variables.voicemail_message, "Hola Ana, te llamo luego.");
  assert.equal(data.dynamic_variables.hs_callback, "");
});

test("SIP trunk lines go to the SIP endpoint, async", async (t) => {
  weekday(t);
  const out = await outputs(await post("/hubspot/agent-call", execution({ ...callFields, fromLine: "phone:phnum_sip" })));
  assert.equal(out.callSid, "SIP1");
  assert.equal(request("/sip-trunk/outbound-call").body.async, true);
});

test("WhatsApp call uses the WhatsApp number and the permission template", async (t) => {
  weekday(t);
  const out = await outputs(await post("/hubspot/agent-call", execution({ ...callFields, fromLine: "wa:1234567890" })));
  assert.equal(out.channel, "whatsapp_call");
  const { body } = request("/whatsapp/outbound-call");
  assert.equal(body.whatsapp_user_id, "34699000111"); // hs_whatsapp_phone_number first, without "+"
  assert.equal(body.whatsapp_phone_number_id, "1234567890");
  assert.equal(body.whatsapp_call_permission_request_template_name, "call_permission_request");
});

test("WhatsApp message sends the template with rendered parameters", async (t) => {
  weekday(t);
  const fields = { agent: "agent_abc", whatsappLine: "wa:1234567890", templateName: "lead_followup", templateLanguage: "es", templateParams: "{{firstname}}\nCasa en Menorca", callType: "", campaignContext: "", language: "", waitForResult: "yes" };
  const out = await outputs(await post("/hubspot/agent-message", execution(fields)));
  assert.equal(out.outcome, "message_sent");
  assert.equal(out.hs_execution_state, "BLOCK");
  assert.equal(out.hs_expiration_duration, "P3D");
  const { body } = request("/whatsapp/outbound-message");
  assert.deepEqual(body.template_params, [{ type: "body", parameters: [{ type: "text", text: "Ana" }, { type: "text", text: "Casa en Menorca" }] }]);
  assert.equal(body.conversation_initiation_client_data.dynamic_variables.channel, "whatsapp_message");
  assert.equal(body.conversation_initiation_client_data.conversation_config_override.tts, undefined);
});

test("waiting for the result blocks the step and carries the callback id", async (t) => {
  weekday(t);
  const out = await outputs(await post("/hubspot/agent-call", execution({ ...callFields, waitForResult: "yes" })));
  assert.equal(out.hs_execution_state, "BLOCK");
  assert.equal(out.hs_expiration_duration, "PT2H");
  assert.equal(request("/twilio/outbound-call").body.conversation_initiation_client_data.dynamic_variables.hs_callback, "cb_1");
});

test("skips outside the calling window and reports a bad field without retrying", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-05T10:00:00Z") }); // Saturday
  assert.equal((await outputs(await post("/hubspot/agent-call", execution(callFields)))).outcome, "skipped_outside_hours");
  const bad = await post("/hubspot/agent-call", execution({ ...callFields, agent: "nobody" }));
  assert.equal(bad.status, 200);
  assert.equal((await outputs(bad)).hs_execution_state, "FAIL_CONTINUE");
});

test("the From dropdown lists phone lines and WhatsApp numbers", async () => {
  const page = await (await post("/hubspot/options/lines", { fetchOptions: {} })).json();
  assert.deepEqual(page.options.map((o) => o.value), ["phone:phnum_twilio", "wa:1234567890"]);
  const agents = await (await post("/hubspot/options/agents", { fetchOptions: { q: "sal" } })).json();
  assert.deepEqual(agents.options, [{ label: "Sales", description: "agent_abc", value: "agent_abc" }]);
  assert.match(sent.at(-1).url, /\/v1\/convai\/agents\?.*tags=hubspot.*search=sal/);
});

const vars = (extra) => ({ hs_id: "42", call_source: "hubspot_agent_action", channel: "phone", hs_callback: "cb_9", ...extra });

test("post-call webhook logs the call, writes the outcome and resumes the workflow", async () => {
  conversations.conv_done = {
    conversation_id: "conv_done", status: "done", has_audio: true, user_message_count: 3,
    conversation_initiation_client_data: { dynamic_variables: vars() },
    metadata: { start_time_unix_secs: 1765000000, call_duration_secs: 95, phone_call: { call_result: "answered", external_number: "+34612345678" } },
    transcript: [{ role: "agent", message: "[warm] Hola Ana", time_in_call_secs: 0 }, { role: "user", message: "Hola", time_in_call_secs: 2 }],
    analysis: { call_successful: "success", transcript_summary: "Booked a visit.", call_summary_title: "Visit booked", data_collection_results: { meeting_booked: { value: true } } },
  };
  const result = await (await webhook({ type: "post_call_transcription", data: { conversation_id: "conv_done" } })).json();
  assert.equal(result.outcome, "answered");
  const call = request("/crm/v3/objects/calls").body.properties;
  assert.equal(call.hs_call_status, "COMPLETED");
  assert.equal(call.hs_call_duration, 95_000);
  assert.match(call.hs_call_body, /Booked a visit[\s\S]*Meeting booked: <strong>true[\s\S]*Recording[\s\S]*Hola Ana/);
  const callback = request("/automation/v4/actions/callbacks/cb_9/complete").body.outputFields;
  assert.equal(callback.outcome, "answered");
  assert.equal(callback.callSuccessful, "success");
  assert.equal(callback.dc_meeting_booked, "true");
  assert.equal(callback.hs_execution_state, "SUCCESS");
  // Delivered twice: finished once.
  assert.equal((await (await webhook({ type: "post_call_transcription", data: { conversation_id: "conv_done" } })).json()).reason, "already finished");
});

test("call initiation failure is logged as busy", async () => {
  conversations.conv_busy = { conversation_id: "conv_busy", status: "failed", conversation_initiation_client_data: { dynamic_variables: vars({ hs_callback: "" }) }, metadata: {} };
  const result = await (await webhook({ type: "call_initiation_failure", data: { conversation_id: "conv_busy", failure_reason: "busy" } })).json();
  assert.equal(result.outcome, "busy");
  assert.equal(request("/crm/v3/objects/calls").body.properties.hs_call_status, "BUSY");
  assert.equal(sent.some((r) => r.url.includes("/callbacks/")), false);
});

test("a WhatsApp chat is logged as a communication", async () => {
  conversations.conv_chat = {
    conversation_id: "conv_chat", status: "done", user_message_count: 2,
    conversation_initiation_client_data: { dynamic_variables: vars({ channel: "whatsapp_message", hs_callback: "" }) },
    metadata: { start_time_unix_secs: 1765000000 }, transcript: [{ role: "user", message: "Sí, me interesa" }], analysis: { transcript_summary: "Interested." },
  };
  const result = await (await webhook({ type: "post_call_transcription", data: { conversation_id: "conv_chat" } })).json();
  assert.equal(result.outcome, "replied");
  const comm = request("/crm/v3/objects/communications").body;
  assert.equal(comm.properties.hs_communication_channel_type, "WHATS_APP");
  assert.equal(comm.associations[0].types[0].associationTypeId, 81);
});

test("ignores conversations the action did not start", async () => {
  conversations.conv_other = { conversation_id: "conv_other", status: "done", conversation_initiation_client_data: { dynamic_variables: {} } };
  const result = await (await webhook({ type: "post_call_transcription", data: { conversation_id: "conv_other" } })).json();
  assert.equal(result.finished, false);
});

test("forget contact erases the agent's memory of it", async () => {
  const out = await outputs(await post("/hubspot/forget-contact", execution({ agent: "agent_abc", optOut: "yes" })));
  assert.equal(out.outcome, "forgotten");
  assert.deepEqual(request("/user-memory/erase").body, { user_id: "hubspot-contact-42", opt_out: true });
});
