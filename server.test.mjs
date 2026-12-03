import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";

const PORT = 38917;
process.env.PUBLIC_URL = `http://localhost:${PORT}`;
process.env.HUBSPOT_CLIENT_SECRET = "test-secret";
process.env.HUBSPOT_ACCESS_TOKEN = "test-token";
process.env.ELEVENLABS_API_KEY = "test-key";

const realFetch = globalThis.fetch;
const outbound = [];
// Stand-ins for HubSpot and ElevenLabs.
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith(process.env.PUBLIC_URL)) return realFetch(input, init);
  const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
  if (url.includes("/crm/v3/objects/contacts/")) return reply({ properties: { firstname: "Ana ", phone: "612 345 678" } });
  if (url.includes("/twilio/outbound-call")) {
    outbound.push(JSON.parse(init.body));
    return reply({ success: true, conversation_id: "conv_abc123", callSid: "CA1" });
  }
  if (url.includes("/v2/voices")) return reply({ voices: [{ voice_id: "A".repeat(20), name: "Ana", labels: { language: "es" } }], has_more: false });
  throw new Error(`unexpected fetch ${url}`);
};

const { server } = await import("./server.mjs");
before(() => new Promise((resolve) => server.listen(PORT, resolve)));
after(() => server.close());

const post = (path, body, { sign = true } = {}) => {
  const raw = JSON.stringify(body);
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", "test-secret").update(`POST${process.env.PUBLIC_URL}${path}${raw}${timestamp}`).digest("base64");
  return realFetch(`${process.env.PUBLIC_URL}${path}`, {
    method: "POST",
    body: raw,
    headers: sign ? { "x-hubspot-signature-v3": signature, "x-hubspot-request-timestamp": timestamp } : {},
  });
};

const execution = (inputFields) => ({ object: { objectId: 42, objectType: "CONTACT" }, inputFields });
const fields = { agent: "sales", fromNumber: "main", firstMessage: "Hola {{firstname}}, soy Ana.", voiceModel: "", callType: "reactivation", campaignContext: "New homes.", voice: "B".repeat(20) };

test("refuses a request HubSpot did not sign", async () => {
  assert.equal((await post("/hubspot/agent-call", execution(fields), { sign: false })).status, 401);
  assert.equal((await post("/hubspot/agent-call/voices", {}, { sign: false })).status, 401);
});

test("places the call with first message, voice and call brief", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-03T10:00:00Z") }); // Thursday 11:00 Madrid
  const res = await post("/hubspot/agent-call", execution(fields));
  const { outputFields } = await res.json();
  assert.equal(outputFields.outcome, "called");
  assert.equal(outputFields.conversationId, "conv_abc123");
  assert.equal(outputFields.hs_execution_state, "SUCCESS");
  const data = outbound.at(-1).conversation_initiation_client_data;
  assert.equal(outbound.at(-1).to_number, "+34612345678");
  assert.equal(data.conversation_config_override.agent.first_message, "Hola Ana, soy Ana.");
  assert.deepEqual(data.conversation_config_override.tts, { model_id: "eleven_flash_v2_5", voice_id: "B".repeat(20) });
  assert.match(data.dynamic_variables.call_brief, /reactivation call[\s\S]*New homes\./);
});

test("skips outside the calling window and reports a bad field without retrying", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-05T10:00:00Z") }); // Saturday
  const skipped = await (await post("/hubspot/agent-call", execution(fields))).json();
  assert.equal(skipped.outputFields.outcome, "skipped_outside_hours");
  const bad = await post("/hubspot/agent-call", execution({ ...fields, agent: "nobody" }));
  assert.equal(bad.status, 200);
  assert.equal((await bad.json()).outputFields.hs_execution_state, "FAIL_CONTINUE");
});

test("lists saved voices as HubSpot options", async () => {
  const page = await (await post("/hubspot/agent-call/voices", { fetchOptions: { q: "ana" } })).json();
  assert.deepEqual(page, { options: [{ label: "Ana", description: "es", value: "A".repeat(20) }], searchable: true });
});
