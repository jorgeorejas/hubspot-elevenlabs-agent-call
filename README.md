# HubSpot workflow action → ElevenLabs agent call

A custom HubSpot workflow action that makes an ElevenLabs voice agent phone the
enrolled contact. Whoever builds the workflow picks, per step:

| Field | What it does |
| --- | --- |
| Agent | Which ElevenLabs agent calls. |
| Call type | What the call is for (new lead, reactivation…). Reaches the agent as a brief in its prompt. |
| Number to call from | A Twilio number imported into ElevenLabs. |
| First message | First sentence the agent says. Accepts `{{firstname}}`. |
| Campaign notes | Optional free text with facts for this campaign. |
| Voice | One of the workspace's saved voices, loaded live. |
| Voice model | TTS model for this call. |

| The action in a workflow | Call type | Saved voices, loaded live |
| --- | --- | --- |
| ![The action's form in the HubSpot workflow editor](docs/action-form.png) | ![Call type dropdown](docs/call-type.png) | ![Voice dropdown with search and paging](docs/voices.png) |

Screenshots are from the production setup this example was extracted from
(labels in Spanish; the example ships them in English).

The action returns `outcome` (`called`, `skipped_no_phone`,
`skipped_outside_hours`, `skipped_do_not_call`, `failed`), `detail`,
`conversationId` and `callSid`, so the workflow can branch on them. When the
call ends, it is logged on the contact as a HubSpot call with summary,
transcript and a link to the recording.

One file of server code (`server.mjs`), no dependencies, Node 20+.

## How it works

```
HubSpot workflow ──signed POST──▶ /hubspot/agent-call
                                    │ read the contact (HubSpot CRM API)
                                    │ guards: phone, calling window, customers
                                    ▼
                    POST /v1/convai/twilio/outbound-call   (ElevenLabs)
                      dynamic_variables: hs_id, firstname, call_brief…
                      conversation_config_override: first_message, tts.model_id, tts.voice_id
                                    │
                                    ▼ poll the conversation until it ends
                    POST /crm/v3/objects/calls              (HubSpot)
```

- **Per-call steering without a second agent.** The call type and campaign
  notes are sent as the `call_brief` dynamic variable. Put a section such as
  `# This call\n{{call_brief}}` in the agent's prompt and say which of its
  other rules that section may override.
- **Voices dropdown.** The `voice` field has an `optionsUrl`; HubSpot posts to
  `/hubspot/agent-call/voices` when the dropdown opens and the server answers
  with `GET /v2/voices?voice_type=saved`, with search and paging.
- **Tools get the contact id.** `hs_id` is a dynamic variable, so the agent's
  webhook tools can send it as a body field (`dynamic_variable: "hs_id"`)
  instead of asking the model for it.

## Setup

1. Edit `config.mjs`: your agents, phone numbers, voice models (use model ids
   your agents accept) and call types.
2. Deploy `server.mjs` somewhere with a public https URL and the variables in
   `.env.example`.
3. Allow the per-call overrides on each agent: `npm run enable:overrides`
   (or Agent → Security → Overrides: first message, voice, TTS model).
4. Build and upload the HubSpot app:
   ```bash
   PUBLIC_URL=https://your-host npm run build:action
   cd hubspot && hs project upload
   ```
   Install the app in the portal, then copy its client secret and access token
   (project page → app → Auth) into the server's environment.
5. Add the action "AI agent call" to a contact workflow.

Try it without phoning anyone: `DRY_RUN=1` returns the outbound-call request in
the action's `detail` output. `npm test` runs the server against stand-ins for
both APIs.

## Things that cost us time

- **Overrides are refused unless enabled.** An outbound call that sends
  `first_message`, `tts.model_id` or `tts.voice_id` fails until the agent's
  security settings allow each one.
- **The JS SDK dropped `tts.model_id`.** `@elevenlabs/elevenlabs-js` 2.35 has
  no `model_id` in its override type and strips unknown keys when serialising,
  so the model never reached the API. This example uses plain `fetch`.
- **Roll out in order.** Deploy the server that sends `call_brief` before
  publishing a prompt that reads it, and give the variable a placeholder value
  on the agent. We did not test what a call does when the variable is missing.
- **Answer HubSpot with 200 even on failure.** A non-2xx is retried for up to
  three days; return `hs_execution_state: FAIL_CONTINUE` with the reason.
- **Signature URL.** HubSpot signs the public https URL. Behind a proxy that
  terminates TLS, the request your server sees is `http://`; verify against
  `PUBLIC_URL`, not the incoming URL.
- **HubSpot sends unset optional fields as `""`.** Drop them before applying
  defaults.
- **"Called" is not "answered".** The outbound-call endpoint returns when
  Twilio accepts the call. Whether the lead picked up is only known from the
  conversation afterwards.
- **Call logging without a webhook.** We poll the conversation every 30 s
  because our workspace's post-call webhooks were taken. If you have one free,
  point it at `/post-call` and delete the polling.

## What we would have used if it existed

- A field in the outbound-call response, or an event, saying whether the call
  was answered.
- A post-call webhook set on the outbound call itself, so logging needs no
  polling and no workspace-level webhook.
- `tts.model_id` in the SDK's override type.

## Not covered

The agent's prompt and tools are yours: this repo only places the call and logs
it. The code here is a standalone rewrite of a production integration; it is
tested against stand-ins for both APIs, not against a live portal.

MIT licence.
