// ElevenLabs rejects per-call overrides unless the agent allows them.
// Turns on first message, voice model and voice for every agent in config.mjs.
//   ELEVENLABS_API_KEY=… npm run enable:overrides
import { AGENTS } from "../config.mjs";

const headers = { "xi-api-key": process.env.ELEVENLABS_API_KEY ?? "", "content-type": "application/json" };
for (const [key, { agentId }] of Object.entries(AGENTS)) {
  const res = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${agentId}`, {
    method: "PATCH",
    headers,
    // The PATCH is merged into the stored agent: nothing else changes.
    body: JSON.stringify({
      platform_settings: {
        overrides: { conversation_config_override: { agent: { first_message: true }, tts: { model_id: true, voice_id: true } } },
      },
    }),
  });
  console.log(key, agentId, res.status);
}
