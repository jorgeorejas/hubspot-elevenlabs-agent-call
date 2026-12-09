// What happens when a conversation ends: log it on the contact, copy the
// agent's analysis into HubSpot, and resume the workflow step that waited.
import { createHmac } from "node:crypto";
import { DATA_COLLECTION } from "../config.mjs";
import { PUBLIC_URL, elevenJson, env, hubspot } from "./apis.mjs";
import { clock, escapeHtml, userIdFor } from "./util.mjs";

const CALL_SOURCE = "hubspot_agent_action";

// HubSpot's default call outcomes (hs_call_disposition).
const DISPOSITION = {
  answered: "f240bbac-87c9-4f6e-bf70-924b57d47db7", // Connected
  voicemail: "b2cf5968-551e-4856-9783-52b3da59a7d0", // Left voicemail
  busy: "9d9162e7-6cf3-4944-bf63-4dff82258764", // Busy
  no_answer: "73a0d17f-1163-4015-bdd5-ec830791da20", // No answer
  declined: "73a0d17f-1163-4015-bdd5-ec830791da20",
  failed: "17b47fee-58de-441e-a44c-c6300d46f273", // Wrong number
};
const CALL_STATUS = { answered: "COMPLETED", voicemail: "COMPLETED", busy: "BUSY", no_answer: "NO_ANSWER", declined: "NO_ANSWER", failed: "FAILED" };

export const recordingSignature = (conversationId) =>
  createHmac("sha256", env("HUBSPOT_CLIENT_SECRET")).update(`recording:${conversationId}`).digest("hex").slice(0, 32);

/** answered | voicemail | busy | no_answer | declined | failed | replied | no_reply */
export function outcomeOf(conv, failureReason) {
  if (failureReason) return { busy: "busy", "no-answer": "no_answer" }[failureReason] ?? "failed";
  const channel = conv.conversation_initiation_client_data?.dynamic_variables?.channel;
  const m = conv.metadata ?? {};
  if (channel === "whatsapp_message") return (conv.user_message_count ?? 0) > 0 ? "replied" : "no_reply";
  if (m.whatsapp?.call_permission_request?.state === "declined") return "declined";
  const result = m.phone_call?.call_result ?? m.whatsapp?.call_result;
  if (result) return result;
  // Older conversations without call_result.
  return (m.call_duration_secs ?? 0) > 0 && (conv.transcript?.length ?? 0) > 1 ? "answered" : "no_answer";
}

function transcriptHtml(conv) {
  return (conv.transcript ?? [])
    .map((t) => ({ ...t, message: (t.message ?? "").replace(/\[[^\]\n]{1,40}\]\s*/g, "").trim() })) // drop audio tags
    .filter((t) => t.message)
    .map((t) => `<p><strong>${clock(t.time_in_call_secs ?? 0)} ${t.role === "agent" ? "Agent" : "Lead"}:</strong> ${escapeHtml(t.message)}</p>`)
    .join("");
}

/** data_collection_results → { id: value } for the ids listed in config. */
function collected(conv) {
  const results = conv.analysis?.data_collection_results ?? {};
  return Object.fromEntries(Object.keys(DATA_COLLECTION).map((id) => [id, results[id]?.value ?? null]));
}

async function logOnContact({ conv, contactId, outcome, channel }) {
  const m = conv.metadata ?? {};
  const seconds = m.call_duration_secs ?? 0;
  const timestamp = (m.start_time_unix_secs ?? Math.floor(Date.now() / 1000)) * 1000;
  const summary = conv.analysis?.transcript_summary?.trim();
  const title = conv.analysis?.call_summary_title?.trim();
  const verdict = conv.analysis?.call_successful;
  const evaluation = Object.values(conv.analysis?.evaluation_criteria_results ?? {})
    .map((r) => `<li>${escapeHtml(r.criteria_id)}: <strong>${escapeHtml(r.result)}</strong>${r.rationale ? ` · ${escapeHtml(r.rationale)}` : ""}</li>`)
    .join("");
  const data = Object.entries(collected(conv)).filter(([, v]) => v != null)
    .map(([id, v]) => `<li>${escapeHtml(DATA_COLLECTION[id].label)}: <strong>${escapeHtml(v)}</strong></li>`).join("");
  const header = [
    summary && `<p>${escapeHtml(summary)}</p>`,
    verdict && verdict !== "unknown" && `<p>Result: <strong>${verdict === "success" ? "success" : "not successful"}</strong></p>`,
    data && `<ul>${data}</ul>`,
    evaluation && `<p>Evaluation</p><ul>${evaluation}</ul>`,
  ].filter(Boolean).join("");

  if (channel === "whatsapp_message") {
    // WhatsApp text conversations are HubSpot "communications".
    const created = await hubspot("/crm/v3/objects/communications", {
      method: "POST",
      body: JSON.stringify({
        properties: {
          hs_timestamp: timestamp,
          hs_communication_channel_type: "WHATS_APP",
          hs_communication_logged_from: "CRM",
          hs_communication_body: `<p><strong>AI agent on WhatsApp${title ? `: ${escapeHtml(title)}` : ""}</strong></p>${header}${transcriptHtml(conv)}`,
        },
        // 81 = communication → contact
        associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 81 }] }],
      }),
    });
    return created.id;
  }

  const recording = conv.has_audio ? `${PUBLIC_URL()}/recordings/${recordingSignature(conv.conversation_id)}/${conv.conversation_id}.mp3` : "";
  const via = channel === "whatsapp_call" ? "WhatsApp" : "phone";
  const created = await hubspot("/crm/v3/objects/calls", {
    method: "POST",
    body: JSON.stringify({
      properties: {
        hs_timestamp: timestamp,
        hs_call_title: `AI agent call (${via})${title ? ` · ${title}` : ""}`,
        hs_call_body: `${header}${recording ? `<p><a href="${recording}">Recording</a></p>` : ""}${transcriptHtml(conv)}`,
        hs_call_direction: "OUTBOUND",
        hs_call_status: CALL_STATUS[outcome] ?? "COMPLETED",
        hs_call_disposition: DISPOSITION[outcome] ?? DISPOSITION.answered,
        hs_call_duration: seconds * 1000,
        hs_call_from_number: m.phone_call?.agent_number ?? "",
        hs_call_to_number: m.phone_call?.external_number ?? m.whatsapp?.recipient?.phone ?? "",
        ...(recording ? { hs_call_recording_url: recording } : {}),
      },
      // 194 = call → contact
      associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 194 }] }],
    }),
  });
  return created.id;
}

