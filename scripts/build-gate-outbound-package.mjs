#!/usr/bin/env node
// Builds the production package for ONE of the outbound reliability migrations
// (20261123..20261128), from the repository files, so the executed and recorded
// SQL is byte-identical to them (same pattern as build-gate-c4h1-package.mjs):
//   docs/gate-outbound-execute-<version>.sql   apply  (guard, migration, history, check)
//   docs/gate-outbound-rollback-<version>.sql  undo   (guard, rollback, history, check)
//   docs/gate-outbound-verify-<version>.sql    read-only verification
// Usage: node scripts/build-gate-outbound-package.mjs <version> [--system-id <id>] [--database <name>] [--out <dir>]
// Defaults target production (system identifier 7678069749886157684, database
// "postgres", output docs/). A rehearsal build for another cluster passes its own id.
// Each migration is applied separately, after its own approval.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const SYSTEM_ID = arg("--system-id", "7678069749886157684");
const DATABASE = arg("--database", "postgres");
const OUT = arg("--out", join(root, "docs"));

// One entry per migration. `absent`/`present` are SQL booleans for its objects;
// `newColumns` are left out of the data fingerprint (adding a column changes to_jsonb).
// Every outbound reliability migration (20261123-20261128) and the campaign
// authorization migration (20261129) are described.

// A function by signature: invoker (not SECURITY DEFINER), owned by postgres, empty
// search_path, executable by service_role only. `source` adds a prosrc condition.
const fn = (sig, source = "") => {
  const p = `to_regprocedure('public.${sig}')`;
  return `(SELECT NOT prosecdef AND pg_get_userbyid(proowner) = 'postgres' AND proconfig = ARRAY['search_path=""']${source ? ` AND ${source}` : ""}
            FROM pg_proc WHERE oid = ${p})
     AND has_function_privilege('service_role', ${p}, 'EXECUTE')
     AND NOT has_function_privilege('anon', ${p}, 'EXECUTE')
     AND NOT has_function_privilege('authenticated', ${p}, 'EXECUTE')`;
};
const cols = (table, names) =>
  `(SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' ORDER BY column_name)
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}'
         AND column_name IN (${names.map((n) => `'${n}'`).join(", ")}))`;
const noCols = (table, names) =>
  `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}'
                  AND column_name IN (${names.map((n) => `'${n}'`).join(", ")}))`;
const conDef = (table, name) =>
  `(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.${table}'::regclass AND conname = '${name}' AND convalidated)`;
const idxDef = (name) =>
  `(SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = '${name}')`;
const srcHas = (sig, text) =>
  `position('${text}' in (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.${sig}'))) > 0`;
const CLAIM_SIG = "claim_webhook_event(text, text, text, jsonb, integer, integer)";
const FENCED_SIG = "apply_call_event_fenced(text, text, uuid, uuid, jsonb)";
const BILLING_SIG = "apply_call_billing(uuid, uuid, integer, integer, text, integer, text)";
const VERIFY_SIG = "verify_call_duration(uuid, integer)";
const CLAIM_COLS = ["claim_token", "claimed_at", "attempts"];

// The one foreign key from `tbl` to `parent`: named `name`, on `cols` -> `pcols`, ON DELETE
// CASCADE, validated. Exactly one key per pair keeps PostgREST embeds unambiguous (PGRST201).
const fk = (tbl, name, cols, parent, pcols) => {
  const names = (side, rel) =>
    `ARRAY(SELECT a.attname::text FROM unnest(k.${side}) WITH ORDINALITY u(n, o) JOIN pg_attribute a ON a.attrelid = k.${rel} AND a.attnum = u.n ORDER BY u.o)`;
  const list = (xs) => `ARRAY[${xs.map((x) => `'${x}'`).join(", ")}]`;
  return `(SELECT count(*) FROM pg_constraint k WHERE k.conrelid = 'public.${tbl}'::regclass AND k.contype = 'f' AND k.confrelid = 'public.${parent}'::regclass) = 1
     AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = 'public.${tbl}'::regclass AND k.conname = '${name}' AND k.contype = 'f'
           AND k.confrelid = 'public.${parent}'::regclass AND k.confdeltype = 'c' AND k.convalidated
           AND ${names("conkey", "conrelid")} = ${list(cols)} AND ${names("confkey", "confrelid")} = ${list(pcols)})`;
};
const TENANT_FKS = (composite) =>
  [
    ["campaign_contacts", "campaign_contacts_campaign_id_fkey", "campaign_id", "campaigns"],
    ["campaign_contacts", "campaign_contacts_contact_id_fkey", "contact_id", "contacts"],
    ["campaign_uploads", "campaign_uploads_campaign_id_fkey", "campaign_id", "campaigns"],
  ]
    .map(([t, n, c, p]) =>
      composite
        ? fk(t, n, [c, "organization_id"], p, ["id", "organization_id"])
        : fk(t, n, [c], p, ["id"]),
    )
    .join("\n     AND ");

