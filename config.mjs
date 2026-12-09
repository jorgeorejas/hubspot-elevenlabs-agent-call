// Everything a workflow builder can pick in the HubSpot actions that is not
// read live from ElevenLabs. `npm run build:action` writes the HubSpot
// definitions from this file, so the two never drift.
//
// Agents, phone numbers, WhatsApp accounts and voices are NOT listed here:
// the dropdowns load them live from the ElevenLabs API.

/** Only agents with this tag appear in the Agent dropdown. undefined = every agent. */
export const AGENT_TAG = "hubspot";

/** Voice models offered per call. Use model ids your agents accept. */
export const TTS_MODELS = {
  eleven_flash_v2_5: "Flash v2.5 · lowest latency",
  eleven_turbo_v2_5: "Turbo v2.5 · balanced",
  eleven_v3_conversational: "v3 conversational · most expressive",
};
export const DEFAULT_TTS_MODEL = "eleven_flash_v2_5";

/** Conversation languages offered per call. "" keeps the agent's own. */
export const LANGUAGES = { es: "Spanish", en: "English", fr: "French", de: "German", it: "Italian", pt: "Portuguese" };

/**
 * What the conversation is for. The text reaches the agent as the `call_brief`
 * dynamic variable: put `{{call_brief}}` in the agent's prompt.
 */
export const CALL_TYPES = {
  new_lead: {
    label: "New lead · full qualification",
    brief: "A new lead who asked for information recently. Run the full qualification.",
  },
  reactivation: {
    label: "Reactivation · old lead, ask the minimum and book",
    brief:
      "A reactivation call. This person asked for information months ago and never replied. They may not remember us. Say in one sentence who we are and why you call, ask at most three questions, then offer the meeting. If they are not interested, say goodbye in one sentence and end the call.",
  },
};
export const DEFAULT_CALL_TYPE = "new_lead";

/** Contact properties read before the conversation and passed as dynamic variables. */
export const CONTACT_PROPERTIES = ["firstname", "lastname", "email", "phone", "mobilephone", "hs_whatsapp_phone_number", "hs_language", "hs_lead_status", "lifecyclestage"];

/**
 * Return a reason to leave the contact alone, or null to go ahead.
 * `channel` is "phone", "whatsapp_call" or "whatsapp_message".
 */
export function shouldSkip(props, _channel) {
  if (props.lifecyclestage === "customer") return "contact is a customer";
  return null;
}

/** Calls and WhatsApp messages only go out inside this window (local time of `timezone`). */
export const CALLING_WINDOW = { timezone: "Europe/Madrid", days: ["Mon", "Tue", "Wed", "Thu", "Fri"], startHour: 9, endHour: 21 };

/** Default country code added to national numbers without one. */
export const DEFAULT_COUNTRY_CODE = "34";

/** Seconds a phone call rings before it counts as not answered. */
export const RINGING_TIMEOUT_SECS = 30;

/**
 * Twilio answering-machine detection. With hang_up on a machine the call ends
 * before the agent talks to a voicemail box. Set to undefined to leave it to the
 * agent's own voicemail_detection tool (which can leave a message instead).
 * Twilio bills AMD separately.
 */
export const TWILIO_MACHINE_DETECTION = undefined;
// export const TWILIO_MACHINE_DETECTION = { mode: "enable", actions: [{ action: "hang_up", answered_by: ["machine_start", "fax"] }] };

/**
 * WhatsApp calls need the user's permission. If it was never granted, ElevenLabs
 * sends this Meta-approved template first and calls once the user accepts.
 */
export const WHATSAPP_CALL_PERMISSION_TEMPLATE = { name: "call_permission_request", language: "es" };

/**
 * ElevenLabs data collection ids (Agent → Analysis → Data collection) that come
 * back to HubSpot. Each one becomes an output field of the actions when they
 * wait for the result, and, with `property`, is written on the contact.
 */
export const DATA_COLLECTION = {
  interested: { label: "Interested", property: undefined },
  meeting_booked: { label: "Meeting booked", property: undefined },
  budget: { label: "Budget", property: undefined },
};

/** How long a step that waits for the result may block the workflow (ISO 8601 duration). */
export const WAIT_FOR_CALL = "PT2H";
export const WAIT_FOR_WHATSAPP_REPLY = "P3D";
