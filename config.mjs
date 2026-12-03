// Everything a workflow builder can pick in the HubSpot action.
// `npm run build:action` writes the HubSpot definition from this file, so the
// two never drift. Replace the example ids with your own.

/** ElevenLabs agents that may place calls. `voiceId` is the default voice. */
export const AGENTS = {
  sales: {
    label: "Sales agent",
    agentId: "agent_REPLACE_ME",
    voiceId: undefined, // a voice id, or undefined to keep the agent's own
  },
};

/** Twilio numbers imported into ElevenLabs (Agents → Phone numbers). */
export const NUMBERS = {
  main: {
    label: "+1 555 010 0000 · Main line",
    phoneNumberId: "phnum_REPLACE_ME",
  },
};

/** Voice models offered per call. */
export const TTS_MODELS = {
  eleven_flash_v2_5: "Flash v2.5 · lowest latency",
  eleven_turbo_v2_5: "Turbo v2.5 · balanced",
};
export const DEFAULT_TTS_MODEL = "eleven_flash_v2_5";

/**
 * What the call is for. The text reaches the agent as the `call_brief`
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

/** Contact properties read before the call and passed as dynamic variables. */
export const CONTACT_PROPERTIES = ["firstname", "lastname", "email", "phone", "hs_lead_status", "lifecyclestage"];

/** Calls only go out inside this window (local time of TIMEZONE). */
export const CALLING_WINDOW = { timezone: "Europe/Madrid", days: ["Mon", "Tue", "Wed", "Thu", "Fri"], startHour: 9, endHour: 21 };

/** Default country code added to national numbers without one. */
export const DEFAULT_COUNTRY_CODE = "34";