const JOB_COLS = [
  "step_states",
  "current_job_step",
  "last_checkpoint",
  "failure_code",
  "retryable",
  "next_attempt_at",
  "max_attempts",
  "diagnostics",
  "customer_message",
  "idempotency_key",
  "sarvam_agent_id",
];
const GATES = {
  20261123090000: {
    name: "campaign_creation_idempotency",
    previous: "20261122090000",
    rollback: "docs/production-rollback-20261123090000-campaign-creation-idempotency.sql",
    absent: `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'campaigns' AND column_name = 'idempotency_key')
     AND to_regclass('public.idx_campaigns_org_idempotency_key') IS NULL`,
    present: `(SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'campaigns' AND column_name = 'idempotency_key') = 'text'
     AND (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_campaigns_org_idempotency_key')
         = 'CREATE UNIQUE INDEX idx_campaigns_org_idempotency_key ON public.campaigns USING btree (organization_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)'`,
    newColumns: { campaigns: ["idempotency_key"] },
  },
  20261124090000: {
    name: "campaign_contact_import_atomic",
    previous: "20261123090000",
    rollback: "docs/production-rollback-20261124090000-campaign-contact-import-atomic.sql",
    absent: `NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'campaign_uploads'
                  AND column_name IN ('enrolled_rows', 'already_in_campaign_rows', 'opted_out_rows', 'idempotency_key'))
     AND to_regclass('public.idx_campaign_uploads_org_idempotency_key') IS NULL
     AND to_regprocedure('public.import_campaign_contacts(uuid, uuid, uuid, text, text, integer, integer, integer, jsonb)') IS NULL`,
    present: `(SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY column_name) FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'campaign_uploads'
          AND column_name IN ('enrolled_rows', 'already_in_campaign_rows', 'opted_out_rows', 'idempotency_key'))
         = 'already_in_campaign_rows:integer,enrolled_rows:integer,idempotency_key:text,opted_out_rows:integer'
     AND (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_campaign_uploads_org_idempotency_key')
         = 'CREATE UNIQUE INDEX idx_campaign_uploads_org_idempotency_key ON public.campaign_uploads USING btree (organization_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)'
     AND (SELECT prosecdef AND pg_get_userbyid(proowner) = 'postgres' AND proconfig = ARRAY['search_path=""']
            FROM pg_proc WHERE oid = to_regprocedure('public.import_campaign_contacts(uuid, uuid, uuid, text, text, integer, integer, integer, jsonb)'))
     AND has_function_privilege('service_role', 'public.import_campaign_contacts(uuid, uuid, uuid, text, text, integer, integer, integer, jsonb)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.import_campaign_contacts(uuid, uuid, uuid, text, text, integer, integer, integer, jsonb)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.import_campaign_contacts(uuid, uuid, uuid, text, text, integer, integer, integer, jsonb)', 'EXECUTE')`,
    newColumns: {
      campaign_uploads: [
        "enrolled_rows",
        "already_in_campaign_rows",
        "opted_out_rows",
        "idempotency_key",
      ],
    },
  },
  20261125090000: {
    name: "campaign_tenant_integrity",
    previous: "20261124090000",
    rollback: "docs/production-rollback-20261125090000-campaign-tenant-integrity.sql",
    absent: `${TENANT_FKS(false)}
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname IN ('campaigns_id_organization_id_key', 'contacts_id_organization_id_key',
           'campaign_contacts_campaign_same_org_fkey', 'campaign_contacts_contact_same_org_fkey', 'campaign_uploads_campaign_same_org_fkey'))`,
    present: `${TENANT_FKS(true)}
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.campaigns'::regclass AND conname = 'campaigns_id_organization_id_key') = 'UNIQUE (id, organization_id)'
     AND (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.contacts'::regclass AND conname = 'contacts_id_organization_id_key') = 'UNIQUE (id, organization_id)'`,
    newColumns: {},
  },
  20261126090000: {
    name: "webhook_event_claim_lease",
    previous: "20261125090000",
    rollback: "docs/production-rollback-20261126090000-webhook-event-claim-lease.sql",
    absent: `${noCols("webhook_events", CLAIM_COLS)}
     AND to_regprocedure('public.${CLAIM_SIG}') IS NULL
     AND to_regprocedure('public.${FENCED_SIG}') IS NULL`,
    present: `${cols("webhook_events", CLAIM_COLS)}
         = 'attempts:integer:NO:0,claim_token:uuid:YES:-,claimed_at:timestamp with time zone:YES:-'
     AND ${fn(CLAIM_SIG)}
     AND ${fn(FENCED_SIG, `NOT ${srcHas(FENCED_SIG, "billing_hold")}`)}`,
    newColumns: { webhook_events: CLAIM_COLS },
  },
  20261127090000: {
    name: "wallet_ledger_integrity",
    previous: "20261126090000",
    rollback: "docs/production-rollback-20261127090000-wallet-ledger-integrity.sql",
    absent: `${noCols("wallet_transactions", ["idempotency_key"])}
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass
                       AND conname IN ('wallet_tx_idempotency_key_format', 'wallet_tx_call_usage_has_reference'))
     AND to_regclass('public.idx_wallet_tx_idempotency_key') IS NULL
     AND ${idxDef("idx_wallet_tx_call_usage_ref")} = 'CREATE UNIQUE INDEX idx_wallet_tx_call_usage_ref ON public.wallet_transactions USING btree (organization_id, reference) WHERE (kind = ''call_usage''::text)'`,
    present: `${cols("wallet_transactions", ["idempotency_key"])} = 'idempotency_key:text:YES:-'
     AND ${conDef("wallet_transactions", "wallet_tx_idempotency_key_format")}
         = 'CHECK (((idempotency_key IS NULL) OR (idempotency_key ~ ''^[A-Za-z0-9_-]{16,100}$''::text)))'
     AND ${conDef("wallet_transactions", "wallet_tx_call_usage_has_reference")}
         = 'CHECK (((kind <> ''call_usage''::text) OR (reference IS NOT NULL)))'
     AND ${idxDef("idx_wallet_tx_idempotency_key")}
         = 'CREATE UNIQUE INDEX idx_wallet_tx_idempotency_key ON public.wallet_transactions USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL)'
     AND ${idxDef("idx_wallet_tx_call_usage_ref")} = 'CREATE UNIQUE INDEX idx_wallet_tx_call_usage_ref ON public.wallet_transactions USING btree (organization_id, reference) WHERE (kind = ''call_usage''::text)'`,
    newColumns: { wallet_transactions: ["idempotency_key"] },
  },
  20261128090000: {
    name: "call_billing_hold",
    previous: "20261127090000",
    rollback: "docs/production-rollback-20261128090000-call-billing-hold.sql",
    // Before (and after rollback): neither function mentions billing_hold, verify_call_duration is absent.
    absent: `${noCols("call_logs", ["billing_hold"])}
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.call_logs'::regclass AND conname = 'call_logs_billing_hold_check')
     AND to_regclass('public.idx_call_logs_billing_hold') IS NULL
     AND to_regprocedure('public.${VERIFY_SIG}') IS NULL
     AND ${fn(BILLING_SIG, `NOT ${srcHas(BILLING_SIG, "billing_hold")}`)}
     AND ${fn(FENCED_SIG, `NOT ${srcHas(FENCED_SIG, "billing_hold")}`)}`,
    present: `${cols("call_logs", ["billing_hold"])} = 'billing_hold:text:YES:-'
     AND ${conDef("call_logs", "call_logs_billing_hold_check")}
         = 'CHECK (((billing_hold IS NULL) OR (billing_hold = ''duration_unknown''::text)))'
     AND ${idxDef("idx_call_logs_billing_hold")}
         = 'CREATE INDEX idx_call_logs_billing_hold ON public.call_logs USING btree (started_at) WHERE (billing_hold IS NOT NULL)'
     AND has_column_privilege('authenticated', 'public.call_logs', 'billing_hold', 'SELECT')
     AND ${fn(VERIFY_SIG)}
     AND ${fn(BILLING_SIG, srcHas(BILLING_SIG, "BILLING_ON_HOLD"))}
     AND ${fn(FENCED_SIG, srcHas(FENCED_SIG, "billing_hold"))}`,
    newColumns: { call_logs: ["billing_hold"] },
  },
  20261129090000: {
    name: "campaign_dispatch_authorization",
    previous: "20261128090000",
    rollback: "docs/production-rollback-20261129090000-campaign-dispatch-authorization.sql",
    absent: `${noCols("organizations", ["campaign_dispatch_enabled"])}
     AND to_regprocedure('public.guard_campaign_dispatch_enabled()') IS NULL
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_organizations_campaign_dispatch_guard')`,
    present: `${cols("organizations", ["campaign_dispatch_enabled"])} = 'campaign_dispatch_enabled:boolean:NO:false'
     AND (SELECT count(*) FROM public.organizations WHERE campaign_dispatch_enabled) = 0
     AND (SELECT NOT prosecdef AND pg_get_userbyid(proowner) = 'postgres' AND proconfig = ARRAY['search_path=""']
            FROM pg_proc WHERE oid = to_regprocedure('public.guard_campaign_dispatch_enabled()'))
     AND NOT has_function_privilege('authenticated', 'public.guard_campaign_dispatch_enabled()', 'EXECUTE')
     AND (SELECT tgenabled = 'O' AND tgrelid = 'public.organizations'::regclass FROM pg_trigger WHERE tgname = 'trg_organizations_campaign_dispatch_guard')`,
    newColumns: {},
  },
};

