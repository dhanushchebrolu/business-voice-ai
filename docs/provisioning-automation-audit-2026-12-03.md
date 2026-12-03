# Provisioning automation audit (2026-12-03)

Read-only discovery against the live Sarvam workspace (MCP signed in as the owner) and the public docs, plus a trace of
the release code (`fc3cbd6` + this change). Nothing was written to Sarvam, production data or numbers.

## 1. Sarvam capability matrix

Classes: **A** fully automatable from ClickAI's backend (REST, `X-API-Key`); **B** automatable only through the Sarvam
MCP server, which needs a person's interactive Sarvam SSO sign-in (OAuth 2.1, token 24 h, **no refresh token, no
service/API-key auth**), so it runs in an operator session (Claude Code + the ClickAI operator bridge), not unattended;
**C** Sarvam console only; **D** unsupported for this workspace.

| Capability | Class | Path |
|---|---|---|
| Create / clone agent | B | MCP `configure_agent` (`clone_from`, `clone_version`, config overlay). No REST endpoint |
| Read agent config / versions | B | MCP `agents get` (`include` sections, pinned `app_version`). No REST endpoint |
| Prompt, variables, call settings | B | MCP `configure_agent` (merge; `prompt_edits` / `prompt_append`; `dry_run`) |
| Language ID + switching | B | Same write: `language_config.*`, `llm_config.agent_config.enable_lid`, `tool_runner_parameters.parameters.change_output_language.allowed_languages` |
| Voice | B | `text_to_speech_config.internal_id`; catalog via MCP `agents list_voices` only |
| Silence nudges / voicemail | B | MCP `configure_silence_nudges`, `configure_voicemail` |
| Tool creation (HTTP / on_start / on_end) | B | MCP `configure_app_tool`, `agents set_tools`. Clones carry **no tools** |
| Tool credential (auth on a tool) | **C** today, see §7 | The registry row holds `auth: {type: bearer, token: {secret_id}}` (Smile Dental v5 shows it), but `configure_app_tool` and `create_api_tool` both state the server refuses auth on a tool; `create_api_tool` still exposes `auth_type` / `auth_secret_id` (untested). A person selects the secret per tool in the console |
| Integration (custom MCP server) credential | B | `configure_integration` takes `auth` by `secret_id` (the value never travels); binding via `configure_integration_binding`. Workspace has 0 integrations; the catalogue answers, so the feature is on |
| Workspace secrets | B (write-only) | MCP `configure_secret` stores a value (never returned); `secrets list` names only. No REST endpoint |
| Commit version | B | MCP `agents commit`. No REST endpoint |
| Telephony connection (bring-your-own) | B | MCP `configure_connection` (provider credentials). The workspace has one: Vobiz `849ed3bb-19-78b32c04-9245` |
| Buy / rent a number | **C** | Dashboard only. No REST, no MCP |
| Onboard numbers to a connection | B | MCP `configure_endpoint`; `list_numbers free_only` shows 0 free numbers today |
| Confirm a number is onboarded | B | MCP `get_connection include=endpoints` / `check_numbers` |
| Inbound deployment create / get / patch / pause / resume / delete | **A** | REST `…/app-authoring/v1/orgs/{org}/workspaces/{ws}/deployments[/{id}][/status]` (already used by ClickAI) |
| Text chat with an agent | B | MCP `send_chat` (no variable injection) |
| Evals / test suites | A / B | REST `…/evals/v1/{org}/{ws}/test-suites/…/runs`; MCP `run_eval` |
| Test call to a verified number | B | MCP `verify_phone_number` (OTP to the number) + `place_test_call` (spends credits) |
| Instant outbound call | A | REST `…/outbounds` |
| Call logs, transcripts, recordings, analytics | A | REST `/analytics/v1/{org}/{ws}/{app}/interactions|attempts|transcripts|traces|recordings` |
| Inbound call-end webhook | A | `webhook_config` on the deployment (REST or MCP) |

## 2. ClickAI automation gap report

The release pipeline (`provisioning-pipeline.server.ts`, `voice-provisioning-job.ts`, `operator-bridge.server.ts`)
already is the state machine asked for: one idempotent job per customer (`activate:<org>`), explicit steps and
statuses, failure codes with retryable/non-retryable classification, the sweep, events per attempt, read-after-write
verification of the deployment before activation, never active on HTTP 200 alone, deployment create-or-adopt (no
duplicates), a mandatory tool-authentication checkpoint, the operator bridge with fingerprinted work orders, and
recovery paths. Gaps found today:

| # | Gap | Status |
|---|---|---|
| G1 | The clone overlay set languages but not `llm_config.agent_config.enable_lid` or `change_output_language.allowed_languages`: any customer whose languages differ from English + Hindi would get the master's switch list | **Fixed** (`sarvamAgentConfigPatch`, tests) |
| G2 | The admin Voice & language screen pre-filled the first catalog voice alphabetically ("Aditi - Kids Storyteller" for English) | **Fixed**: master's support voice when native, else a native "support" voice |
| G3 | The wizard's voice (`agent_configs.voice_id = "simran"`) is the legacy ClickAI voice; it is not a Sarvam voice and provisioning ignores it. The customer's choice is not carried into `agent_voice_language_settings` | Open: decide whether the wizard should write Sarvam voice settings (product decision) |
| G4 | Master v2's Telugu 12 s silence nudge contains Japanese characters (`を切`) | Open: master change (needs approval) or a per-clone `configure_silence_nudges` overlay |
| G5 | `waiting_for_number_confirmation` is confirmed by an admin by hand, but the MCP can read the connection's endpoints | Open: add the check to the operator work order (bridge reads `get_connection include=endpoints` and reports it) |
| G6 | `ensureAgent` is `unsupportedAgentProvisioner` on the Worker | By design: no server-to-server agent API; the operator bridge is the automated path |
| G7 | Per-customer secret value must reach Sarvam; `configure_secret` would put it in the operator transcript | By design: keep the credential out of LLM context; a person stores it with the console step below |

| G8 | Sarvam still lists `+917965853287` as an active, deployable endpoint on the Vobiz connection, but the Vobiz account no longer holds it (`list_numbers` shows only `+917965860061`). ClickAI released it from Smile Dental on 2026-09-16 ("no need"; row `9d97d4b9…`, status `released`) | Open: stale endpoint, do not deploy to it; archiving/un-onboarding it is a Sarvam write (approval) |
| G9 | Overlay with switching off and default Assamese gives `change_output_language.allowed_languages = []`; whether Sarvam accepts an empty list is unverified | Open: check on the first such clone (`configure_agent dry_run`) |
| G10 | The overlay change alters the config fingerprint: after deploy, the admin page shows "changed since the last run" for customers with saved voice settings, and a work order fetched before the deploy is refused as stale on submit | Expected; re-fetch the work order |

## 3. Architecture (fully automated where the platform allows)

1. Customer submits setup → one job (exists). Pipeline validates onboarding, voice/language, number, connection.
2. **Operator session** (one signed-in Sarvam MCP + `clickai-operator` bridge) processes work orders: clone master v2
   with the overlay (G1 fixed), recreate the six tools from the work order, read back, `report_tools_created` (exists).
3. **Person, console only:** store the customer's credential as a uniquely named secret and select it on the six
   tools, commit. `submit_agent_result` with tool-auth evidence (exists).
4. Worker (REST, unattended): create/adopt deployment, attach number, read back agent/version/number/webhook,
   activate only if all checks pass, events and audit (exists).
5. Reconciliation: sweep + deployment read-back (exists); analytics REST for post-activation health (future).

## 4. Implementation changes in this change

- `src/lib/sarvam-voice-catalog.ts`: overlay adds `enable_lid` and the language-switch tool's allowed languages
  (Assamese excluded, as Sarvam's switch tool has no Assamese target); `MASTER_AGENT_VOICE_ID`; better default voice.
- `src/lib/sarvam-voice-catalog.test.ts`: 3 new tests, including equality with what master v2 holds.
- `docs/sarvam-master-agent-package.json`: regenerated (generated file).

## 5. Remaining manual actions, with reasons

| Action | Why it stays manual |
|---|---|
| Sarvam sign-in for the operator session (daily) | MCP OAuth, 24 h token, no refresh, no service auth |
| Buy/rent a number | Dashboard only; spends money (owner approval) |
| Select the credential on each tool, then commit | MCP refuses tool auth by design |
| Issue the customer's integration credential | Shown once; must not enter LLM context |
| Approve deploy/activate and the first test call | Production gates (owner) |

## 6. Rollout plan (each gate needs the owner's approval)

1. Commit + CI + preflight for this change; push to the release branch (no deploy).
2. Deploy the Worker with this change only when a customer's languages differ from English + Hindi (VAA-000005 does
   not need it: its overlay equals master v2).
