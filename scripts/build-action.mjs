// Writes the HubSpot app and its three workflow actions from config.mjs.
//   PUBLIC_URL=https://your-host npm run build:action
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { CALL_TYPES, DATA_COLLECTION, LANGUAGES, TTS_MODELS } from "../config.mjs";

const publicUrl = (process.env.PUBLIC_URL ?? "").replace(/\/$/, "");
if (!publicUrl.startsWith("https://")) throw new Error("PUBLIC_URL must be the https URL HubSpot will call");

const options = (record) => Object.entries(record).map(([value, v]) => ({ value, label: typeof v === "string" ? v : v.label }));
const field = (typeDefinition, isRequired, supportedValueTypes = ["STATIC_VALUE"]) => ({ typeDefinition, supportedValueTypes, isRequired });
const select = (name, record, isRequired) => field({ name, type: "enumeration", fieldType: "select", options: options(record) }, isRequired);
const live = (name, path, isRequired) => field({ name, type: "enumeration", fieldType: "select", optionsUrl: `${publicUrl}${path}` }, isRequired);
const text = (name, isRequired, fieldType = "textarea") => field({ name, type: "string", fieldType }, isRequired);
const yesNo = (name) => select(name, { no: "No", yes: "Yes" }, false);
const output = (name) => ({ typeDefinition: { name, type: "string", fieldType: "text" } });

const OUTCOMES = {
  called: "Call placed (not waiting)",
  message_sent: "WhatsApp sent (not waiting)",
  answered: "Answered",
  voicemail: "Voicemail",
  no_answer: "No answer",
  busy: "Busy",
  declined: "Declined the WhatsApp call",
  replied: "Replied on WhatsApp",
  no_reply: "No reply on WhatsApp",
  skipped_no_phone: "No valid number",
  skipped_outside_hours: "Outside calling hours",
  skipped_do_not_call: "Contact must not be contacted",
  failed: "Error",
};
const outcomeField = { typeDefinition: { name: "outcome", type: "enumeration", fieldType: "select", options: options(OUTCOMES) } };
const successField = {
  typeDefinition: { name: "callSuccessful", type: "enumeration", fieldType: "select", options: options({ success: "Success", failure: "Failure", unknown: "Unknown" }) },
};
const conversationOutputs = [
  outcomeField, output("detail"), output("channel"), output("conversationId"), output("callSid"),
  // Filled only when the step waits for the result.
  successField, output("summary"), output("durationSeconds"),
  ...Object.keys(DATA_COLLECTION).map((id) => output(`dc_${id}`)),
];
const conversationOutputLabels = {
  outcome: "Outcome", detail: "Detail", channel: "Channel", conversationId: "Conversation id (ElevenLabs)", callSid: "Call id (Twilio / SIP)",
  callSuccessful: "Agent's verdict", summary: "Summary", durationSeconds: "Duration (s)",
  ...Object.fromEntries(Object.entries(DATA_COLLECTION).map(([id, d]) => [`dc_${id}`, d.label])),
};

const commonInputs = [
  live("agent", "/hubspot/options/agents", true),
  select("callType", CALL_TYPES, false),
  text("campaignContext", false),
  select("language", LANGUAGES, false),
  yesNo("waitForResult"),
];
const commonInputLabels = { agent: "Agent", callType: "Purpose", campaignContext: "Campaign notes", language: "Language", waitForResult: "Wait for the result" };
const commonInputDescriptions = {
  agent: "ElevenLabs agents, loaded live.",
  callType: "What the conversation is for. Changes the brief the agent receives. Empty: new lead.",
  campaignContext: "Optional facts the agent may use on this campaign.",
  language: "Empty: the agent's own language.",
  waitForResult: "Yes: the workflow waits until the conversation ends and can branch on the outcome, the agent's verdict and the collected data.",
};

const action = (uid, path, inputFields, outputFields, labels) => ({
  uid,
  type: "workflow-action",
  config: {
    actionUrl: `${publicUrl}${path}`,
    isPublished: true,
    supportedClients: [{ client: "WORKFLOWS" }],
    objectTypes: ["0-1"],
    inputFields,
    outputFields,
    labels: { en: { appDisplayName: "ElevenLabs Agents", ...labels } },
  },
});