GATES[20261203090000] = {
  name: "voice_provisioning_job",
  // The latest migration applied to production before this one.
  previous: "20261202090000",
  rollback: "docs/production-rollback-20261203090000-voice-provisioning-job.sql",
  // provisioning_runs is fingerprinted too: existing runs must survive unchanged.
  extraTables: ["provisioning_runs"],
  // Adds job infrastructure only: no outbound, number or routing change, so the outbound
  // safety state is not a precondition (the fingerprint proves nothing was modified).
  outboundPrecondition: false,
  // The new one-active-job-per-number index must be buildable: refuse if the data already breaks it.
  absent: `(SELECT count(*) FROM (SELECT phone_number_id FROM public.provisioning_runs
        WHERE phone_number_id IS NOT NULL AND status IN ('pending', 'running', 'waiting')
        GROUP BY phone_number_id HAVING count(*) > 1) dup) = 0
     AND ${noCols("provisioning_runs", JOB_COLS)}
     AND to_regclass('public.provisioning_run_events') IS NULL
     AND to_regclass('public.operator_bridge_tokens') IS NULL
     AND to_regclass('public.idx_provisioning_runs_one_active_number') IS NULL
     AND to_regclass('public.idx_provisioning_runs_due') IS NULL`,
  present: `${cols("provisioning_runs", JOB_COLS)}
         = 'current_job_step:text:YES:-,customer_message:text:YES:-,diagnostics:jsonb:YES:-,failure_code:text:YES:-,idempotency_key:text:YES:-,last_checkpoint:text:YES:-,max_attempts:integer:NO:5,next_attempt_at:timestamp with time zone:YES:-,retryable:boolean:YES:-,sarvam_agent_id:text:YES:-,step_states:jsonb:NO:''{}''::jsonb'
     AND ${idxDef("idx_provisioning_runs_one_active_number")} LIKE 'CREATE UNIQUE INDEX idx_provisioning_runs_one_active_number ON public.provisioning_runs USING btree (phone_number_id) WHERE %'
     AND ${idxDef("idx_provisioning_runs_due")} LIKE 'CREATE INDEX idx_provisioning_runs_due ON public.provisioning_runs USING btree (next_attempt_at) WHERE %'
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.provisioning_run_events'::regclass)
     AND has_table_privilege('service_role', 'public.provisioning_run_events', 'SELECT')
     AND has_table_privilege('service_role', 'public.provisioning_run_events', 'INSERT')
     AND NOT has_table_privilege('service_role', 'public.provisioning_run_events', 'UPDATE')
     AND NOT has_table_privilege('service_role', 'public.provisioning_run_events', 'DELETE')
     AND NOT has_table_privilege('anon', 'public.provisioning_run_events', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.provisioning_run_events', 'SELECT')
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.operator_bridge_tokens'::regclass)
     AND has_table_privilege('service_role', 'public.operator_bridge_tokens', 'INSERT')
     AND has_table_privilege('service_role', 'public.operator_bridge_tokens', 'UPDATE')
     AND NOT has_table_privilege('service_role', 'public.operator_bridge_tokens', 'DELETE')
     AND NOT has_table_privilege('anon', 'public.operator_bridge_tokens', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.operator_bridge_tokens', 'SELECT')
     AND ${conDef("provisioning_runs", "provisioning_runs_max_attempts_check")} IS NOT NULL`,
  newColumns: { provisioning_runs: JOB_COLS },
};

// Setup-flow release (2026-11): each of these also needs the operator to write the approval
// phrase into the script, and refuses to run outside one transaction.
const SETUP_TABLES = [
  "organizations",
  "businesses",
  "business_hours",
  "services",
  "faqs",
  "business_rules",
  "subscriptions",
  "provisioning_runs",
  "provisioning_run_events",
];
const TOKEN_SCOPE_COLS = ["agent_role", "organization_id", "run_id"];
const exists = (sig) => `to_regprocedure('public.${sig}') IS NOT NULL`;
const gone = (sig) => `to_regprocedure('public.${sig}') IS NULL`;
const trigger = (name, table) =>
  `(SELECT count(*) FROM pg_trigger WHERE tgname = '${name}' AND tgrelid = 'public.${table}'::regclass AND tgenabled = 'O') = 1`;
/** A function members run with their own rights; signed-out visitors cannot. */
const memberFn = (sig) =>
  `(SELECT NOT prosecdef AND proconfig = ARRAY['search_path=public'] FROM pg_proc WHERE oid = to_regprocedure('public.${sig}'))
     AND has_function_privilege('authenticated', 'public.${sig}', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.${sig}', 'EXECUTE')`;
const SAVE_SIG = "save_business_setup(uuid, jsonb, jsonb)";
const LOCK_SIG = "lock_business_setup(uuid)";
const GUARD_SIG = "one_setup_per_customer()";
const GUARD_TRIGGERS = [
  ["trg_businesses_one_per_customer", "businesses"],
  ["trg_agent_configs_one_per_customer", "agent_configs"],
];

