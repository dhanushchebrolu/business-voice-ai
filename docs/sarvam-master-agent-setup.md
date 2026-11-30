# Universal Sarvam master agent: specification and procedure

State on 2026-11-28, from the repository and the build notes. **Nothing here was read back from Sarvam.**

- The master exists: `ClickAI Master (do not deploy)`, id `ClickAI-Mas-002f42d7-604f`, **committed
  version 2** (2026-11-26). Its draft is version 3 with an empty change. Never deployed, no number, no call.
- Customers are always cloned from the committed version, never the draft.
- The code from `f283458` onwards defaults to that id and version; it is **not deployed**. The live Worker
  reads only `SARVAM_MASTER_AGENT_APP_ID`, which is not set in production.

## The specification

`docs/sarvam-master-agent-package.json` is the whole configuration. It is generated; do not edit it:

```powershell
node --experimental-strip-types scripts/print-master-agent-package.mjs --write
```

The test suite, and so CI, fails while the file and `src/lib/sarvam-master-agent-spec.server.ts` disagree,
naming the keys that differ. Regenerating is the way to fix it.

| Key                                    | Value                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructions`                         | The Sarvam-safe inbound prompt (six language-choice bullets removed: Sarvam's validator refuses them), with its SHA-256                     |
| `instructions.matchesCommittedVersion` | Whether the code still produces the text committed on version 2                                                                             |
| `promptGuard`                          | For the console's guardrail field, if there is one                                                                                          |
| `openingLine`                          | `{{greeting}}`                                                                                                                              |
| `inputVariables`                       | 22 strings, all empty by default except `context_status` = `unavailable`: 21 business facts and `clickai_call_id`                           |
| `outputVariables`                      | 6: `call_outcome`, `call_summary`, `customer_name`, `caller_interest`, `requested_slot`, `opted_out`                                        |
| `voiceAndLanguages`                    | Voice `01a0cf17-12bd-7de3-9df0-f607db604d52` (Simran, Hinglish support); English default, English + Hindi, language ID on                   |
| `conversation`                         | Pace 1.0; voicemail message off; silence nudges at 8 s and 12 s; call goal `call_outcome` in booked / enquiry_answered / callback_requested |
| `builtInTools`                         | End call (`end_interaction`) and language change                                                                                            |
| `tools`                                | The six ClickAI webhooks with exact bindings, timeouts, failure messages, reply templates; no `auth`, no `agent_ref`                        |
| `evidence`                             | How each part is known: hash-verified, defined in code, or only recorded in notes                                                           |

**Business behaviour** (set by the instructions): an inbound receptionist that states business facts only
from ClickAI, books only times `check_availability` returned, says "booked" only on `CONFIRMED`, offers a
callback when it cannot help, and never transfers, reschedules, cancels, takes payments, sends messages or
gives professional advice. Healthcare businesses get different emergency wording through their work order.

**Never on the master:** a phone number, deployment, campaign, test call, credential, call transfer or any
customer's data.

## How a customer's agent inherits it

| From the clone (master version 2)                            | Set per customer by the work order                                         | Loaded during each call        |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------ |
| Instructions, variables, opening line, conversation settings | Agent name; voice and languages; the full prompt when it differs           | Hours, services, prices, staff |
| Nothing else: clones carry **no tools**                      | All six tools with the fixed `agent_ref`; unused ones disabled             | FAQs, policies, greeting       |
|                                                              | Bearer credential, selected by a person under a secret name unique to them |                                |

What a clone copies is not stated in Sarvam's public documentation: compare the first clone's draft with the
specification.

Tenant isolation:

- Clone only from the master, never from another customer's agent.
- Sarvam secrets are workspace-wide: one uniquely named secret per customer agent (`credentialSecretName`).
- ClickAI refuses a tool call whose `agent_ref` does not match its credential. It checks only calls that
  send `agent_ref`, so every tool needs the field.
- ClickAI refuses the **current** master id as a customer's agent.
- The instructions are kept as cloned only when the customer's prompt hashes to the committed text of the
  recorded master and version. Otherwise (another capability set, healthcare, changed code, or an
  overridden id or version) the work order sends the full text (`replace_prompt`).

## What can be automated

Agent create, clone, configure, commit and read have **no REST API**. They exist only in the Sarvam console,
Genie and the Voice Agents MCP server (interactive sign-in, 24 h token), and a tool's credential can only be
selected in the console. Details and the request to Sarvam:
`sarvam-unattended-agent-authoring-request.md`.

## Read-back verification (read only; needs the owner's approval)

Needed once, because ClickAI cannot read agents. Signed in to the Sarvam MCP, read the agent's
**committed version 2** (`agents` get with `app_version`); change nothing.

- [ ] Instructions: SHA-256 of the text (LF line endings) equals `instructions.sha256`.
- [ ] 22 input and 6 output variables, with types, defaults and extraction wording as in the specification.
- [ ] Opening line, voice id, languages, pace, voicemail, silence nudges, call goal, built-in tools.
- [ ] Exactly six tools, matching `tools`, **none with authentication**.
- [ ] No deployment and no phone number refers to the agent.
- [ ] Record the date and every difference here. Where the agent is right and the specification is wrong,
      correct the code; do not edit the agent to fit.

## Changing the master

1. Change the code and regenerate the specification (CI fails until you do). If `matchesCommittedVersion`
   becomes `false`, CI passes, and every customer built from now on receives the prompt text in their work
   order until step 3.
2. With approval, apply the difference to the master's draft in Sarvam and commit a new version.
3. Set `DEFAULT_MASTER_AGENT_VERSION` and `DEFAULT_MASTER_PROMPT_SHA256` in `sarvam-agent-tools-spec.ts`,
   regenerate, and read the new version back.

Existing customer agents are separate copies: a master change does not update them.

If the master is ever lost, build a blank agent from the specification (with approval), commit it, and record
its id, version and hash in the same file.

## Environment variables

`SARVAM_MASTER_AGENT_APP_ID` and `SARVAM_MASTER_AGENT_VERSION` are optional overrides (not secrets); unset
means the committed master above, once the release code is deployed. Setting them on the `klyro` Worker is a
production change that needs its own approval. `SARVAM_OUTBOUND_MASTER_AGENT_APP_ID` stays unset: no
outbound master exists.
