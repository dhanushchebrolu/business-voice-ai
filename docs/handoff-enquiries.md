# Human handoff and unanswered enquiries (platform-wide)

Status (2026-12-04): implemented on branch `feature/handoff-enquiries`, tested locally. **Nothing
deployed, no migration applied, no live agent changed, no call placed.**

## What every agent does

When the agent cannot confidently answer (a fact is missing, the answer needs the team, or the
caller asks for a person):

1. It says it cannot confirm that, and asks: "Would you like me to connect you with a member of our team?"
2. On the answer it calls `save_enquiry` (consent `accepted` or `declined`). ClickAI **saves the
   enquiry first**, then replies with what to say:
   - declined: "No problem. I've saved your enquiry, and my team will get back to you."
   - accepted, transfer possible: `CONNECT NOW`. The agent says it is connecting them and calls
     the platform `call_transfer`. If the transfer fails or the call comes back, it calls
     `save_enquiry` again with `transfer_status: failed` and says the "unable" line.
   - accepted, no transfer possible: "I'm unable to connect you right now, but I've saved your
     enquiry. My team will get back to you."
   - not saved (database down after 3 attempts): it says so and gives the business phone. It never
     claims a save.

The lines are fixed in ClickAI's reply template (`SAVE_ENQUIRY_TEMPLATE`). They are English, and the
platform speaks them in the caller's language, like every other line.

## Where it lives (no per-agent logic)

| Piece | File |
| --- | --- |
| Tool definition, reply template, transfer config | `src/lib/sarvam-agent-tools-spec.ts` |
| Endpoint `POST /api/public/sarvam/agent/tools/save_enquiry` | `src/lib/sarvam-agent-api.server.ts` |
| Save, retry, idempotency, transfer decision | `src/lib/handoff-enquiry.server.ts` |
| Prompt core: the "Handoff" section | `src/lib/sarvam-agent-prompt.ts` |
| Always on for every customer; template v2 | `src/lib/universal-agent-config.ts` |
| Work order carries `callTransfer` | `src/lib/operator-bridge.server.ts` |
| Builder: handoff variable, transfer on/off, read-back | `src/lib/sarvam-agent-builder.server.ts` |
| Dashboard line | `src/routes/app.leads.tsx`, `src/lib/handoff-summary.ts` |
| Schema | `supabase/migrations/20261214090000_call_handoff_enquiries.sql` |

- `save_enquiry` is in `ALWAYS_ON`: every customer, every category, every capability set.
- Human transfer follows the existing `call_transfer` capability (`transfer_to_human` /
  `call_transfer` keys) plus `agent_configs.transfer_number`. Nothing names an agent, a category or a
  number.
- The transfer destination is **dynamic**: `save_enquiry` returns the tenant's current team number
  (read at that moment, normalised to E.164) into the agent variable `handoff_transfer_number`, and
  `interaction_config.call_transfer_config` = blind transfer to that variable. A changed team number
  takes effect on the next call without a rebuild. No number is stored in any agent.
- `save_enquiry` carries a fixed `transfer_ready` value per agent (true only when its agent was built
  with the transfer). So ClickAI never tells an agent to transfer if it cannot.
- Outbound agents: `save_enquiry` and `call_transfer` stay forbidden (`OUTBOUND_FORBIDDEN_TOOLS`,
  `roleAllowsAgentApi`). Outbound is off, and its flow is unchanged.

## Data

The enquiry is stored on the call's lead: the one row per call that `request_callback` and
`record_call_outcome` already share, by the deterministic id `callLeadId(integration, interaction)`.

New nullable `leads` columns:
- `interaction_id`, `agent_config_id`
- `enquiry_question`, `unanswered_reason`
- `handoff_consent` (accepted | declined)
- `transfer_outcome` (connected | unanswered | busy | failed | not_attempted | attempted)
- `handoff_at`

Plus an index for the follow-up list.

- **Tenant isolation:** the existing "tenant leads" RLS policy. The server writes filter by the
  credential's organization. The lead id is derived from the tenant's own integration.