GATES[20261208090000] = {
  name: "operator_bridge_token_scope",
  previous: "20261207090000",
  rollback: "docs/production-rollback-20261208090000-operator-bridge-token-scope.sql",
  extraTables: SETUP_TABLES,
  outboundPrecondition: false,
  approval: true,
  // operator_bridge_tokens is not fingerprinted: this migration revokes unscoped tokens.
  absent: `to_regclass('public.operator_bridge_tokens') IS NOT NULL
     AND ${noCols("operator_bridge_tokens", TOKEN_SCOPE_COLS)}
     AND to_regclass('public.idx_provisioning_runs_id_org') IS NULL
     AND to_regclass('public.idx_operator_bridge_tokens_one_live') IS NULL
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname IN ('operator_bridge_tokens_run_of_customer', 'operator_bridge_tokens_role', 'operator_bridge_tokens_scoped'))`,
  present: `${cols("operator_bridge_tokens", TOKEN_SCOPE_COLS)} = 'agent_role:text:YES:-,organization_id:uuid:YES:-,run_id:uuid:YES:-'
     AND ${conDef("operator_bridge_tokens", "operator_bridge_tokens_run_of_customer")} LIKE 'FOREIGN KEY (run_id, organization_id) REFERENCES %provisioning_runs(id, organization_id) ON DELETE CASCADE'
     AND ${conDef("operator_bridge_tokens", "operator_bridge_tokens_role")} IS NOT NULL
     AND ${conDef("operator_bridge_tokens", "operator_bridge_tokens_scoped")} IS NOT NULL
     AND ${idxDef("idx_provisioning_runs_id_org")} LIKE 'CREATE UNIQUE INDEX %'
     AND ${idxDef("idx_operator_bridge_tokens_one_live")} LIKE 'CREATE UNIQUE INDEX %'
     AND NOT EXISTS (SELECT 1 FROM public.operator_bridge_tokens t WHERE t.revoked_at IS NULL
           AND (to_jsonb(t) ->> 'organization_id' IS NULL OR to_jsonb(t) ->> 'run_id' IS NULL))`,
  newColumns: {},
};
GATES[20261209090000] = {
  name: "business_setup_save",
  previous: "20261208090000",
  rollback: "docs/production-rollback-20261209090000-business-setup-save.sql",
  extraTables: SETUP_TABLES,
  outboundPrecondition: false,
  approval: true,
  // The function relies on one hours row per business and day.
  absent: `${gone(SAVE_SIG)} AND ${gone(LOCK_SIG)} AND ${gone(GUARD_SIG)}
     AND ${exists("is_org_member(uuid)")}
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_hours'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (business_id, day_of_week)')`,
  present: `${memberFn(SAVE_SIG)} AND ${memberFn(LOCK_SIG)}`,
  newColumns: {},
};
const CLOSED_FNS = [
  "outbound_ineligibility(uuid, uuid)",
  "enforce_outbound_eligibility()",
  "authorize_outbound_dial(uuid)",
  "guard_closed_customer_number()",
  "outbound_admin_paused(uuid)",
  "outbound_destination_suppressed(uuid, text)",
  "serialize_with_outbound_dial()",
  "leads_do_not_contact_guard()",
  "leads_do_not_contact_truncate_guard()",
  "apply_call_opt_out(uuid, text)",
  "opt_out_from_agent_outcome()",
  "opt_out_from_call_record()",
];
/** Called only from inside the database: not even the application's server may call them. */
const CLOSED_PRIVATE_FNS = [
  "outbound_admin_paused(uuid)",
  "outbound_destination_suppressed(uuid, text)",
  "serialize_with_outbound_dial()",
  "leads_do_not_contact_guard()",
  "leads_do_not_contact_truncate_guard()",
  "apply_call_opt_out(uuid, text)",
  "call_result_says_opt_out(jsonb)",
  "opt_out_from_agent_outcome()",
  "opt_out_from_call_record()",
];
const REVERSE_LEAD_SIG = "reverse_lead_opt_out(uuid, uuid, text)";
const TICKETS = "public.lead_opt_out_reversal_tickets";
const RESULT_SIG = "call_result_says_opt_out(jsonb)";
const CLOSED_TRIGGERS = [
  ["trg_call_logs_outbound_eligibility", "call_logs"],
  ["trg_phone_numbers_closed_customer", "phone_numbers"],
  ["trg_phone_numbers_admin_pause", "phone_numbers"],
  ["trg_phone_numbers_admin_pause_change", "phone_numbers"],
  ["trg_contacts_outbound_serialize", "contacts"],
  ["trg_leads_outbound_serialize", "leads"],
  ["trg_leads_do_not_contact_guard", "leads"],
  ["trg_leads_do_not_contact_truncate_guard", "leads"],
  ["trg_sarvam_agent_events_opt_out", "sarvam_agent_events"],
  ["trg_call_logs_opt_out", "call_logs"],
];
/** Nobody signed in or out of the app may call it. */
const serverOnly = (sig) =>
  `NOT has_function_privilege('authenticated', 'public.${sig}', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.${sig}', 'EXECUTE')`;
GATES[20261209100000] = {
  name: "closed_customer_outbound_guards",
  previous: "20261209090000",
  rollback: "docs/production-rollback-20261209100000-closed-customer-outbound-guards.sql",
  extraTables: SETUP_TABLES,
  outboundPrecondition: false,
  approval: true,
  absent: `${[...CLOSED_FNS, RESULT_SIG, REVERSE_LEAD_SIG].map(gone).join(" AND ")}
     AND ${noCols("call_logs", ["dial_authorized_at"])}
     AND to_regclass('${TICKETS}') IS NULL
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN (${CLOSED_TRIGGERS.map(([n]) => `'${n}'`).join(", ")}))`,
  present: `${CLOSED_TRIGGERS.map(([n, t]) => trigger(n, t)).join(" AND ")}
     AND ${cols("call_logs", ["dial_authorized_at"])} = 'dial_authorized_at:timestamp with time zone:YES:-'
     AND (SELECT bool_and(prosecdef AND proconfig = ARRAY['search_path=""']) FROM pg_proc
           WHERE oid IN (${CLOSED_FNS.map((s) => `to_regprocedure('public.${s}')`).join(", ")}))
     AND has_function_privilege('service_role', 'public.authorize_outbound_dial(uuid)', 'EXECUTE')
     AND ${CLOSED_FNS.map(serverOnly).join(" AND ")}
     AND ${CLOSED_PRIVATE_FNS.map(
       (s) =>
         `${serverOnly(s)} AND NOT has_function_privilege('service_role', 'public.${s}', 'EXECUTE')`,
     ).join(" AND ")}
     AND (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] FROM pg_proc WHERE oid = to_regprocedure('public.${REVERSE_LEAD_SIG}'))
     AND has_function_privilege('authenticated', 'public.${REVERSE_LEAD_SIG}', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.${REVERSE_LEAD_SIG}', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.${REVERSE_LEAD_SIG}', 'EXECUTE')
     AND (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('${TICKETS}'))
     AND NOT has_table_privilege('anon', '${TICKETS}', 'SELECT, INSERT, UPDATE, DELETE')
     AND NOT has_table_privilege('authenticated', '${TICKETS}', 'SELECT, INSERT, UPDATE, DELETE')
     AND has_table_privilege('service_role', '${TICKETS}', 'SELECT')
     AND NOT has_table_privilege('service_role', '${TICKETS}', 'INSERT, UPDATE, DELETE, TRUNCATE')`,
  newColumns: { call_logs: ["dial_authorized_at"] },
};
GATES[20261210090000] = {
  name: "business_setup_guard",
  previous: "20261209100000",
  rollback: "docs/production-rollback-20261210090000-business-setup-guard.sql",
  extraTables: SETUP_TABLES,
  outboundPrecondition: false,
  approval: true,
  approvalNote: " AFTER THE NEW WORKER SERVES ALL TRAFFIC",
  absent: `${gone(GUARD_SIG)} AND ${exists(SAVE_SIG)} AND ${exists(LOCK_SIG)}
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN (${GUARD_TRIGGERS.map(([n]) => `'${n}'`).join(", ")}))`,
  present: `${GUARD_TRIGGERS.map(([n, t]) => trigger(n, t)).join(" AND ")}
     AND (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure('public.${GUARD_SIG}'))
     AND NOT has_function_privilege('authenticated', 'public.${GUARD_SIG}', 'EXECUTE')`,
  newColumns: {},
};

// Agent builder release (2026-12): the Sarvam MCP sign-in store, service role only.
const MCP_TABLES = ["sarvam_mcp_connections", "sarvam_mcp_oauth_states"];
const serviceOnlyTable = (t) =>
  `(SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.${t}'))
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = '${t}')
     AND NOT has_table_privilege('anon', 'public.${t}', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.${t}', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
     AND has_table_privilege('service_role', 'public.${t}', 'SELECT, INSERT, UPDATE, DELETE')`;