const callAction = action(
  "agent-call-action", "/hubspot/agent-call",
  [
    ...commonInputs,
    live("fromLine", "/hubspot/options/lines", true),
    text("firstMessage", true),
    text("voicemailMessage", false),
    live("voice", "/hubspot/options/voices", false),
    select("voiceModel", TTS_MODELS, false),
  ],
  conversationOutputs,
  {
    actionName: "AI agent call",
    actionDescription: "An ElevenLabs agent calls the contact by phone or WhatsApp.",
    actionCardContent: "{{agent}} calls from {{fromLine}}",
    inputFieldLabels: { ...commonInputLabels, fromLine: "Call from", firstMessage: "First message", voicemailMessage: "Voicemail message", voice: "Voice", voiceModel: "Voice model" },
    inputFieldDescriptions: {
      ...commonInputDescriptions,
      fromLine: "📞 phone lines (Twilio or SIP trunk) and 💬 WhatsApp numbers connected to ElevenLabs.",
      firstMessage: "First thing the agent says. Accepts {{firstname}}.",
      voicemailMessage: "Left on voicemail by the agent's voicemail detection. Accepts {{firstname}}. Empty: hang up.",
      voice: "One of the workspace's saved voices. Empty: the agent's usual voice.",
    },
    outputFieldLabels: conversationOutputLabels,
  },
);

const messageAction = action(
  "agent-whatsapp-action", "/hubspot/agent-message",
  [
    ...commonInputs,
    live("whatsappLine", "/hubspot/options/whatsapp-lines", true),
    text("templateName", true, "text"),
    text("templateLanguage", true, "text"),
    text("templateParams", false),
  ],
  conversationOutputs,
  {
    actionName: "AI agent WhatsApp message",
    actionDescription: "Sends a WhatsApp template; when the contact replies, the ElevenLabs agent takes over the chat.",
    actionCardContent: "{{agent}} writes from {{whatsappLine}} ({{templateName}})",
    inputFieldLabels: { ...commonInputLabels, whatsappLine: "WhatsApp number", templateName: "Template name", templateLanguage: "Template language", templateParams: "Template parameters" },
    inputFieldDescriptions: {
      ...commonInputDescriptions,
      templateName: "Name of a Meta-approved template on that number.",
      templateLanguage: "Language code of the template, e.g. es or en_US.",
      templateParams: "One body parameter per line, in order. Accepts {{firstname}}.",
      waitForResult: "Yes: the workflow waits (up to the configured limit) until the chat ends.",
    },
    outputFieldLabels: conversationOutputLabels,
  },
);

const forgetAction = action(
  "agent-forget-action", "/hubspot/forget-contact",
  [live("agent", "/hubspot/options/agents", true), yesNo("optOut")],
  [{ typeDefinition: { name: "outcome", type: "enumeration", fieldType: "select", options: options({ forgotten: "Forgotten", failed: "Error" }) } }, output("detail")],
  {
    actionName: "Agent forgets contact",
    actionDescription: "Erases what an ElevenLabs agent remembers about the contact (Memory).",
    actionCardContent: "{{agent}} forgets the contact",
    inputFieldLabels: { agent: "Agent", optOut: "Never remember again" },
    inputFieldDescriptions: { optOut: "Yes: the agent stops building memory for this contact." },
    outputFieldLabels: { outcome: "Outcome", detail: "Detail" },
  },
);

const app = {
  uid: "agent-calls-app",
  type: "app",
  config: {
    name: "ElevenLabs Agents",
    description: "Lets HubSpot workflows have ElevenLabs agents call or WhatsApp the enrolled contact.",
    distribution: "private",
    auth: {
      type: "static",
      requiredScopes: ["crm.objects.contacts.read", "crm.objects.contacts.write", "crm.lists.read", "automation", "oauth"],
      optionalScopes: [],
      conditionallyRequiredScopes: [],
    },
    permittedUrls: { fetch: [publicUrl], iframe: [], img: [] },
    support: { supportEmail: "you@example.com", documentationUrl: publicUrl, supportUrl: publicUrl, supportPhone: "+15550100000" },
  },
};

const dir = new URL("../hubspot/src/app/", import.meta.url);
rmSync(new URL("workflow-actions/", dir), { recursive: true, force: true });
mkdirSync(new URL("workflow-actions/", dir), { recursive: true });
writeFileSync(new URL("app-hsmeta.json", dir), `${JSON.stringify(app, null, 2)}\n`);
for (const [file, def] of [["agent-call", callAction], ["agent-whatsapp", messageAction], ["agent-forget", forgetAction]]) {
  writeFileSync(new URL(`workflow-actions/${file}-hsmeta.json`, dir), `${JSON.stringify(def, null, 2)}\n`);
}
console.log("wrote hubspot/src/app/*.json for", publicUrl);
