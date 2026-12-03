// Writes the HubSpot app + workflow action definition from config.mjs.
//   PUBLIC_URL=https://your-host npm run build:action
import { mkdirSync, writeFileSync } from "node:fs";
import { AGENTS, CALL_TYPES, NUMBERS, TTS_MODELS } from "../config.mjs";

const publicUrl = (process.env.PUBLIC_URL ?? "").replace(/\/$/, "");
if (!publicUrl.startsWith("https://")) throw new Error("PUBLIC_URL must be the https URL HubSpot will call");

const options = (record) => Object.entries(record).map(([value, v]) => ({ value, label: typeof v === "string" ? v : v.label }));
const select = (name, record, isRequired) => ({
  typeDefinition: { name, type: "enumeration", fieldType: "select", options: options(record) },
  supportedValueTypes: ["STATIC_VALUE"],
  isRequired,
});
const text = (name, isRequired) => ({
  typeDefinition: { name, type: "string", fieldType: "textarea" },
  supportedValueTypes: ["STATIC_VALUE"],
  isRequired,
});
const output = (name) => ({ typeDefinition: { name, type: "string", fieldType: "text" } });

const action = {
  uid: "agent-call-action",
  type: "workflow-action",
  config: {
    actionUrl: `${publicUrl}/hubspot/agent-call`,
    isPublished: true,
    supportedClients: [{ client: "WORKFLOWS" }],
    objectTypes: ["0-1"],
    inputFields: [
      select("agent", AGENTS, true),
      select("callType", CALL_TYPES, false),
      select("fromNumber", NUMBERS, true),
      text("firstMessage", true),
      text("campaignContext", false),
      {
        // Options are fetched from our server each time the dropdown opens.
        typeDefinition: { name: "voice", type: "enumeration", fieldType: "select", optionsUrl: `${publicUrl}/hubspot/agent-call/voices` },
        supportedValueTypes: ["STATIC_VALUE"],
        isRequired: false,
      },
      select("voiceModel", TTS_MODELS, false),
    ],
    outputFields: [
      {
        typeDefinition: {
          name: "outcome", type: "enumeration", fieldType: "select",
          options: [
            { value: "called", label: "Call placed" },
            { value: "skipped_no_phone", label: "No valid phone" },
            { value: "skipped_outside_hours", label: "Outside calling hours" },
            { value: "skipped_do_not_call", label: "Contact must not be called" },
            { value: "failed", label: "Error" },
          ],
        },
      },
      output("detail"), output("conversationId"), output("callSid"),
    ],
    labels: {
      en: {
        actionName: "AI agent call",
        actionDescription: "An ElevenLabs voice agent phones the contact.",
        actionCardContent: "{{agent}} calls from {{fromNumber}}",
        appDisplayName: "Agent Calls",
        inputFieldLabels: {
          agent: "Agent", callType: "Call type", fromNumber: "Number to call from",
          firstMessage: "First message", campaignContext: "Campaign notes", voice: "Voice", voiceModel: "Voice model",
        },
        inputFieldDescriptions: {
          callType: "What the call is for. Changes the brief the agent receives. Empty: new lead.",
          firstMessage: "First thing the agent says. Accepts {{firstname}}.",
          campaignContext: "Optional facts the agent may use on this campaign.",
          voice: "One of the workspace's saved ElevenLabs voices. Empty: the agent's usual voice.",
        },
        outputFieldLabels: { outcome: "Outcome", detail: "Detail", conversationId: "Conversation id (ElevenLabs)", callSid: "Call id (Twilio)" },
      },
    },
  },
};

const app = {
  uid: "agent-calls-app",
  type: "app",
  config: {
    name: "Agent Calls",
    description: "Lets a HubSpot workflow have an ElevenLabs voice agent phone the enrolled contact.",
    distribution: "private",
    auth: { type: "static", requiredScopes: ["crm.objects.contacts.read", "crm.objects.contacts.write", "oauth"], optionalScopes: [], conditionallyRequiredScopes: [] },
    permittedUrls: { fetch: [publicUrl], iframe: [], img: [] },
    support: { supportEmail: "you@example.com", documentationUrl: publicUrl, supportUrl: publicUrl, supportPhone: "+15550100000" },
  },
};

const dir = new URL("../hubspot/src/app/", import.meta.url);
mkdirSync(new URL("workflow-actions/", dir), { recursive: true });
writeFileSync(new URL("app-hsmeta.json", dir), `${JSON.stringify(app, null, 2)}\n`);
writeFileSync(new URL("workflow-actions/agent-call-hsmeta.json", dir), `${JSON.stringify(action, null, 2)}\n`);
console.log("wrote hubspot/src/app/*.json for", publicUrl);