GATES[20261211090000] = {
  name: "sarvam_mcp_connection",
  previous: "20261210090000",
  rollback: "docs/production-rollback-20261211090000-sarvam-mcp-connection.sql",
  extraTables: SETUP_TABLES,
  outboundPrecondition: false,
  approval: true,
  absent: MCP_TABLES.map((t) => `to_regclass('public.${t}') IS NULL`).join(" AND "),
  present: `${cols("sarvam_mcp_connections", ["id", "client_id", "redirect_uri", "encrypted_tokens", "access_expires_at", "connected_by", "connected_at", "last_error", "updated_at"])}
         = 'access_expires_at:timestamp with time zone:YES:-,client_id:text:NO:-,connected_at:timestamp with time zone:YES:-,connected_by:uuid:YES:-,encrypted_tokens:text:YES:-,id:text:NO:''default''::text,last_error:text:YES:-,redirect_uri:text:NO:-,updated_at:timestamp with time zone:NO:now()'
     AND ${cols("sarvam_mcp_oauth_states", ["state_hash", "code_verifier", "created_by", "created_at", "expires_at", "consumed_at"])}
         = 'code_verifier:text:NO:-,consumed_at:timestamp with time zone:YES:-,created_at:timestamp with time zone:NO:now(),created_by:uuid:NO:-,expires_at:timestamp with time zone:NO:-,state_hash:text:NO:-'
     AND ${MCP_TABLES.map(serviceOnlyTable).join("\n     AND ")}`,
  newColumns: {},
};

// Multilingual release (2026-12-04): every customer may carry all twelve languages.
const LANG_POLICY = conDef("agent_voice_language_settings", "agent_voice_language_policy");
GATES[20261212090000] = {
  name: "voice_language_all_languages",
  previous: "20261211090000",
  rollback: "docs/production-rollback-20261212090000-voice-language-all-languages.sql",
  extraTables: [...SETUP_TABLES, "agent_voice_language_settings"],
  outboundPrecondition: false,
  approval: true,
  approvalNote: " BEFORE THE NEW WORKER SERVES TRAFFIC",
  absent: `${LANG_POLICY} LIKE '%cardinality(allowed_languages) <= 5)%'`,
  present: `${LANG_POLICY} LIKE '%cardinality(allowed_languages) <= 12)%'
     AND ${LANG_POLICY} LIKE '%default_language = ANY (allowed_languages)%'
     AND ${LANG_POLICY} LIKE '%allowed_languages @> ARRAY[''English''::text, ''Hindi''::text]%'`,
  newColumns: {},
};

const HANDOFF_COLS = [
  "interaction_id",
  "agent_config_id",
  "enquiry_question",
  "unanswered_reason",
  "handoff_consent",
  "transfer_outcome",
  "handoff_at",
];
const leadsCol = (c) =>
  `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'leads' AND column_name = '${c}')`;
const leadsCheck = (n) =>
  `EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${n}' AND conrelid = 'public.leads'::regclass)`;
// Additive: the old Worker never reads these columns, so it is applied before the new one serves.
GATES[20261214090000] = {
  name: "call_handoff_enquiries",
  previous: "20261212090000",
  rollback: "docs/production-rollback-20261214090000-call-handoff-enquiries.sql",
  extraTables: [...SETUP_TABLES, "leads"],
  outboundPrecondition: false,
  approval: true,
  approvalNote: " BEFORE THE NEW WORKER SERVES TRAFFIC",
  absent: HANDOFF_COLS.map((c) => `NOT ${leadsCol(c)}`).join("\n     AND "),
  present: `${HANDOFF_COLS.map(leadsCol).join("\n     AND ")}
     AND ${leadsCheck("leads_handoff_consent_check")}
     AND ${leadsCheck("leads_transfer_outcome_check")}
     AND ${leadsCheck("leads_enquiry_lengths_check")}
     AND to_regclass('public.idx_leads_handoff') IS NOT NULL`,
  newColumns: { leads: HANDOFF_COLS },
};

// The running Worker already needs this grant (completeDueLead), so it applies at any time.
const eventsCol = (role, col) =>
  `has_column_privilege('${role}', 'public.sarvam_agent_events', '${col}', 'UPDATE')`;
GATES[20261215090000] = {
  name: "sarvam_agent_events_detail_update",
  previous: "20261214090000",
  rollback: "docs/production-rollback-20261215090000-sarvam-agent-events-detail-update.sql",
  extraTables: [...SETUP_TABLES],
  outboundPrecondition: false,
  approval: true,
  absent: `NOT ${eventsCol("service_role", "detail")}`,
  present: `${eventsCol("service_role", "detail")}
     AND NOT has_table_privilege('service_role', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT ${eventsCol("service_role", "kind")}
     AND NOT ${eventsCol("service_role", "status")}
     AND NOT ${eventsCol("service_role", "organization_id")}
     AND NOT has_any_column_privilege('anon', 'public.sarvam_agent_events', 'UPDATE')
     AND NOT has_any_column_privilege('authenticated', 'public.sarvam_agent_events', 'UPDATE')`,
  newColumns: {},
};

// Human handoff transfer destination and result (docs/handoff-enquiries.md). Additive: the old
// Worker never reads these columns and the widened outcome list is a superset, so it is applied
// before the new Worker serves (which reads and writes them).
const TRANSFER_AGENT_COLS = [
  "transfer_verified_number",
  "transfer_verified_at",
  "transfer_verification_interaction_id",
];
const TRANSFER_LEAD_COLS = [
  "transfer_end_reason",
  "transfer_leg_status",
  "transfer_checked_at",
  "transfer_attempts",
];
const agentCol = (c) =>
  `EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'agent_configs' AND column_name = '${c}')`;