/** Writes data collection values on the contact, for the ids mapped to a property. */
async function updateContact(conv, contactId) {
  const values = collected(conv);
  const properties = Object.fromEntries(
    Object.entries(DATA_COLLECTION).filter(([id, d]) => d.property && values[id] != null).map(([id, d]) => [d.property, String(values[id])]),
  );
  if (!Object.keys(properties).length) return false;
  await hubspot(`/crm/v3/objects/contacts/${contactId}`, { method: "PATCH", body: JSON.stringify({ properties }) });
  return true;
}

/** Resumes a workflow step that answered BLOCK, with the real result as its outputs. */
async function completeCallback(callbackId, conv, outcome) {
  const values = collected(conv);
  const outputFields = {
    outcome,
    channel: conv.conversation_initiation_client_data?.dynamic_variables?.channel ?? "",
    conversationId: conv.conversation_id ?? "",
    callSuccessful: conv.analysis?.call_successful ?? "unknown",
    summary: (conv.analysis?.transcript_summary ?? "").slice(0, 1000),
    durationSeconds: String(conv.metadata?.call_duration_secs ?? 0),
    ...Object.fromEntries(Object.entries(values).map(([id, v]) => [`dc_${id}`, v == null ? "" : String(v)])),
    hs_execution_state: outcome === "failed" ? "FAIL_CONTINUE" : "SUCCESS",
  };
  await hubspot(`/automation/v4/actions/callbacks/${callbackId}/complete`, { method: "POST", body: JSON.stringify({ outputFields }) });
}

// ---------------------------------------------------------------- action: forget the contact (Memory)

/**
 * Erases what an agent remembers about the contact (ElevenLabs Memory is per
 * agent and per user_id) and, with optOut, stops it remembering again.
 * Conversations themselves are not deleted.
 */
export async function runForgetAction(body) {
  const contactId = body?.object?.objectId;
  const agentId = body?.inputFields?.agent;
  if (!contactId || !/^agent_[A-Za-z0-9]+$/.test(agentId ?? "")) return { outcome: "failed", detail: "Contact and agent are required" };
  const optOut = body.inputFields.optOut === "yes";
  if (process.env.DRY_RUN === "1") return { outcome: "forgotten", detail: `DRY_RUN erase ${userIdFor(contactId)} opt_out=${optOut}` };
  const res = await elevenJson(`/v1/convai/agents/${agentId}/user-memory/erase`, {
    method: "POST",
    body: JSON.stringify({ user_id: userIdFor(contactId), opt_out: optOut }),
  });
  return { outcome: "forgotten", detail: `erased at ${res.erased_at_unix_secs}${res.opted_out ? ", opted out" : ""}` };
}

const done = new Set(); // a restart forgets it; the webhook path does not retry on 200

/**
 * Reads the conversation back from ElevenLabs (only the id is trusted) and
 * finishes it once. `failureReason` comes from a call_initiation_failure webhook.
 */
export async function finishConversation(conversationId, { failureReason } = {}) {
  if (done.has(conversationId)) return { finished: false, reason: "already finished" };
  const conv = await elevenJson(`/v1/convai/conversations/${conversationId}`);
  const vars = conv.conversation_initiation_client_data?.dynamic_variables ?? {};
  if (vars.call_source !== CALL_SOURCE || !vars.hs_id) return { finished: false, reason: "not started by the action" };
  if (!failureReason && !["done", "failed"].includes(conv.status)) return { finished: false, reason: `status ${conv.status}` };
  done.add(conversationId);

  const outcome = outcomeOf(conv, failureReason);
  const contactId = String(vars.hs_id);
  const engagementId = await logOnContact({ conv, contactId, outcome, channel: vars.channel });
  const updated = await updateContact(conv, contactId);
  if (vars.hs_callback) await completeCallback(vars.hs_callback, conv, outcome);
  return { finished: true, outcome, engagementId, contactUpdated: updated, workflowResumed: Boolean(vars.hs_callback) };
}

/**
 * Without a post-call webhook, poll the conversation until it ends. With
 * ELEVENLABS_WEBHOOK_SECRET set this does nothing: the webhook finishes it.
 */
export function watchConversation(conversationId, deadline = Date.now() + 45 * 60_000) {
  if (process.env.ELEVENLABS_WEBHOOK_SECRET) return;
  setTimeout(async () => {
    try {
      const result = await finishConversation(conversationId);
      if (!result.reason?.startsWith("status ")) return console.log("[finish]", conversationId, result);
    } catch (error) {
      console.error("[finish]", conversationId, String(error));
    }
    if (Date.now() < deadline) watchConversation(conversationId, deadline);
  }, 30_000).unref();
}
