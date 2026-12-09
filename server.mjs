// HubSpot workflow actions → ElevenLabs agents, by phone and WhatsApp. No dependencies.
//
//   POST /hubspot/agent-call               action "AI agent call" (phone or WhatsApp call)
//   POST /hubspot/agent-message            action "AI agent WhatsApp message"
//   POST /hubspot/forget-contact           action "Agent forgets contact" (Memory)
//   POST /hubspot/options/{agents,lines,whatsapp-lines,voices}   live dropdowns
//   POST /elevenlabs/webhook               ElevenLabs post-call webhook (signed)
//   GET  /recordings/:sig/:id.mp3          recording linked from the HubSpot call
//   POST /post-call                        finish a conversation by hand: {"conversation_id":"conv_…"}
//   GET  /health
//
// Every /hubspot/* request must carry a valid HubSpot v3 signature.
import { createServer } from "node:http";
import { PUBLIC_URL, eleven, isFromElevenLabs, isFromHubSpot } from "./src/apis.mjs";
import { finishConversation, recordingSignature, runForgetAction } from "./src/finish.mjs";
import { agentOptions, lineOptions, runCallAction, runMessageAction, voiceOptions } from "./src/start.mjs";
import { safeJson } from "./src/util.mjs";

const ACTIONS = { "/hubspot/agent-call": runCallAction, "/hubspot/agent-message": runMessageAction, "/hubspot/forget-contact": runForgetAction };
const OPTIONS = {
  "/hubspot/options/agents": (o) => agentOptions(o),
  "/hubspot/options/lines": (o) => lineOptions(o),
  "/hubspot/options/whatsapp-lines": (o) => lineOptions(o, { whatsappOnly: true }),
  "/hubspot/options/voices": (o) => voiceOptions(o),
};

const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
};
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const isConversationId = (id) => /^conv_[A-Za-z0-9]+$/.test(id ?? "");

export const server = createServer(async (req, res) => {
  const path = new URL(req.url, PUBLIC_URL()).pathname;
  try {
    if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true });

    if (req.method === "POST" && (ACTIONS[path] || OPTIONS[path])) {
      const raw = await readBody(req);
      if (!isFromHubSpot(req.headers, path, raw)) return json(res, 401, { error: "Invalid signature" });
      const body = safeJson(raw);
      if (OPTIONS[path]) return json(res, 200, await OPTIONS[path](body?.fetchOptions ?? {}));
      // Always 200: a non-2xx makes HubSpot retry for up to three days.
      let fields;
      try {
        fields = await ACTIONS[path](body);
      } catch (error) {
        fields = { outcome: "failed", detail: String(error).slice(0, 500) };
      }
      const state = fields.hs_execution_state ?? (fields.outcome === "failed" ? "FAIL_CONTINUE" : "SUCCESS");
      return json(res, 200, { outputFields: { detail: "", conversationId: "", callSid: "", channel: "", ...fields, hs_execution_state: state } });
    }

    if (req.method === "POST" && path === "/elevenlabs/webhook") {
      const raw = await readBody(req);
      if (!isFromElevenLabs(req.headers, raw)) return json(res, 401, { error: "Invalid signature" });
      const event = safeJson(raw);
      const id = event?.data?.conversation_id;
      // Audio and other events are acknowledged and ignored: the recording is streamed on demand.
      if (!["post_call_transcription", "call_initiation_failure"].includes(event?.type) || !isConversationId(id)) return json(res, 200, { ignored: true });
      const failureReason = event.type === "call_initiation_failure" ? event.data.failure_reason ?? "unknown" : undefined;
      // A 5xx makes ElevenLabs retry (30 s, 2 min, 8 min, 30 min) if retries are on for the webhook.
      return json(res, 200, await finishConversation(id, { failureReason }));
    }

    if (req.method === "POST" && path === "/post-call") {
      const body = safeJson(await readBody(req));
      const id = body?.conversation_id ?? body?.data?.conversation_id;
      // Only the id is trusted; the conversation is read back from ElevenLabs.
      if (!isConversationId(id)) return json(res, 400, { error: "conversation_id required" });
      return json(res, 200, await finishConversation(id));
    }

    const recording = path.match(/^\/recordings\/([a-f0-9]{32})\/(conv_[A-Za-z0-9]+)\.mp3$/);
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
  server.listen(port, () => console.log(`listening on :${port}, public URL ${PUBLIC_URL()}`));
}