GATES[20261216090000] = {
  name: "handoff_transfer_destination",
  previous: "20261215090000",
  rollback: "docs/production-rollback-20261216090000-handoff-transfer-destination.sql",
  extraTables: [...SETUP_TABLES, "agent_configs", "leads"],
  outboundPrecondition: false,
  approval: true,
  approvalNote: " BEFORE THE NEW WORKER SERVES TRAFFIC",
  absent: `${noCols("agent_configs", TRANSFER_AGENT_COLS)}
     AND ${noCols("leads", TRANSFER_LEAD_COLS)}`,
  present: `${TRANSFER_AGENT_COLS.map(agentCol).join("\n     AND ")}
     AND ${TRANSFER_LEAD_COLS.map(leadsCol).join("\n     AND ")}
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_configs_transfer_verified_check' AND conrelid = 'public.agent_configs'::regclass)
     AND ${leadsCheck("leads_transfer_evidence_check")}
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_evidence_check' AND conrelid = 'public.leads'::regclass)) LIKE '%transfer_attempts%'
     AND pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass)) LIKE '%not_transferred%'
     AND to_regclass('public.idx_leads_transfer_pending') IS NOT NULL
     AND NOT has_table_privilege('authenticated', 'public.agent_configs', 'UPDATE')`,
  newColumns: { agent_configs: TRANSFER_AGENT_COLS, leads: TRANSFER_LEAD_COLS },
  // The rollback maps the two outcomes the old list lacks back to 'attempted' (by design, see the
  // rollback file), and trg_leads_updated sets those rows' updated_at to now(), the transaction's
  // start time. Its data check compares every row with exactly that applied, so the mapping passes
  // and any other change to leads or agent_configs is still refused.
  rollbackRemap: {
    leads: {
      transfer_outcome: `CASE WHEN x.transfer_outcome IN ('initiated', 'not_transferred') THEN 'attempted' ELSE x.transfer_outcome END`,
      updated_at: `CASE WHEN x.transfer_outcome IN ('initiated', 'not_transferred') THEN now() ELSE x.updated_at END`,
    },
  },
  strictRollback: {
    // Columns, constraints, indexes, policies, triggers and grants of the two tables, except the
    // migration's own objects and the outcome check it widens: equal before and after rollback.
    schema: `(SELECT 'schema:' || md5(concat_ws('#',
      (SELECT string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' ORDER BY table_name, column_name)
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('leads', 'agent_configs')
          AND column_name NOT IN (${[...TRANSFER_AGENT_COLS, ...TRANSFER_LEAD_COLS].map((c) => `'${c}'`).join(", ")})),
      (SELECT string_agg(conrelid::regclass::text || '.' || conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text, conname)
         FROM pg_constraint WHERE conrelid IN ('public.leads'::regclass, 'public.agent_configs'::regclass)
          AND conname NOT IN ('leads_transfer_outcome_check', 'leads_transfer_evidence_check', 'agent_configs_transfer_verified_check')
          AND contype <> 'n'),  -- PostgreSQL 18 NOT NULL entries; nullability is in the column list above
      (SELECT string_agg(pg_get_indexdef(indexrelid), ',' ORDER BY pg_get_indexdef(indexrelid))
         FROM pg_index WHERE indrelid IN ('public.leads'::regclass, 'public.agent_configs'::regclass)
          AND indexrelid::regclass::text <> 'idx_leads_transfer_pending'),
      (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || coalesce(qual, '') || ':' || coalesce(with_check, ''), ',' ORDER BY tablename, policyname)
         FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('leads', 'agent_configs')),
      (SELECT string_agg(tgrelid::regclass::text || ':' || tgname || ':' || pg_get_triggerdef(oid), ',' ORDER BY tgrelid::regclass::text, tgname)
         FROM pg_trigger WHERE tgrelid IN ('public.leads'::regclass, 'public.agent_configs'::regclass) AND NOT tgisinternal),
      (SELECT string_agg(oid::regclass::text || ':' || coalesce(relacl::text, '') || ':' || relrowsecurity, ',' ORDER BY oid::regclass::text)
         FROM pg_class WHERE oid IN ('public.leads'::regclass, 'public.agent_configs'::regclass)))))`,
    // What the rollback drops or maps, reported before it runs (the export must hold all of it).
    drops: `json_build_object(
      'leads_remapped', (SELECT count(*) FROM public.leads WHERE transfer_outcome IN ('initiated', 'not_transferred')),
      'leads_with_transfer_results', (SELECT count(*) FROM public.leads WHERE transfer_checked_at IS NOT NULL OR transfer_attempts > 0),
      'verified_numbers', (SELECT count(*) FROM public.agent_configs
        WHERE transfer_verified_number IS NOT NULL OR transfer_verified_at IS NOT NULL OR transfer_verification_interaction_id IS NOT NULL))::text`,
    // The old outcome check is back, and no lead holds an outcome it lacks.
    restored: `EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass
         AND pg_get_constraintdef(oid) LIKE '%''attempted''%'
         AND pg_get_constraintdef(oid) NOT LIKE '%initiated%' AND pg_get_constraintdef(oid) NOT LIKE '%not_transferred%')
     AND NOT EXISTS (SELECT 1 FROM public.leads WHERE transfer_outcome IN ('initiated', 'not_transferred'))`,
  },
};

// Failed-transfer fallback (docs/handoff-enquiries.md): the once-only notification key and the
// 'rejected' outcome. Additive: the old Worker never writes dedupe_key, and the widened outcome
// list is a superset. A new Worker before it only queues no follow-up (and promises none).
const NOTIF_KEY_IDX = "notifications_org_dedupe_key_uidx";
const leadsOutcome = `pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'leads_transfer_outcome_check' AND conrelid = 'public.leads'::regclass))`;
GATES[20261217090000] = {
  name: "handoff_transfer_fallback",
  previous: "20261216090000",
  rollback: "docs/production-rollback-20261217090000-handoff-transfer-fallback.sql",
  extraTables: [...SETUP_TABLES, "leads", "notifications"],
  outboundPrecondition: false,
  approval: true,
  approvalNote: " BEFORE THE NEW WORKER SERVES TRAFFIC",
  absent: `${noCols("notifications", ["dedupe_key"])}
     AND to_regclass('public.${NOTIF_KEY_IDX}') IS NULL
     AND ${leadsOutcome} NOT LIKE '%rejected%'`,
  present: `${cols("notifications", ["dedupe_key"])} = 'dedupe_key:text:YES:-'
     AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notifications_dedupe_key_check' AND conrelid = 'public.notifications'::regclass AND convalidated)
     AND ${idxDef(NOTIF_KEY_IDX)} = 'CREATE UNIQUE INDEX ${NOTIF_KEY_IDX} ON public.notifications USING btree (organization_id, dedupe_key) WHERE (dedupe_key IS NOT NULL)'
     AND ${leadsOutcome} LIKE '%''rejected''%'
     AND ${leadsOutcome} LIKE '%''not_transferred''%'`,
  newColumns: { notifications: ["dedupe_key"] },
  // The rollback maps 'rejected' (unknown to the older list) to 'failed'; trg_leads_updated sets
  // those rows' updated_at to now(). Any other change to leads or notifications is refused.
  rollbackRemap: {
    leads: {
      transfer_outcome: `CASE WHEN x.transfer_outcome = 'rejected' THEN 'failed' ELSE x.transfer_outcome END`,
      updated_at: `CASE WHEN x.transfer_outcome = 'rejected' THEN now() ELSE x.updated_at END`,
    },
  },
  strictRollback: {
    schema: `(SELECT 'schema:' || md5(concat_ws('#',
      (SELECT string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' ORDER BY table_name, column_name)
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('leads', 'notifications')
          AND NOT (table_name = 'notifications' AND column_name = 'dedupe_key')),
      (SELECT string_agg(conrelid::regclass::text || '.' || conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text, conname)
         FROM pg_constraint WHERE conrelid IN ('public.leads'::regclass, 'public.notifications'::regclass)
          AND conname NOT IN ('leads_transfer_outcome_check', 'notifications_dedupe_key_check')
          AND contype <> 'n'),  -- PostgreSQL 18 NOT NULL entries; nullability is in the column list above
      (SELECT string_agg(pg_get_indexdef(indexrelid), ',' ORDER BY pg_get_indexdef(indexrelid))
         FROM pg_index WHERE indrelid IN ('public.leads'::regclass, 'public.notifications'::regclass)
          AND indexrelid::regclass::text <> '${NOTIF_KEY_IDX}'),
      (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || coalesce(qual, '') || ':' || coalesce(with_check, ''), ',' ORDER BY tablename, policyname)
         FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('leads', 'notifications')),
      (SELECT string_agg(tgrelid::regclass::text || ':' || tgname || ':' || pg_get_triggerdef(oid), ',' ORDER BY tgrelid::regclass::text, tgname)
         FROM pg_trigger WHERE tgrelid IN ('public.leads'::regclass, 'public.notifications'::regclass) AND NOT tgisinternal),
      (SELECT string_agg(oid::regclass::text || ':' || coalesce(relacl::text, '') || ':' || relrowsecurity, ',' ORDER BY oid::regclass::text)
         FROM pg_class WHERE oid IN ('public.leads'::regclass, 'public.notifications'::regclass)))))`,
    drops: `json_build_object(
      'leads_remapped', (SELECT count(*) FROM public.leads WHERE transfer_outcome = 'rejected'),
      'notifications_with_key', (SELECT count(*) FROM public.notifications WHERE dedupe_key IS NOT NULL))::text`,
    restored: `${leadsOutcome} NOT LIKE '%rejected%'
     AND ${leadsOutcome} LIKE '%''not_transferred''%'
     AND NOT EXISTS (SELECT 1 FROM public.leads WHERE transfer_outcome = 'rejected')`,
  },
};

