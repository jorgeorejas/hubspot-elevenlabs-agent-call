// Calls every contact of a HubSpot list in one ElevenLabs batch: scheduled,
// with a concurrency cap, retried and cancelled from the ElevenLabs dashboard.
// Conversations are logged on the contacts by the post-call webhook, exactly
// like the workflow action's.
//
//   npm run batch -- --list 123 --agent agent_xxx --from phone:phnum_xxx \
//     --first-message "Hola {{firstname}}" [--type reactivation] [--notes "…"] \
//     [--at 2026-12-10T10:00] [--concurrency 5] [--name "Reactivation Dec"] [--dry-run]
//
// --from wa:<whatsapp phone_number_id> calls on WhatsApp instead.
import { CALLING_WINDOW, CONTACT_PROPERTIES, DEFAULT_CALL_TYPE, WHATSAPP_CALL_PERMISSION_TEMPLATE, shouldSkip } from "../config.mjs";
import { elevenJson, hubspot } from "../src/apis.mjs";
import { initiationData, pickNumber } from "../src/start.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
};
const dryRun = process.argv.includes("--dry-run");
const listId = arg("list");
const agentId = arg("agent");
const from = /^(phone|wa):(.+)$/.exec(arg("from", ""));
if (!(listId && agentId && from)) throw new Error("--list, --agent and --from (phone:<id> or wa:<id>) are required");
const channel = from[1] === "wa" ? "whatsapp_call" : "phone";
const input = {
  agentId, callType: arg("type", DEFAULT_CALL_TYPE), campaignContext: arg("notes", ""), language: arg("language"),
  firstMessage: arg("first-message", ""), voicemailMessage: arg("voicemail", ""), waitForResult: false,
};

// 1. list members
const ids = [];
for (let after; ;) {
  const page = await hubspot(`/crm/v3/lists/${listId}/memberships?limit=250${after ? `&after=${after}` : ""}`);
  ids.push(...page.results.map((r) => r.recordId));
  after = page.paging?.next?.after;
  if (!after) break;
}

// 2. their properties, 100 at a time
const contacts = [];
for (let i = 0; i < ids.length; i += 100) {
  const page = await hubspot("/crm/v3/objects/contacts/batch/read", {
    method: "POST",
    body: JSON.stringify({ properties: CONTACT_PROPERTIES, inputs: ids.slice(i, i + 100).map((id) => ({ id })) }),
  });
  contacts.push(...page.results);
}

// 3. recipients
const skipped = [];
const recipients = [];
for (const c of contacts) {
  const props = c.properties ?? {};
  const number = pickNumber(props, channel);
  const reason = !number ? "no number" : shouldSkip(props, channel);
  if (reason) { skipped.push(`${c.id}: ${reason}`); continue; }
  recipients.push({
    id: String(c.id),
    ...(channel === "phone" ? { phone_number: number } : { whatsapp_user_id: number.slice(1) }),
    conversation_initiation_client_data: initiationData({ input, contactId: c.id, props, channel }),
  });
}

const at = arg("at");
const body = {
  call_name: arg("name", `HubSpot list ${listId}`),
  agent_id: agentId,
  recipients,
  timezone: CALLING_WINDOW.timezone,
  target_concurrency_limit: Number(arg("concurrency", "5")),
  ...(at ? { scheduled_time_unix: Math.floor(new Date(at).getTime() / 1000) } : {}),
  ...(channel === "phone"
    ? { agent_phone_number_id: from[2] }
    : {
        whatsapp_params: {
          whatsapp_phone_number_id: from[2],
          whatsapp_call_permission_request_template_name: WHATSAPP_CALL_PERMISSION_TEMPLATE.name,
          whatsapp_call_permission_request_template_language_code: WHATSAPP_CALL_PERMISSION_TEMPLATE.language,
        },
      }),
};

console.log(`${contacts.length} contacts, ${recipients.length} to call, ${skipped.length} skipped`);
if (skipped.length) console.log(skipped.join("\n"));
if (dryRun) {
  console.log(JSON.stringify({ ...body, recipients: recipients.slice(0, 2) }, null, 2));
} else if (recipients.length) {
  const batch = await elevenJson("/v1/convai/batch-calling/submit", { method: "POST", body: JSON.stringify(body) });
  console.log(`batch ${batch.id} ${batch.status}, scheduled ${batch.total_calls_scheduled}`);
}