- **Idempotent:**
  - A repeated or retried call updates the same row.
  - A different second question on the same call is appended.
  - `failed` is never overwritten by a retried `attempted`.
  - A callback lead on the same call is enriched, not duplicated.
- **Bounded retries:** 3 attempts on transient errors or thrown errors. A constraint error is final.
  Every attempt is audited in `sarvam_agent_events` (kind `handoff`).
- **Outcomes:** `connected`, `unanswered` and `busy` are allowed by the schema but are **never
  written today**. See the next section.

## Live transfer: what is real (verified read-only, 2026-12-04)

- **Supported:** Sarvam's agent schema has `interaction_config.call_transfer_config`:
  - `type`: blind | warm;
  - destination: a static phone, a SIP URI, or `dynamic` (a variable resolved per call);
  - optional SIP headers and post-dial DTMF.
  - This is a real bridge of the live call (SIP/PSTN transfer), not a second outbound call.
- **Not configured anywhere today.** VAA-000005's agent reads back `call_transfer_config: null`.
  The workspace has one telephony connection, provider `vobiz`, `managed_sub` (Sarvam-managed).
- **Not verified:**
  - Whether this managed connection actually performs a transfer, and to Indian mobiles.
  - Whether a dynamic destination resolves from an agent variable as documented.
  - What a caller hears on no-answer or busy.
  - Proving any of these needs a real call (not made, per instructions).
- **No outcome reporting:** the platform reports no transfer result (answered, busy, no answer) to
  ClickAI through any documented interface. With a blind transfer the AI leaves the call, so it
  cannot say "I'm unable to connect you" after a no-answer.
  - ClickAI therefore records `attempted` (handed to the platform) and `failed` (the platform handed
    the call back, or the tool errored).
  - It never records `connected`, `unanswered` or `busy` from a guess.
  - Every accepted handoff is still saved before the transfer, so no enquiry is lost.

## Rollout

**New customers:** automatic. The work order includes `save_enquiry` (and the transfer when on). The
builder creates the `handoff_transfer_number` variable and sets or reads back the transfer. It
switches the transfer on before the prompt names it, and off only after the prompt no longer names
it. It writes the new prompt (`replace_prompt`: the master's committed prompt no longer matches).

**Existing customers (for example VAA-000005):** nothing changes until an admin chooses to.
- Template version 2 changes their fingerprint, so the provisioning page shows them out of date.
- The auto-build only touches jobs waiting for agent creation, never live agents.

Per agent, supervised:
1. Apply migration 20261214090000 (gate files `docs/gate-outbound-*-20261214090000.sql`, phrase
   `APPLY 20261214090000 BEFORE THE NEW WORKER SERVES TRAFFIC`), then deploy the Worker. Until the
   Worker is live, `save_enquiry` returns 404 and existing agents behave as today.
2. On the customer's agent draft, apply the same steps the builder runs:
   - the `handoff_transfer_number` variable;
   - the `save_enquiry` tool with the customer's `agent_ref` (and the credential selected in the
     console);
   - `set_tools` on;
   - the transfer config if transfer is on;
   - the new prompt.
3. Run a Sarvam chat test of the handoff. Then commit, and register the new version through Admin,
   "Register Sarvam agent" (verify-first; rollback = register the previous version).
4. If transfer is on: one supervised test call with the owner's approval, to observe what the
   managed telephony does on answer, no-answer and busy.

Smile Dental is protected and excluded from any of this.

## The callback failure found on the way (fixed here)

- **Live call:** `20261204/fc07d677…` on VAA-000005, 06:07 UTC. `request_callback` answered HTTP
  200 "NOT RECORDED".
- **Cause:** Sarvam sends `user_identifier` as `07900690030` (Indian national format with a trunk
  0). ClickAI normalised it with no country, got null, and refused the request with
  `NO_CALLER_NUMBER`.
- **Impact:** every real inbound callback failed. Inbound bookings and outcome leads lost the
  caller's number the same way, and the test-caller list never matched.
- **Fix:** `sarvamCallerPhone()` reads Sarvam caller IDs as Indian national numbers (`+` numbers
  keep their own country). It is used by request_callback, save_enquiry, inbound booking and
  record_call_outcome. Outbound keeps the dialled number.