const VERSION = process.argv[2];
const gate = GATES[VERSION];
if (!gate) throw new Error(`no gate described for ${VERSION}`);
const MIGRATION_PATH = `supabase/migrations/${VERSION}_${gate.name}.sql`;
const read = (p) => readFileSync(join(root, p), "utf8");
const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
const migration = read(MIGRATION_PATH);
const rollback = read(gate.rollback);

const TAG = "$gate_outbound_mig$";
const P = `GATE_${VERSION}`;
if (migration.includes(TAG)) throw new Error("dollar tag collides with the migration text");
if (/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(migration))
  throw new Error("the migration must not control the transaction");
const rollbackSql = rollback
  .split("\n")
  .filter((l) => !/^\s*(BEGIN|COMMIT);\s*$/.test(l))
  .join("\n");

// Rows the migration must not change. Columns it adds are left out of the fingerprint.
const TABLES = [
  "campaigns",
  "campaign_contacts",
  "campaign_uploads",
  "contacts",
  "phone_numbers",
  "agent_configs",
  "platform_settings",
  "call_logs",
  "wallet_transactions",
  "webhook_events",
];
const ALL_TABLES = [...TABLES, ...(gate.extraTables ?? [])];
const fp = (t) => {
  const drop = (gate.newColumns[t] ?? []).map((c) => ` - '${c}'`).join("");
  return `(SELECT '${t}:' || count(*) || ':' || coalesce(md5(string_agg((to_jsonb(x)${drop})::text, '|' ORDER BY (to_jsonb(x)${drop})::text)), '-') FROM public.${t} x)`;
};
const FINGERPRINT = ALL_TABLES.map(fp).join(" || ';' || ");
// The rollback's fingerprint: the rows with the rollback's one intended mapping applied (so before
// and after are equal only when nothing else changed), plus the schema around the migration.
// Without rollbackRemap/strictRollback it is FINGERPRINT exactly.
const rfp = (t) => {
  const remap = gate.rollbackRemap?.[t];
  if (!remap) return fp(t);
  const drop = (gate.newColumns[t] ?? []).map((c) => ` - '${c}'`).join("");
  const pairs = Object.entries(remap)
    .map(([c, e]) => `'${c}', ${e}`)
    .join(", ");
  const row = `((to_jsonb(x)${drop}) || jsonb_build_object(${pairs}))`;
  return `(SELECT '${t}:' || count(*) || ':' || coalesce(md5(string_agg(${row}::text, '|' ORDER BY ${row}::text)), '-') FROM public.${t} x)`;
};
const STRICT = gate.strictRollback;
const ROLLBACK_FINGERPRINT = [...ALL_TABLES.map(rfp), ...(STRICT ? [STRICT.schema] : [])].join(
  " || ';' || ",
);

const header = (title) => `-- ${title}
-- Target: Supabase project eorazvlmqwunmhwviocn, database "${DATABASE}",
-- PostgreSQL system identifier ${SYSTEM_ID}.
-- Generated by scripts/build-gate-outbound-package.mjs from:
--   ${MIGRATION_PATH}  ${sha256(migration)}
--   ${gate.rollback}  ${sha256(rollback)}
-- Run ONCE, as ONE request (the query channel runs it as ONE transaction; any
-- error, including every guard and check below, rolls back EVERYTHING):
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
-- No BEGIN/COMMIT on purpose.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
`;

const identityGuard = `  IF (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM '${SYSTEM_ID}' THEN
    RAISE EXCEPTION '${P}_WRONG_DATABASE: system identifier %', (SELECT system_identifier::text FROM pg_control_system());
  END IF;
  IF current_database() IS DISTINCT FROM '${DATABASE}' THEN
    RAISE EXCEPTION '${P}_WRONG_DATABASE: database %', current_database();
  END IF;`;

// Unchanged by every outbound gate: these must hold before and after. A gate for an
// additive migration that has nothing to do with outbound calling (outboundPrecondition:
// false) does not require the outbound state to be in any particular shape; the data
// fingerprint (phone_numbers, platform_settings, campaigns, call_logs ...) still proves
// the migration changed no number, setting or campaign.
const SAFETY =
  gate.outboundPrecondition === false
    ? "true"
    : `(SELECT value FROM public.platform_settings WHERE key = 'outbound.calling_paused') = '{"enabled": false}'::jsonb
     AND (SELECT count(*) FROM public.phone_numbers WHERE outbound_enabled) = 0
     AND (SELECT count(*) FROM public.campaigns WHERE status IN ('running', 'scheduled', 'queued')) = 0
     AND (SELECT value -> 'enabled' FROM public.platform_settings WHERE key = 'billing.payment_required') = 'false'::jsonb`;

const safetyIf = (msg) =>
  gate.outboundPrecondition === false
    ? ""
    : `  IF NOT (${SAFETY}) THEN
    RAISE EXCEPTION '${P}_${msg}';
  END IF;
`;

// The operator edits the empty value to the exact phrase. The transaction check also stops a
// client that runs statements one by one (SET LOCAL would not hold there).
const approvalLine = (phrase) =>
  gate.approval
    ? `
-- OPERATOR APPROVAL. To run this script, replace the empty value on the next line with exactly:
--   ${phrase}
SELECT set_config('gate_outbound.operator_approval', '', true);
`
    : "";
const approvalGuard = (phrase) =>
  gate.approval
    ? `  IF current_setting('lock_timeout') IS DISTINCT FROM '5s' THEN
    RAISE EXCEPTION '${P}_NOT_ONE_TRANSACTION: run the whole file as one request';
  END IF;
  IF current_setting('gate_outbound.operator_approval', true) IS DISTINCT FROM '${phrase}' THEN
    RAISE EXCEPTION '${P}_NOT_APPROVED: the operator approval line is empty or wrong';
  END IF;
`
    : "";
