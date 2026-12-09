# HubSpot workflow actions → ElevenLabs agents (phone + WhatsApp)

Custom HubSpot workflow actions that put an ElevenLabs agent in front of the
enrolled contact, by phone or on WhatsApp, and bring the result back into
HubSpot: logged on the contact, copied into its properties, and available to
the workflow so it can branch on it.

| Action | What it does |
| --- | --- |
| **AI agent call** | The agent calls the contact from a Twilio line, a SIP trunk or a WhatsApp number. |
| **AI agent WhatsApp message** | Sends a Meta-approved template; when the contact replies, the agent takes over the chat. |
| **Agent forgets contact** | Erases what the agent remembers about the contact (ElevenLabs Memory), optionally for good. |

Plus `npm run batch`: a whole HubSpot list as one ElevenLabs batch call,
scheduled and with a concurrency cap.

### What it looks like in HubSpot

The three actions, as a workflow builder finds them:

![The app's three actions in the workflow action picker](docs/action-list.jpg)

| AI agent call | AI agent WhatsApp message | Agent forgets contact |
| --- | --- | --- |
| ![AI agent call form: agent, purpose, campaign notes, language, wait for the result, line, first message, voicemail message](docs/action-call.jpg) | ![AI agent WhatsApp message form: agent, purpose, campaign notes, wait for the result, WhatsApp number, template name, language and parameters](docs/action-whatsapp.jpg) | ![Agent forgets contact form: agent and never remember again](docs/action-forget.jpg) |

| Agents, loaded live from ElevenLabs | Branching on the call's outcome | Saved voices, loaded live |
| --- | --- | --- |
| ![Agent dropdown listing the workspace's agents with their ids](docs/live-agents-dropdown.jpg) | ![Branch on the Outcome output: answered, voicemail, no answer, busy, and a fallback](docs/branch-on-outcome.jpg) | ![Voice dropdown with search and paging](docs/voices.png) |

The forms come from a real HubSpot portal with this repo installed as a
private app (December 2026). The voice dropdown is from the production setup
this example was extracted from.

No dependencies, Node 20+.

## What a workflow builder picks

| Field | Actions | What it does |
| --- | --- | --- |
| Agent | all | ElevenLabs agents tagged `hubspot`, **loaded live** with search. |
| Call from / WhatsApp number | call, message | Twilio and SIP-trunk lines and WhatsApp numbers connected to ElevenLabs, **loaded live**. The line decides the channel. |
| Purpose | call, message | What the conversation is for. Reaches the agent as `{{call_brief}}`. |
| Campaign notes | call, message | Free text with facts for this campaign, appended to the brief. |
| Language | call, message | Overrides the agent's language for this conversation. |
| First message | call | First sentence the agent says. Accepts `{{firstname}}`. |
| Voicemail message | call | What the agent leaves if voicemail detection finds a machine. Empty: hang up. |
| Voice / Voice model | call | Saved voices **loaded live**; TTS model. Empty: the agent's own. |
| Template, language, parameters | message | The WhatsApp template that opens the chat; one body parameter per line, `{{firstname}}` allowed. |
| Wait for the result | call, message | The step blocks until the conversation ends, then hands its result to the workflow. |

## What comes back

**To the workflow** (outputs you can branch on):

| Output | Values |
| --- | --- |
| `outcome` | Without waiting: `called`, `message_sent`. Waiting: `answered`, `voicemail`, `no_answer`, `busy`, `declined` (WhatsApp call permission), `replied`, `no_reply`. Always possible: `skipped_no_phone`, `skipped_outside_hours`, `skipped_do_not_call`, `failed`. |
| `callSuccessful` | The agent's own verdict from its success evaluation: `success`, `failure`, `unknown`. |
| `summary`, `durationSeconds` | From the conversation analysis. |
| `dc_<id>` | One per data collection item listed in `config.mjs` (e.g. `dc_meeting_booked`). |
| `channel`, `conversationId`, `callSid`, `detail` | For debugging and reporting. |

**On the contact:**

- Calls (phone and WhatsApp) are logged as HubSpot **calls** with the right
  status and outcome (Connected, Left voicemail, Busy, No answer), duration,
  summary, the agent's verdict, collected data, evaluation criteria, the
  transcript and a link to the recording.
- WhatsApp chats are logged as HubSpot **communications** (channel WhatsApp)
  with the same analysis and transcript.
- Data collection items mapped to a `property` in `config.mjs` are written on
  the contact.

## Example: reactivating cold leads

A workflow that uses all of this, built for leads in Nurturing that went
quiet. Several touches over about ten days, each one decided by what happened
in the last:

1. **Day 0.** A marketing email with what is new.
2. **Day 2, if they opened or clicked it:** an agent call, waiting for the
   result.
   - Answered and the agent judged it a success: lead status *Reactivated*
     and a task for the owner.
   - Answered and a failure: lead status *Lost*.
   - Voicemail (the agent leaves a short message), no answer or busy: go to
     the WhatsApp touch.
   - The call was skipped (outside calling hours, no phone) or failed: also
     the WhatsApp touch, so nobody leaves the sequence untouched. Contacts
     that must not be contacted leave here.
3. **If they did not open it:** a WhatsApp template, waiting up to three days
   for a reply. A reply is handled by the agent in the chat and judged the
   same way.
4. **No reply:** one last call, told to say goodbye in a sentence if there is
   no interest.
5. **Still nobody:** a farewell email. Opening it creates a task; otherwise
   the lead is marked *Lost* and leaves the active base.

The workflow only acts Monday to Friday, 09:30-20:00 (HubSpot's execution
time windows), inside the server's calling hours. Without that, a delay of
"two days" can land on a Saturday and the call is skipped.

![The reactivation workflow in the HubSpot editor](docs/workflow-reactivation.png)

## How it works

```
HubSpot workflow ──signed POST──▶ /hubspot/agent-call | /hubspot/agent-message
                                    │ read the contact, guards (number, window, do-not-contact)
                                    ▼
          phone line?  GET /v1/convai/phone-numbers/{id} → provider
                         twilio    → POST /v1/convai/twilio/outbound-call     (ring timeout, AMD)
                         sip_trunk → POST /v1/convai/sip-trunk/outbound-call  (async)
          WhatsApp?               → POST /v1/convai/whatsapp/outbound-call    (permission template)
          WhatsApp message        → POST /v1/convai/whatsapp/outbound-message (template)

          conversation_initiation_client_data:
            user_id: hubspot-contact-<id>      ← ElevenLabs Memory + Users key on it
            dynamic_variables: hs_id, firstname, call_brief, voicemail_message,
                               channel, call_source, hs_callback
            conversation_config_override: first_message, language, tts.voice_id, tts.model_id
                                    │
         "Wait for the result"? ── answer HubSpot BLOCK (hs_expiration_duration)
                                    │
ElevenLabs post-call webhook ──▶ /elevenlabs/webhook   (post_call_transcription | call_initiation_failure)
                                    │ GET /v1/convai/conversations/{id}   (only the id is trusted)
                                    ├─▶ POST /crm/v3/objects/calls | communications
                                    ├─▶ PATCH /crm/v3/objects/contacts/{id}   (data collection)
                                    └─▶ POST /automation/v4/actions/callbacks/{hs_callback}/complete
```

- **Stateless.** Everything the post-call side needs (contact id, channel,
  the workflow's callback id) travels in the conversation's dynamic variables,
  so a restart loses nothing and any instance can finish any conversation.
- **Per-call steering without a second agent.** Put a section such as
  `# This conversation\n{{call_brief}}` in the agent's prompt and say which of
  its other rules that section may override.
- **Tools get the contact id.** `hs_id` is a dynamic variable, so the agent's
  webhook tools can send it as a body field (`dynamic_variable: "hs_id"`)
  instead of asking the model for it.
- **Memory.** `user_id` is the HubSpot contact id, a workspace-verified id in
  Memory's terms, so an agent with Memory on recognises the contact on the next
  call. Never a phone number: whoever answers would hear the memory.
- **No webhook? It polls.** Without `ELEVENLABS_WEBHOOK_SECRET` the server polls
  phone conversations every 30 s for 45 min instead. WhatsApp chats need the
  webhook.

## Setup

1. Edit `config.mjs`: the agent tag, purposes (call types), voice models,
   languages, calling window, the do-not-contact rule, the WhatsApp call
   permission template, and the data collection items to bring back.
2. Deploy `server.mjs` somewhere with a public https URL and the variables in
   `.env.example`.
3. In ElevenLabs, create a workspace webhook pointed at
   `<PUBLIC_URL>/elevenlabs/webhook` and put its secret and id in the env.
4. Prepare each agent:
   ```bash
   npm run setup:agents -- agent_aaa agent_bbb --webhook --voicemail [--memory] [--dry-run]
   ```
   It allows the per-call overrides (first message, language, voice, model),
   tags the agent so it shows in the dropdown, gives every dynamic variable a
   placeholder, routes the agent's post-call webhook (transcript + initiation
   failures) to yours, turns on voicemail detection leaving
   `{{voicemail_message}}`, and with `--memory` turns Memory on (workspace
   admins only; set up redaction first).
5. Build and upload the HubSpot app:
   ```bash
   PUBLIC_URL=https://your-host npm run build:action
   cd hubspot && hs project upload
   ```
   Install it in the portal, then copy its client secret and access token
   (project page → app → Auth) into the server's environment.
6. Add the actions to a contact workflow.

Try it without contacting anyone: `DRY_RUN=1` returns the ElevenLabs request in
the action's `detail` output. `npm test` runs the server against stand-ins for
both APIs.

### Batch from a list

```bash
npm run batch -- --list 123 --agent agent_xxx --from phone:phnum_xxx \
  --first-message "Hola {{firstname}}" --type reactivation \
  --at 2026-12-10T10:00:00+01:00 --concurrency 5 --dry-run
```

`--from wa:<phone_number_id>` calls on WhatsApp instead. The batch is then
watched, retried and cancelled from the ElevenLabs dashboard; each call is
logged on its contact by the same webhook.

## Things that cost us time

- **Overrides are refused unless enabled.** An outbound call that sends
  `first_message`, `language`, `tts.model_id` or `tts.voice_id` fails until the
  agent's security settings allow each one. The action now sends only the
  overrides the builder actually set.
- **The JS SDK dropped `tts.model_id`** until recently (2.35 stripped it when
  serialising; 2.82 has it). This example still uses plain `fetch`.
- **Missing dynamic variables.** Give every variable the prompt reads a
  placeholder on the agent (`setup:agents` does it), and deploy the server that
  sends a new variable before publishing a prompt that reads it.
- **Answer HubSpot with 200 even on failure.** A non-2xx is retried for up to
  three days; return `hs_execution_state: FAIL_CONTINUE` with the reason.
- **Signature URL.** HubSpot signs the public https URL. Behind a proxy that
  terminates TLS, the request your server sees is `http://`; verify against
  `PUBLIC_URL`, not the incoming URL.
- **HubSpot sends unset optional fields as `""`.** Drop them before applying
  defaults.
- **"Called" is not "answered".** The outbound-call endpoints return when the
  provider accepts the call. Use `metadata.phone_call.call_result` on the
  conversation, or the `call_initiation_failure` webhook for busy / no answer.
- **WhatsApp ids.** `whatsapp_user_id` is the number without `+`. Template
  parameters fill the template only; the agent sees dynamic variables.
- **The `automation` scope is gone.** Projects that still request it fail to
  deploy ("has been replaced"). Completing a blocked step with the callback
  API does not need it, so the app no longer asks for it.

## What we would still use if it existed

- **Seeding Memory from the CRM.** Memory learns only from what the user says;
  what HubSpot already knows has to be re-sent as dynamic variables on every
  conversation.
- **A webhook set on the outbound request itself** (not per agent), so one agent
  can serve several integrations without sharing a webhook.
- **A "no reply" signal for WhatsApp templates.** A template nobody answers
  leaves the conversation open; the workflow only learns it when its wait
  expires.
- **An API for Routines.** A routine with a "conversation ended" trigger and an
  HTTP step could replace the post-call half of this server, but routines can
  only be built in the dashboard. Its outbound-call step already reports
  `completed / voicemail / no_answer / busy`, which is what we needed here.

## Not verified against a live portal

The code is a standalone rewrite of a production integration, tested against
stand-ins for both APIs. The app has been deployed to a real HubSpot portal:
the three actions, their live dropdowns and the branches on their outputs
work in the workflow editor (screenshots above). Not yet exercised live: the
WhatsApp endpoints, SIP trunk routing, completing a blocked step through the
workflow callback, HubSpot
communications for WhatsApp, the default call-outcome ids in
`src/finish.mjs`, the voicemail-detection PATCH in `setup:agents`, and Memory
(private beta).

MIT licence.
