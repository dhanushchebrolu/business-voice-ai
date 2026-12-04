# Human handoff and unanswered enquiries (platform-wide)

Status (2026-12-04):

- **Enquiries:** released. Worker 66614312 and migration 20261214090000 are live; VAA-000005 runs
  v3 with transfer off.
- **Live transfer:** verified destination, result sweep and owner settings are on branch
  `feature/handoff-transfer` (PR #9). **No migration applied, nothing deployed, no live agent
  changed, no call placed.**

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
     claims a save, and no transfer is started.
   - The transfer destination is read only after the enquiry is saved. If that read fails (an
     error, or the database before 20261216090000), the caller hears the saved-enquiry line and
     is not transferred; the saved enquiry is never failed or discarded.

The lines are fixed in ClickAI's reply template (`SAVE_ENQUIRY_TEMPLATE`). They are English, and the
platform speaks them in the caller's language, like every other line.

## Where it lives (no per-agent logic)

| Piece                                                       | File                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Tool definition, reply template, transfer config            | `src/lib/sarvam-agent-tools-spec.ts`                                               |
| Endpoint `POST /api/public/sarvam/agent/tools/save_enquiry` | `src/lib/sarvam-agent-api.server.ts`                                               |
| Save, retry, idempotency, transfer decision                 | `src/lib/handoff-enquiry.server.ts`                                                |
| Prompt core: the "Handoff" section                          | `src/lib/sarvam-agent-prompt.ts`                                                   |
| Always on for every customer; template v2                   | `src/lib/universal-agent-config.ts`                                                |
| Work order carries `callTransfer`                           | `src/lib/operator-bridge.server.ts`                                                |
| Builder: handoff variable, transfer on/off, read-back       | `src/lib/sarvam-agent-builder.server.ts`                                           |
| Dashboard line                                              | `src/routes/app.leads.tsx`, `src/lib/handoff-summary.ts`                           |
| Owner settings, verification, who may change them           | `src/lib/handoff-settings.server.ts`, `src/components/app/HandoffSettingsCard.tsx` |
| Transfer result sweep                                       | `src/lib/handoff-transfer-reconcile.server.ts`                                     |
| Verified number, result columns                             | `supabase/migrations/20261216090000_handoff_transfer_destination.sql`              |
| Schema                                                      | `supabase/migrations/20261214090000_call_handoff_enquiries.sql`                    |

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
- `transfer_outcome` (connected | unanswered | busy | failed | not_attempted | attempted; initiated | not_transferred since 20261216090000): the **latest** transfer attempt's result
- `transfer_attempts` (since 20261216090000): transfers started on the call. A new one starts only
  after the previous one was reported failed, so every attempt before the last failed. Each
  attempt and each failure report is also in `sarvam_agent_events` (kind `handoff`).
- `handoff_at`

Plus an index for the follow-up list.

- **Tenant isolation:** the existing "tenant leads" RLS policy. The server writes filter by the
  credential's organization. The lead id is derived from the tenant's own integration.
- **Idempotent:**
  - A repeated or retried call updates the same row.
  - A different second question on the same call is appended.
  - A repeated or later save never takes `attempted`, `failed` or Sarvam's result back to
    `not_attempted`. The save itself never starts a transfer or records a failure.
  - **Each transfer is named by its attempt count.** Every `save_enquiry` reply carries
    `transfer_attempt` (the lead's count), which Sarvam saves into the agent variable
    `handoff_transfer_attempt` (not editable by the model) and sends back on the next
    `save_enquiry`. A transfer starts only when the count sent equals the lead's count and the lead
    is `not_attempted` (first) or `failed` (the caller asked again after a failure): the lead moves
    to `attempted` and `transfer_attempts` goes up. A failure is recorded only for the attempt
    under way, by its count.
  - So a delayed duplicate of an earlier request (it carries an older count), a repeat while a
    transfer is under way (the lead is `attempted`), or a delayed failure report of an earlier
    attempt starts nothing and changes no transfer state; its enquiry is still saved on the same
    lead. Both writes are conditional on the state just read and must change exactly one row, so of
    concurrent requests at most one starts a transfer.
  - An agent built before the variable sends no count: its first transfer works, a retry never
    starts, and its failure reports are not recorded (the lead stays `attempted` until the sweep).
  - Trade-off: if Sarvam retries a request whose reply was lost, the retry is treated as a
    duplicate and the caller hears the saved-enquiry line instead of being transferred.
  - A callback lead on the same call is enriched, not duplicated.
- **Bounded retries:** 3 attempts on transient errors or thrown errors. A constraint error is final.
  Every attempt is audited in `sarvam_agent_events` (kind `handoff`).
- **Outcomes:** `connected`, `unanswered` and `busy` are allowed by the schema but are **never
  written today**. See the next section.

## Live transfer (2026-12-05, branch `feature/handoff-transfer`)

### What Sarvam provides (verified read-only)

- **Agent config:** `interaction_config.call_transfer_config` (schema read from the Sarvam MCP,
  `sarvam://schemas/agent-config/interaction_config`).
  - `type`: `blind` or `warm`.
  - `destination`: `phone` (static E.164), `sip_uri`, or `dynamic` with a variable reference. A
    dynamic value is treated as PSTN when it resolves to an E.164 number.
  - Setting it turns the `call_transfer` tool on; `null` turns both off.
  - The prompt invokes it as `tool:call_transfer`.
- **ClickAI uses:**
  `{type: blind, destination: {type: dynamic, value: {type: dynamic, value: handoff_transfer_number}}}`
  (`CALL_TRANSFER_CONFIG`). No number is ever stored in an agent.
- **Telephony:** Sarvam's docs: Vobiz (own account or Rent from Sarvam) is supported end to end.
  - VAA-000005's connection is `vobiz` / `managed_sub`.
  - Phone calls only: the browser chat and voice tester never transfer.
- **Result:** Sarvam's analytics `interactions` row has `end_reason`. Sarvam documents
  `CALL_TRANSFER` for a transferred call (VAA-000005's first call read back `AGENT_ENDS`).
  - Sarvam says the transferred leg's status and recording are captured, but documents no field
    name or values.
  - Neither webhook payload (inbound deployment, instant outbound) carries a transfer field.
  - Sarvam says a destination that rings out, rejects or goes to voicemail "looks like a failed
    transfer". It documents no ring timeout and not whether the caller returns to the agent.

### What ClickAI does

1. **Build:** human transfer on (`transfer_to_human`) means the agent is built with the dynamic
   transfer and `transfer_ready: true` on `save_enquiry`.
   - No number is needed at build time.
   - Changing the number no longer changes the agent fingerprint, so it needs no rebuild.
   - Switching transfer on or off does change it: the agent needs the update.
2. **At the handoff:** `save_enquiry` saves the enquiry first, then reads the tenant's switch and
   number (`transferDestinationFor`). It returns `CONNECT NOW` and the number (into
   `handoff_transfer_number`) only when:
   - the agent is transfer-ready;
   - the switch is on;
   - the number is valid E.164;
   - and either the number is **verified**, or the caller is one of the agent's test caller
     numbers.

   Otherwise the caller hears the saved-enquiry line. Events store a sha-256 of the destination,
   never the number.

   Every other reply (declined, refused, stale, duplicate, failure report, not saved) sets
   `transfer_number` to `none` (`HANDOFF_NO_DESTINATION`), so a number an earlier attempt saved
   into `handoff_transfer_number` is overwritten and cannot be dialled again. Not `""` and not an
   omitted field: Sarvam documents neither as clearing a variable. `none` has no digits and no
   `sip:` scheme, so it is neither of the destination formats Sarvam accepts (E.164, SIP).

3. **Verification (owner, dashboard "Human handoff" card):**
   - Only a workspace **owner or admin** can change the switch or the number, or verify it
     (`handoff-settings.server.ts`, `HANDOFF_MANAGER_ROLES`). Other members see the card read-only.
   - The owner enters the team number: E.164 with +. A ClickAI agent number of any tenant is
     refused, so a transfer cannot loop to an AI.
   - The owner calls the agent from a registered test number, asks for the team and answers the
     transferred call.
   - The owner ticks "we answered" and confirms. ClickAI then checks Sarvam's record of that test
     call for `end_reason = CALL_TRANSFER` and stores `transfer_verified_number`.
   - A changed number is unverified again, automatically.
4. **Result:** `sweep.handoff_transfer_reconcile` (every 5 minutes, a week back) reads Sarvam's
   record for each `attempted` lead:
   - `CALL_TRANSFER` gives `initiated`;
   - connected, busy, unanswered or failed only when a transfer status field is present;
   - any other end reason gives `not_transferred`.

   The raw `end_reason` and transfer fields are kept on the lead. Writes are conditional on
   `attempted` and on the lead's own workspace's agent. The enquiry is never removed.

### Limits that remain

- **No answered, busy or no-answer evidence yet:** until a real transfer shows which field
  Sarvam's record uses, a transferred call is `initiated`. The field-name scan
  (`interactionEndOf`) is unverified.
- **No in-call failure signal:** with a blind transfer the AI leaves the call, so "unable to
  connect" can only be said if Sarvam hands the call back. The enquiry is saved before every
  transfer either way.
- **Verification relies on the owner's word for "answered"**, plus Sarvam's CALL_TRANSFER record.
  No SMS or OTP channel exists in ClickAI.
- **India only in practice (Vobiz numbers):** other countries are accepted as E.164 but untested.
- **Clearing the transfer variable is unverified on a live call.** Sarvam documents that a reply
  field is saved into the variable, not what an empty or missing one does, nor what
  `call_transfer` does with a destination that is not a number. So no reply relies on clearing
  with `""`: each non-start reply writes `none`. If the model calls `call_transfer` against the
  reply, the transfer goes to `none` and can only fail. If the agent is still on the call, it
  reports the failure. The enquiry is already saved either way. Until a supervised test call shows it, what the caller hears when
  Sarvam refuses that destination (an error, the agent back, or a dropped call) is unknown.
- **Two replies for one call at once:** if Sarvam acts on both replies of a duplicate pair and
  keeps the refused one last, the started transfer dials `none` and fails; the caller can ask
  again and the retry is counted. Fail closed: never a second transfer, sometimes none.

## Rollout

**Release order** (nothing below is done; each step needs the owner's approval):

1. Apply migration 20261216090000 through its gate before the new Worker serves. Gate files are
   `docs/gate-outbound-*-20261216090000.sql`, phrase
   `APPLY 20261216090000 BEFORE THE NEW WORKER SERVES TRAFFIC`. It is additive; rollback is
   `docs/production-rollback-20261216090000-handoff-transfer-destination.sql`.
2. Deploy the Worker. The old Worker ignores the new columns.

**New customers:** automatic. With human transfer switched on, the work order carries the dynamic
transfer, the variable, `transfer_ready: true` and the transfer prompt. Real callers are
transferred only after the owner verifies the number.

**Existing customers:** nothing changes until an admin chooses to.

- Switching transfer on changes the fingerprint, so the provisioning page shows the agent out of
  date.
- The upgrade runs per agent, supervised, on its draft:
  - the variables `handoff_transfer_number` and `handoff_transfer_attempt`;
  - `save_enquiry` with `transfer_ready: true`, the `transfer_attempt` body value from
    `handoff_transfer_attempt`, and both `save_to_variables` entries;
  - `call_transfer_config`;
  - the transfer prompt.
- Then: chat test, commit, and move the deployment (paused only for the switch).
- VAA-000005 is the pilot. Smile Dental is protected and excluded.

**VAA-000005 pilot draft (2026-12-04):** draft v4 of `clickai-c00-1b869f0a-fcb9`, uncommitted. The
live deployment stays on v3.

- Done, generated from the shared code:
  - `call_transfer_config` is blind and dynamic to `handoff_transfer_number`, which turns
    `call_transfer` on;
  - the three transfer lines of the prompt (sha `716ca9f2bf682592`).
- **Not done:** `save_enquiry` still sends `transfer_ready: false`, and draft v4 predates the
  attempt count. Sarvam's MCP refuses to save a tool that has a credential attached, and saving it
  without one would detach the auth.
  - In the Sarvam console (tool `save_enquiry`), keeping the credential selected: set
    `transfer_ready` → `true`, add the body value `transfer_attempt` from the agent variable
    `handoff_transfer_attempt` (created first, initial value empty (read as 0), not agent-updatable), and add the
    `save_to_variables` entry `transfer_attempt` → `handoff_transfer_attempt`.
  - Without the attempt count the pilot still makes a first transfer, but never a retry.
  - Until then ClickAI never answers CONNECT NOW, so the draft cannot transfer even if it is
    committed.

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