const APPLY_PHRASE = `APPLY ${VERSION}${gate.approvalNote ?? ""}`;
const UNDO_PHRASE = `ROLL BACK ${VERSION}`;

const execute = `${header(`Outbound gate: execution script for migration ${VERSION} (${gate.name}).`)}${approvalLine(APPLY_PHRASE)}
-- ===== Guard: abort before any change unless this is the expected database in the expected state =====
DO $guard$
BEGIN
${identityGuard}
${approvalGuard(APPLY_PHRASE)}  IF (SELECT max(version) FROM supabase_migrations.schema_migrations) IS DISTINCT FROM '${gate.previous}' THEN
    RAISE EXCEPTION '${P}_UNEXPECTED_HISTORY: latest is %', (SELECT max(version) FROM supabase_migrations.schema_migrations);
  END IF;
  IF NOT (${gate.absent}) THEN
    RAISE EXCEPTION '${P}_OBJECTS_ALREADY_EXIST';
  END IF;
${safetyIf("PRECONDITION: outbound safety state differs from the audit (stop, number, campaign or payment setting)")}  PERFORM set_config('gate_outbound.data_before', md5(${FINGERPRINT}), true);
END
$guard$;

-- ===== The migration, byte for byte (${MIGRATION_PATH}) =====
${migration}
-- ===== History =====
INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
VALUES ('${VERSION}', '${gate.name}', ARRAY[${TAG}${migration}${TAG}]);

-- ===== Check, inside the same transaction: any failure rolls everything back =====
DO $check$
BEGIN
  IF NOT (${gate.present}) THEN
    RAISE EXCEPTION '${P}_CHECK: the migration objects are not as expected';
  END IF;
  IF (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}') IS DISTINCT FROM '${md5(migration)}' THEN
    RAISE EXCEPTION '${P}_CHECK: recorded migration text differs';
  END IF;
  IF md5(${FINGERPRINT}) IS DISTINCT FROM current_setting('gate_outbound.data_before', true) THEN
    RAISE EXCEPTION '${P}_CHECK: existing data changed';
  END IF;
${safetyIf("CHECK: outbound safety state changed")}END
$check$;

SELECT json_build_object(
  'applied', '${VERSION}',
  'system_identifier', (SELECT system_identifier::text FROM pg_control_system()),
  'database', current_database(),
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', (${gate.present}),
  'existing_data_unchanged', md5(${FINGERPRINT}) = current_setting('gate_outbound.data_before', true),
  'lock_timeout', current_setting('lock_timeout'),
  'statement_timeout', current_setting('statement_timeout')
) AS gate_outbound_result;
`;

const rollbackScript = `${header(`Outbound gate: rollback script for migration ${VERSION} (${gate.name}).`)}
-- Runs the reviewed rollback and removes the history row. Roll back in
-- reverse order only (the latest applied migration first).${approvalLine(UNDO_PHRASE)}
DO $guard$
BEGIN
${identityGuard}
${approvalGuard(UNDO_PHRASE)}  IF (SELECT max(version) FROM supabase_migrations.schema_migrations) IS DISTINCT FROM '${VERSION}' THEN
    RAISE EXCEPTION '${P}_ROLLBACK_UNEXPECTED_HISTORY: latest is %', (SELECT max(version) FROM supabase_migrations.schema_migrations);
  END IF;
${
  STRICT
    ? `  IF (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}') IS DISTINCT FROM '${md5(migration)}' THEN
    RAISE EXCEPTION '${P}_ROLLBACK_UNEXPECTED_HISTORY: recorded migration text differs';
  END IF;
  IF NOT (${gate.present}) THEN
    RAISE EXCEPTION '${P}_ROLLBACK_UNEXPECTED_SCHEMA: the migration objects are not as the migration left them';
  END IF;
  RAISE NOTICE '${P}_ROLLBACK_DROPS: %', ${STRICT.drops};
`
    : ""
}  PERFORM set_config('gate_outbound.data_before', md5(${ROLLBACK_FINGERPRINT}), true);
END
$guard$;

-- ===== The reviewed rollback statements (${gate.rollback}, without BEGIN/COMMIT) =====
${rollbackSql}
DELETE FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}';

DO $check$
BEGIN
  IF NOT (${gate.absent}) THEN
    RAISE EXCEPTION '${P}_ROLLBACK_CHECK: an object remains';
  END IF;
  IF (SELECT max(version) FROM supabase_migrations.schema_migrations) IS DISTINCT FROM '${gate.previous}' THEN
    RAISE EXCEPTION '${P}_ROLLBACK_CHECK: history is not back to ${gate.previous}';
  END IF;
${
  STRICT
    ? `  IF NOT (${STRICT.restored}) THEN
    RAISE EXCEPTION '${P}_ROLLBACK_CHECK: the previous outcome check is not restored';
  END IF;
`
    : ""
}  IF md5(${ROLLBACK_FINGERPRINT}) IS DISTINCT FROM current_setting('gate_outbound.data_before', true) THEN
    RAISE EXCEPTION '${P}_ROLLBACK_CHECK: existing data changed';
  END IF;
END
$check$;

SELECT json_build_object(
  'rolled_back', '${VERSION}',
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_absent', (${gate.absent}),${
    STRICT
      ? `
  'previous_schema_restored', (${STRICT.restored}),`
      : ""
  }
  'existing_data_unchanged', md5(${ROLLBACK_FINGERPRINT}) = current_setting('gate_outbound.data_before', true)
) AS gate_outbound_rollback_result;
`;

const verify = `-- Outbound gate: post-migration verification for ${VERSION} (${gate.name}).
-- READ ONLY: a read-only transaction that rolls back. Safe to run any time.
--   npx -y supabase@2.120.0 db query --linked --project-ref eorazvlmqwunmhwviocn -f <this file>
begin transaction read only;
SELECT json_build_object(
  'all_pass', (SELECT system_identifier::text FROM pg_control_system()) = '${SYSTEM_ID}'
    AND (SELECT max(version) FROM supabase_migrations.schema_migrations) = '${VERSION}'
    AND (SELECT md5(statements[1]) FROM supabase_migrations.schema_migrations WHERE version = '${VERSION}') = '${md5(migration)}'
    AND (${gate.present})${gate.outboundPrecondition === false ? "" : `\n    AND (${SAFETY})`},
  'latest_migration', (SELECT max(version) FROM supabase_migrations.schema_migrations),
  'objects_present', (${gate.present}),
${gate.outboundPrecondition === false ? "" : `  'outbound_safety_unchanged', (${SAFETY}),\n`}  'transaction_read_only', current_setting('transaction_read_only')
) AS gate_outbound_verify;
rollback;
`;

writeFileSync(join(OUT, `gate-outbound-execute-${VERSION}.sql`), execute);
writeFileSync(join(OUT, `gate-outbound-rollback-${VERSION}.sql`), rollbackScript);
writeFileSync(join(OUT, `gate-outbound-verify-${VERSION}.sql`), verify);
console.log(
  JSON.stringify({
    version: VERSION,
    systemId: SYSTEM_ID,
    migrationSha256: sha256(migration),
    rollbackSha256: sha256(rollback),
    recordedMd5: md5(migration),
  }),
);