3. VAA-000005: admin saves Voice & language (English; English + Hindi; switching on; voice
   `01a0cf17-12bd-7de3-9df0-f607db604d52`) → job moves to `waiting_for_number`.
4. Number: `+917965853287` is not usable (G8). Buy one (dashboard, owner) or rent one on the Vobiz account and onboard
   it (`configure_endpoint`, operator session); then register + confirm in ClickAI.
5. Connection row + integration credential for VAA-000005.
6. Operator session: clone + tools (Sarvam writes), console credential + commit, `submit_agent_result`.
7. Pipeline deploys, verifies, activates; one supervised inbound test call.

## 7. Tool credential assignment by secret id: options investigated

| Option | Supported? | Credential exposure | Verdict |
|---|---|---|---|
| T1 `create_api_tool` with `auth_type: bearer`, `auth_secret_id` | Parameters exist; description says the server refuses auth | None (id only) | **Test once** on a throwaway agent (owner approval: one Sarvam write, then delete). If accepted and read back as `auth.token.secret_id`, the console step disappears |
| T2 `configure_app_tool` with `connector_config.auth` | Schema has it; description says refused | None | Same single test as T1 |
| T3 Custom integration: ClickAI exposes its tools as an MCP server, `configure_integration` with `auth: bearer {secret_id}`, `configure_integration_binding` per agent | Documented and allowed | None (id only) | Viable for in-call tools. Integration tools are agent-chosen (`run`), not `on_start`/`on_end`: the context load and outcome record need another route (call-end outcome via the deployment's `webhook_config`, REST; context via the first tool call). One integration per customer credential. Larger build: an MCP server endpoint in the Worker |
| T4 Static `Authorization` header (`headers: [{type: static}]`) | Allowed | Token stored in plain config, readable by anyone with workspace read, and passes through the operator | Rejected (security) |
| T5 Shared existing secret `CLICKAI_API_KEY` (`01a1cbfa…`, used by Smile Dental v5) referenced by id | Same refusal as T1/T2 for the reference itself | None | No gain: the reference is the refused part; also weakens per-customer isolation |

The secret value itself: `configure_secret` is the only programmatic store and it takes the value as an argument, so
the operator session would see it. Keep secret creation in the console (or accept that the operator transcript holds
the token, which this audit does not recommend).

## 8. Checks run for this change

- `node --test` full suite (2026-12-03): 6636 pass, 0 fail, 643 skipped (database-backed `*.pg.test.ts` suites skip
  without the local Postgres container), 0 cancelled; exit 0.
- `vite build` (placeholder public `VITE_SUPABASE_*` values; the config guard refuses a build without them): exit 0.
- `scripts/print-master-agent-package.mjs --write` regenerated the package; the catalog tests (16) pass.

## 9. Tool credential by secret id: live test result (2026-12-03, owner-approved)

On the approved demo agent `Conversatio-61f21dd5-5fb0` with the dummy secret
`CLICKAI_AUTHTEST_DELETE_ME` (created for the test through `configure_secret`, which works):

| Route | Result |
|---|---|
| T1 `create_api_tool` `auth_type: bearer`, `auth_secret_id`, url `postman-echo.com` | `forbidden`: "a secret may only be attached to an allow-listed url" |
| T1 again, url `https://clickai.in/api/public/sarvam/agent/tools/get_business_info` | same `forbidden` |
| T2 `configure_app_tool` `connector_config.auth` (bearer, secret_id), ClickAI url | same `forbidden` |

The allow-list is Sarvam's MCP server deployment configuration ("neither the user nor their
admin can add to it"). Nothing was created by the refused calls; the demo agent's tools were
read back unchanged; the dummy secret was deleted and `secrets list` confirms it is gone.
T3 (custom MCP integration) cannot carry `on_start`/`on_end` tools, so it cannot replace the
six-tool set. **Selecting the credential on each tool in the Sarvam console stays the one
manual step**, unless Sarvam adds `clickai.in` to the allow-list (ask Sarvam support) or
ClickAI changes how its tool API authenticates (owner decision; not done).

Also learned: Sarvam's MCP OAuth server advertises dynamic client registration, public
clients with PKCE, and the `refresh_token` grant
(`/.well-known/oauth-authorization-server/voice-agents`). So ClickAI's backend can hold its
own Sarvam session, which the builder below uses.

## 10. Server-side agent builder (this change)

One button per customer on Admin > Provisioning ("Build agents automatically"):

- `src/lib/sarvam-mcp.server.ts`: MCP client (Streamable HTTP, JSON or SSE), OAuth connect
  (DCR + PKCE, state single-use and bound to the admin, callback forwards code/state in the
  URL fragment only), tokens AES-256-GCM encrypted (`SARVAM_MCP_TOKEN_KEY`), refresh.
- `src/lib/sarvam-agent-builder.server.ts`: runs the work order deterministically: credential
  issued and stored as the customer's Sarvam secret (value never returned, logged or stored in
  plaintext); agent found by name or cloned from the committed master; voice/language overlay;
  prompt; six tools created or corrected in place; read-back; `reportToolsCreated`; checks the
  customer's secret on every tool (stops with the exact console instruction if not); commit;
  committed version read back; `submitAgentResult` (fingerprint, ownership, master version and
  single-use token rules unchanged); the pipeline then deploys, verifies and activates. Every
  press records an `agent_builder_run` event with each step's status; safe to press again.
