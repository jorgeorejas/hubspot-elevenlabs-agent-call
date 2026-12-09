// Prepares ElevenLabs agents for the HubSpot actions. Each step is a PATCH that
// ElevenLabs merges into the stored agent: nothing else changes.
//
//   ELEVENLABS_API_KEY=… npm run setup:agents -- agent_aaa agent_bbb [flags]
//
//   (always)      allow the per-call overrides the actions send, tag the agent
//                 with AGENT_TAG, and give every dynamic variable a placeholder
//                 so a prompt that reads {{call_brief}} never meets a missing one
//   --webhook     send this agent's post-call webhook (transcript + call
//                 initiation failures) to ELEVENLABS_WEBHOOK_ID, an existing
//                 workspace webhook pointed at <PUBLIC_URL>/elevenlabs/webhook
//   --voicemail   turn on voicemail detection, leaving {{voicemail_message}}
//   --memory      turn on Memory with workspace_asserted ids (workspace admins
//                 only; configure redaction first)
//   --dry-run     print the PATCH bodies
import { AGENT_TAG } from "../config.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const agentIds = args.filter((a) => a.startsWith("agent_"));
if (!agentIds.length) throw new Error("Pass the agent ids to set up");

const PLACEHOLDERS = {
  hs_id: "0", firstname: "", lastname: "", email: "", call_type: "new_lead",
  call_brief: "No brief for this conversation.", voicemail_message: "", channel: "phone",
  call_source: "", hs_callback: "",
};

const headers = { "xi-api-key": process.env.ELEVENLABS_API_KEY ?? "", "content-type": "application/json" };
const api = process.env.ELEVENLABS_API_URL ?? "https://api.elevenlabs.io";

for (const agentId of agentIds) {
  const current = await (await fetch(`${api}/v1/convai/agents/${agentId}`, { headers })).json();
  const tags = [...new Set([...(current.tags ?? []), ...(AGENT_TAG ? [AGENT_TAG] : [])])];
  const placeholders = { ...PLACEHOLDERS, ...(current.conversation_config?.agent?.dynamic_variables?.dynamic_variable_placeholders ?? {}) };

  const patch = {
    tags,
    conversation_config: {
      agent: {
        dynamic_variables: { dynamic_variable_placeholders: placeholders },
        ...(flags.has("--voicemail")
          ? {
              prompt: {
                built_in_tools: {
                  voicemail_detection: {
                    type: "system",
                    name: "voicemail_detection",
                    description: "",
                    params: { system_tool_type: "voicemail_detection", voicemail_message: "{{voicemail_message}}" },
                  },
                },
              },
            }
          : {}),
      },
    },
    platform_settings: {
      overrides: {
        conversation_config_override: {
          agent: { first_message: true, language: true },
          tts: { model_id: true, voice_id: true },
        },
      },
      ...(flags.has("--webhook")
        ? { workspace_overrides: { webhooks: { post_call_webhook_id: process.env.ELEVENLABS_WEBHOOK_ID, events: ["transcript", "call_initiation_failure"] } } }
        : {}),
      ...(flags.has("--memory")
        ? { privacy: { user_memory: { enabled: true, identity_policy: { rules: [{ verification_method: "workspace_asserted" }] } } } }
        : {}),
    },
  };
  if (flags.has("--webhook") && !process.env.ELEVENLABS_WEBHOOK_ID) throw new Error("--webhook needs ELEVENLABS_WEBHOOK_ID");

  if (flags.has("--dry-run")) {
    console.log(agentId, JSON.stringify(patch, null, 2));
    continue;
  }
  const res = await fetch(`${api}/v1/convai/agents/${agentId}`, { method: "PATCH", headers, body: JSON.stringify(patch) });
  console.log(agentId, current.name ?? "", res.status, res.ok ? "" : (await res.text()).slice(0, 300));
}