- `src/components/admin/SarvamAgentBuilderPanel.tsx`, `sarvam-agent-builder.functions.ts`,
  route `/api/public/integrations/sarvam/callback`.
- Migration `supabase/migrations/20261211090000_sarvam_mcp_connection.sql`, prepared as the next release (`docs/release-20261211-sarvam-agent-builder.md`); not applied.

Manual steps that remain: owner approves and applies the store migration and sets
`SARVAM_MCP_TOKEN_KEY` (once); an admin connects Sarvam (once, or daily if Sarvam issues no
refresh token); per customer, select the credential on the tools in the Sarvam console (the scheduled pass
finishes on its own within 5 minutes after that); buying a number; approving deploy/activation and the first call.
Not built: the outbound agent (builder is inbound only); re-building an already registered
agent after its settings change (drift after registration still goes through the existing
admin flow).

## 11. Payment starts provisioning (no admin click in the normal flow)

The Admin "Build agent" button is now recovery / manual retry only. Normal flow:

1. Razorpay `payment.captured` / `order.paid` reaches `/api/public/webhooks/razorpay`: the
   signature is verified and the event is recorded once in the event ledger (unchanged).
   `record_razorpay_capture` matches the payment to ClickAI's own order (amount, currency,
   organization) and returns the purpose; a mismatch or an unknown order stops here.
2. For a matched `setup_fee` capture, `startProvisioningFromPayment`
   (`src/lib/payment-provisioning.server.ts`) creates the customer's job (`trigger setup_fee`,
   `source_payment_id`, authorized, due now) or authorizes and re-queues the open one. It only
   writes one row; the pipeline never runs inside the webhook, so a provisioning failure never
   makes Razorpay redeliver. Protected customers are skipped.
3. The per-minute `sweep.provisioning_retry` job runs the job (gates unchanged) and then
   `autoBuildAgents`: each authorized job waiting at an inbound agent step is built with the
   existing `buildCustomerAgent`, acting as the admin who connected Sarvam (their
   `agents.write` right is re-checked by the bridge). One build per tick; after a build the job
   is left alone 5 min (waiting for console credentials) or 15 min (failure / sign-in needed).
4. When the builder registers the agent, the existing pipeline deploys, verifies and activates.
5. On activation the customer gets one in-app notification (`notifications`, kind
   `voice_agent_live`) and sees it on the Numbers page's activation progress.
6. Duplicates and partial failures: the event ledger and the `source_payment_id` check absorb
   redeliveries; one active job per customer (unique index) and status-conditional updates
   absorb races; the builder reuses everything already made in Sarvam (no duplicate agent or
   tools); a failed build leaves the job waiting and is retried after 15 min.

Tested in `src/lib/payment-to-activation.test.ts` with the real webhook processor, job runner,
pipeline, bridge rules and builder, against an in-memory database and an in-memory Sarvam.
**Not tested against real Sarvam or production.** Nothing deployed, no migration applied.

Still manual before a paid customer goes live without anyone pressing a button: the customer's
onboarding; voice/language saved; a number bought, assigned and confirmed, with its telephony
connection; selecting the credential on the six tools in the Sarvam console; once: applying the
store migration, setting `SARVAM_MCP_TOKEN_KEY`, deploying, and an admin connecting Sarvam.
The notification is in-app only (no email/SMS channel exists, no inbox UI reads the table).
