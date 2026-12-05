/**
 * What a customer's Sarvam agent needs after it is cloned from the ClickAI
 * master: Sarvam clones copy an agent's config (prompt, variables, intro,
 * voice, languages) but NOT its tools, so the six ClickAI tools are created
 * again on every customer agent, from the definitions below.
 *
 * The definitions are the ones stored on the committed master (agent
 * ClickAI-Mas-002f42d7-604f, version 2), in the exact shape Sarvam's
 * configure_app_tool accepts: typed system_variable bindings for the call's
 * Interaction ID and caller (User Identifier), per-tool timeouts, failure
 * messages and reply templates. They deliberately carry NO authentication:
 * this MCP refuses auth on tools, so the credential is selected in the Sarvam
 * console (an explicit provisioning checkpoint, see operator-bridge.server.ts).
 * No customer data, no secrets, nothing copied from any customer's agent.
 *
 * Pure module: no I/O and no @/ imports.
 */

/** The master the customers are cloned from: always a COMMITTED version, never the draft. */
export const DEFAULT_MASTER_AGENT_APP_ID = "ClickAI-Mas-002f42d7-604f";
export const DEFAULT_MASTER_AGENT_VERSION = 2;
/**
 * SHA-256 of the instructions committed on that version. When the prompt code changes, this
 * stays until a new master version is committed in Sarvam and recorded here.
 */
export const DEFAULT_MASTER_PROMPT_SHA256 =
  "e7f595c093f0494e52dcad3ee74bf6060694f36f3ac56aa715f4b12f0370d481";

export const CLICKAI_TOOL_NAMES = [
  "clickai_business_context",
  "get_business_info",
  "check_availability",
  "book_appointment",
  "request_callback",
  "save_enquiry",
  "record_call_outcome",
] as const;
export type ClickAiToolName = (typeof CLICKAI_TOOL_NAMES)[number];

/** Agent variable save_enquiry fills with the team number; call_transfer dials it. */
export const HANDOFF_TRANSFER_VARIABLE = "handoff_transfer_number";

/**
 * The platform call transfer on a customer's agent with human transfer on: blind, to the number
 * save_enquiry put in HANDOFF_TRANSFER_VARIABLE at the moment of the handoff, so a changed team
 * number takes effect on the next call without rebuilding the agent.
 */
export const CALL_TRANSFER_CONFIG = {
  type: "blind",
  destination: {
    type: "dynamic",
    value: { type: "dynamic", value: HANDOFF_TRANSFER_VARIABLE },
  },
} as const;

/**
 * What every save_enquiry reply that does not start a transfer writes into
 * HANDOFF_TRANSFER_VARIABLE, so a team number saved by an earlier attempt on the call cannot be
 * dialled again. Not empty: Sarvam documents no clearing by "" or by an omitted field, only that
 * a reply field is saved into the variable, which is how the number gets there. No digits and no
 * "sip:" scheme, so it is never an E.164 or SIP destination: a transfer to it can only fail.
 */
export const HANDOFF_NO_DESTINATION = "none";

/** The agent variable it needs, created on the customer's agent when the master lacks it. */
export const HANDOFF_VARIABLE_DEFINITION = {
  name: HANDOFF_TRANSFER_VARIABLE,
  value: "",
  description: "The business team's number for this call's human transfer, set by ClickAI",
  is_agent_updatable: false,
  needs_initial_value: false,
  update_post_interaction: false,
  type: "string",
} as const;

/**
 * Agent variable save_enquiry fills with the call's transfer attempt count, sent back on every
 * save_enquiry: a transfer starts (or a failure is recorded) only when it matches the lead's
 * count, so a delayed duplicate of an earlier request never starts another transfer.
 */
export const HANDOFF_ATTEMPT_VARIABLE = "handoff_transfer_attempt";

/** Every ClickAI handoff variable, created on the customer's agent when the master lacks them. */
export const HANDOFF_VARIABLE_DEFINITIONS = [
  HANDOFF_VARIABLE_DEFINITION,
  {
    name: HANDOFF_ATTEMPT_VARIABLE,
    value: "", // read as 0 (parseTransferAttempt)
    description: "How many transfers ClickAI started on this call, set by ClickAI",
    is_agent_updatable: false,
    needs_initial_value: false,
    update_post_interaction: false,
    type: "string",
  },
] as const;

export type ToolType = "webhook" | "webhook_on_start" | "webhook_on_end";

const INTERACTION = {
  name: "interaction_id",
  type: "system_variable",
  value: { variable_name: "interaction_id" },
} as const;
const CALLER = (name: string) =>
  ({ name, type: "system_variable", value: { variable_name: "user_identifier" } }) as const;
const AGENT_VAR = (name: string, variable: string) =>
  ({ name, type: "agent_variable", value: { variable_name: variable } }) as const;
const LLM = (name: string, description: string, required: boolean) =>
  ({
    enum: [] as string[],
    name,
    type: "llm_prompt",
    required,
    param_type: "Text",
    description,
    isInputProperty: true,
  }) as const;
const REQUIRE_SERVICE = {
  name: "require_service",
  type: "static",
  value: "true",
  vtype: "Boolean",
} as const;

export const CONTEXT_VARIABLES = [
  "context_status",
  "missing",
  "guidance",
  "business_name",
  "greeting",
  "business_type",
  "business_description",
  "business_address",
  "business_phone",
  "business_email",
  "business_website",
  "business_timezone",
  "business_date",
  "business_time",
  "hours_today",
  "opening_hours",
  "services_and_prices",
  "staff",
  "faqs",
  "policies",
  "knowledge",
] as const;
const save = (names: readonly string[]) =>
  names.map((n) => ({ response_path: n, variable_name: n }));

const SERVICE_LIST =
  "{% for s in result.error.options %}{{ s }}{% if not loop.last %}, {% endif %}{% endfor %}";

const CHECK_AVAILABILITY_TEMPLATE =
  "{% if ok and result.success %}{% if requested_time %}{% if requested_time.available %}{{ requested_time.time }} IS FREE. {% else %}{{ requested_time.time }} IS NOT FREE.{% if requested_time.alternatives %} Nearest open times: {% for s in requested_time.alternatives %}{{ s }}{% if not loop.last %}, {% endif %}{% endfor %}.{% endif %} Tell them that time is not free and offer the nearest times. {% endif %}{% endif %}{% if result.data.slots %}All open {{ duration_minutes }}-minute start times on that date{% if service %} for {{ service.name }}{% endif %} (local time, {{ timezone }}): {% for s in result.data.slots %}{{ s.start_local }}{% if not loop.last %}, {% endif %}{% endfor %}. Offer only these exact times. To book, send the chosen time exactly as shown (HH:mm).{% else %}There are no open slots on that date. Do not offer any time on that date; ask whether another date suits them.{% endif %}" +
  `{% elif result and result.error and result.error.code == "SERVICE_NOT_OFFERED" %}SERVICE NOT OFFERED: "{{ result.error.requested }}" is not a service of this business. Do not check times or book it. Say politely that it is not offered and name the services that are: ${SERVICE_LIST}. Never pick a different service for them.` +
  `{% elif result and result.error and result.error.code == "SERVICE_AMBIGUOUS" %}SERVICE UNCLEAR: "{{ result.error.requested }}" matches more than one service. Ask which one they want: ${SERVICE_LIST}.` +
  `{% elif result and result.error and result.error.code == "SERVICE_REQUIRED" %}SERVICE NEEDED: ask which service they want: ${SERVICE_LIST}.` +
  "{% else %}Availability could not be checked right now. Do not offer or guess any time. Say so, and offer to have the team call them back (request_callback).{% endif %}";

const BOOK_APPOINTMENT_TEMPLATE =
  '{% if ok and result.success and result.bookingOutcome == "confirmed" %}CONFIRMED: ClickAI has booked {% if service %}{{ service.name }} {% endif %}for the date and time you sent. Tell them it is booked, with the day, date and time.' +
  '{% elif ok and result.success and result.bookingOutcome == "saved_calendar_sync_failed" %}SAVED, NOT CONFIRMED: ClickAI saved the request but the appointment is not confirmed. Say exactly that: the business has the request and will confirm it. Do not say it is booked.' +
  "{% elif ok and result.success %}PENDING, NOT CONFIRMED: the booking is not confirmed yet. Say it is not confirmed yet; do not say it is booked." +
  '{% elif result and result.error and result.error.code == "SLOT_NO_LONGER_AVAILABLE" %}NOT BOOKED: that time was just taken. Do not say it is booked. Call check_availability again for that date and offer only times it returns.' +
  '{% elif result and result.error and result.error.code == "SLOT_OUTSIDE_SCHEDULE" %}NOT BOOKED: that time is outside the schedule. Offer only times check_availability returns.' +
  `{% elif result and result.error and result.error.code == "SERVICE_NOT_OFFERED" %}SERVICE NOT OFFERED: "{{ result.error.requested }}" is not a service of this business. Do not check times or book it. Say politely that it is not offered and name the services that are: ${SERVICE_LIST}. Never pick a different service for them.` +
  `{% elif result and result.error and result.error.code == "SERVICE_AMBIGUOUS" %}SERVICE UNCLEAR: "{{ result.error.requested }}" matches more than one service. Ask which one they want: ${SERVICE_LIST}.` +
  `{% elif result and result.error and result.error.code == "SERVICE_REQUIRED" %}SERVICE NEEDED: ask which service they want: ${SERVICE_LIST}.` +
  '{% elif result and result.error and result.error.code == "CUSTOMER_NAME_REQUIRED" %}NOT BOOKED YET: their name is needed. Ask for their name, then book again.' +
  '{% elif result and result.error and result.error.code == "TEST_CALL_NOT_SAVED" %}NOT BOOKED (test call): {{ result.error.message }}. Say this was a test and nothing was booked.' +
  "{% else %}NOT BOOKED{% if result and result.error and result.error.message %} ({{ result.error.message }}){% endif %}. Nothing was booked and nothing was saved. Say the appointment could not be booked. Do not say it is booked, saved or that anyone will call. Offer to have the team call them back; only if they agree, use request_callback.{% endif %}";

const SERVICE_NAME_DESCRIPTION =
  "The service exactly as it is named in services_and_prices. Translate the caller's words in any language to that configured name. Leave empty if the caller has not chosen a service; never invent or substitute one.";

/** Which customer capability switches a tool on (the tool is still created, then disabled when off). */
export type ToolEnabledBy = "always" | "booking" | "callback";

export interface ToolDefinition {
  /** One of the six inbound tools, or a tool of the outbound template. */
  name: string;
  /** configure_app_tool.tool_type */
  toolType: ToolType;
  lifecycle: "on_start" | "run" | "on_end";
  enabledBy: ToolEnabledBy;
  description: string;
  /** configure_app_tool.connector_config: no `auth` key, on purpose. */
  connectorConfig: Record<string, unknown>;
}

/** The fixed value every tool of one customer's agent sends, checked against its credential. */
export const agentRef = (role: "inbound" | "outbound", agentConfigId: string) =>
  `${role}:${agentConfigId}`;

/**
 * What the agent says after save_enquiry, decided by ClickAI's reply, never by the model: the
 * fixed lines of the universal handoff (docs/handoff-enquiries.md). English; the platform speaks
 * them in the caller's language.
 */
export const HANDOFF_LINES = {
  ask: "Would you like me to connect you with a member of our team?",
  unable:
    "I'm unable to connect you right now, but I've saved your enquiry. My team will get back to you.",
  // The caller said no to the team: nothing is promised and no callback task is made.
  declined: "No problem. I've saved your enquiry for the team.",
  // Said before a blind transfer, because after it the agent is off the call: if the team is busy
  // or does not answer, this is the last thing the caller heard from us.
  connecting:
    "I've saved your enquiry. I'm connecting you to a member of our team now. If nobody is free to take the call, my team will get back to you.",
  savedOnly: "I've saved your enquiry for the team.",
} as const;

/**
 * "Get back to you" only when the reply says followup_queued (the team was notified,
 * handoff-followup.server.ts); "saved" only when saved.
 */
export const SAVE_ENQUIRY_TEMPLATE =
  `{% if ok and transfer == "start" %}CONNECT NOW: {% if saved and followup_queued %}say exactly: ${HANDOFF_LINES.connecting}{% else %}say only that you are connecting them to a member of the team. Do not say the enquiry is saved or that anyone will get back to them{% endif %}. Then call tool:call_transfer. If the transfer fails or the call comes back to you, call tool:save_enquiry again with consent accepted and transfer_status failed.` +
  `{% elif ok and saved and consent == "declined" %}SAVED, DECLINED: say exactly: ${HANDOFF_LINES.declined} Do not say anyone will call them or get back to them. If they ask to be called back, follow "Callback request" if you have it; otherwise give the business phone number from the business facts.` +
  `{% elif ok and saved and followup_queued and transfer_outcome == "failed" %}SAVED, TRANSFER FAILED: say exactly: ${HANDOFF_LINES.unable}` +
  `{% elif ok and saved and followup_queued %}SAVED, NOT CONNECTED: say exactly: ${HANDOFF_LINES.unable}` +
  `{% elif ok and saved %}SAVED, NO FOLLOW-UP: say exactly: ${HANDOFF_LINES.savedOnly} Do not say anyone will get back to them. Give the business phone number from the business facts.` +
  "{% else %}NOT SAVED: the enquiry could not be saved. Do not say it is saved or that anyone will get back to them. Apologise and give the business phone number from the business facts.{% endif %}";

/**
 * `transfer`: this customer's agent is built with the platform call transfer (human transfer on
 * and a team number set), so save_enquiry may tell it to start one.
 */
export function clickAiToolDefinitions(
  baseUrl: string,
  ref?: string,
  options: { transfer?: boolean } = {},
): ToolDefinition[] {
  const root = `${baseUrl.replace(/\/+$/, "")}/api/public/sarvam/agent`;
  const tools: ToolDefinition[] = [
    {
      name: "clickai_business_context",
      toolType: "webhook_on_start",
      lifecycle: "on_start",
      enabledBy: "always",
      description:
        "Loads the business's latest profile, opening hours, services, prices, staff and FAQs from ClickAI before the agent speaks.",
      connectorConfig: {
        url: `${root}/context`,
        method: "POST",
        lifecycle: "on_start",
        body: [INTERACTION, CALLER("caller_number")],
        timeout_seconds: 10,
        save_to_variables: save(CONTEXT_VARIABLES),
      },
    },
    {
      name: "get_business_info",
      toolType: "webhook",
      lifecycle: "run",
      enabledBy: "always",
      description:
        "Re-reads this business's latest information from ClickAI during the call: opening hours, services and prices, staff, address, FAQs and policies. Use it whenever the caller asks about these and the answer is not already known.",
      connectorConfig: {
        url: `${root}/tools/get_business_info`,
        method: "POST",
        lifecycle: "run",
        body: [INTERACTION],
        on_failure:
          "I'm not able to check that right now. I'll have the team confirm and call you back.",
        timeout_seconds: 10,
        resp_template:
          "ClickAI business information. Status: {{context_status}}. {{guidance}} Not configured: {{missing}}. Hours today: {{hours_today}}. Opening hours: {{opening_hours}}. Services and prices: {{services_and_prices}}. Staff: {{staff}}. Address: {{business_address}}. Phone: {{business_phone}}. FAQs: {{faqs}}. Policies: {{policies}}.",
        save_to_variables: save(CONTEXT_VARIABLES.filter((v) => v !== "greeting")),
      },
    },
    {
      name: "check_availability",
      toolType: "webhook",
      lifecycle: "run",
      enabledBy: "booking",
      description:
        "Checks real appointment availability in ClickAI for one configured service. Send the caller's preferred time when they gave one; the reply says whether it is free. Never offer a time this did not return.",
      connectorConfig: {
        url: `${root}/tools/check_availability`,
        method: "POST",
        lifecycle: "run",
        body: [
          INTERACTION,
          LLM(
            "date",
            "The appointment date the caller wants, exactly in YYYY-MM-DD format. Resolve words like today or tomorrow using business_date. Never guess a date the caller did not ask for.",
            true,
          ),
          LLM("service_name", SERVICE_NAME_DESCRIPTION, false),
          LLM(
            "time",
            "The time the caller asked for, as 24-hour HH:mm in the business's local time. Leave empty if they gave no time.",
            false,
          ),
          REQUIRE_SERVICE,
        ],
        on_failure: "I can't check availability right now, so I won't suggest a time.",
        timeout_seconds: 10,
        resp_template: CHECK_AVAILABILITY_TEMPLATE,
      },
    },
    {
      name: "book_appointment",
      toolType: "webhook",
      lifecycle: "run",
      enabledBy: "booking",
      description:
        "Books the appointment in ClickAI. Call it only after the caller confirmed the service, date and a time check_availability returned. Only say the appointment is booked when this tool replies CONFIRMED.",
      connectorConfig: {
        url: `${root}/tools/book_appointment`,
        method: "POST",
        lifecycle: "run",
        body: [
          INTERACTION,
          LLM(
            "date",
            "The appointment date the caller confirmed, exactly in YYYY-MM-DD format. Use the same date you passed to check_availability.",
            true,
          ),
          LLM(
            "time",
            "The start time the caller chose, exactly as check_availability returned it: 24-hour HH:mm in the business's local time. Never send a time that check_availability did not return.",
            true,
          ),
          LLM("service_name", SERVICE_NAME_DESCRIPTION, false),
          LLM(
            "customer_name",
            "The caller's name exactly as they said it. Leave empty if they did not give a name; never invent one.",
            false,
          ),
          CALLER("customer_phone"),
          REQUIRE_SERVICE,
          AGENT_VAR("clickai_call_id", "clickai_call_id"),
        ],
        on_failure: "I couldn't complete the booking just now, so it is not booked.",
        timeout_seconds: 20,
        resp_template: BOOK_APPOINTMENT_TEMPLATE,
      },
    },
    {
      name: "request_callback",
      toolType: "webhook",
      lifecycle: "run",
      enabledBy: "callback",
      description:
        "Saves a callback request for the business team in ClickAI. Use it only after the caller agreed to be called back. Only promise a callback when it replies RECORDED.",
      connectorConfig: {
        url: `${root}/tools/request_callback`,
        method: "POST",
        lifecycle: "run",
        body: [
          INTERACTION,
          CALLER("caller_number"),
          LLM(
            "customer_name",
            "The caller's name exactly as they said it; empty if not given.",
            false,
          ),
          LLM("reason", "In a few English words, what the team should call back about.", true),
          AGENT_VAR("clickai_call_id", "clickai_call_id"),
        ],
        on_failure: "I couldn't record the callback request just now.",
        timeout_seconds: 10,
        resp_template:
          "{% if ok and recorded %}RECORDED: the callback request is saved. You may tell the caller the team will call them back (no time promised).{% else %}NOT RECORDED: the callback request could not be saved. Do not say anyone will call. Apologise and give the business phone number from the business facts so they can call.{% endif %}",
      },
    },
    {
      name: "save_enquiry",
      toolType: "webhook",
      lifecycle: "run",
      enabledBy: "always",
      description:
        "Saves a question the agent could not answer for the business team in ClickAI, with whether the caller wants to be connected to the team. Call it right after the caller answers the connect question, before saying anything else. The reply says exactly what to say and whether to transfer.",
      connectorConfig: {
        url: `${root}/tools/save_enquiry`,
        method: "POST",
        lifecycle: "run",
        body: [
          INTERACTION,
          CALLER("caller_number"),
          LLM(
            "question",
            "The caller's question that could not be answered, in their own words translated to English. Required.",
            true,
          ),
          LLM(
            "reason",
            "In a few English words, why it could not be answered, for example: not in the business information, needs a staff decision, caller asked for a person.",
            true,
          ),
          {
            enum: ["accepted", "declined"],
            name: "consent",
            type: "llm_prompt",
            required: true,
            param_type: "One of a list",
            description:
              "accepted if the caller said yes to being connected with a member of the team, declined if they said no.",
            isInputProperty: true,
          },
          LLM(
            "customer_name",
            "The caller's name exactly as they said it; empty if not given. Never invent one.",
            false,
          ),
          LLM(
            "transfer_status",
            "Only 'failed' when you call this again because tool:call_transfer failed or the call came back to you; otherwise empty.",
            false,
          ),
          { name: "transfer_ready", type: "static", value: options.transfer ? "true" : "false" },
          AGENT_VAR("transfer_attempt", HANDOFF_ATTEMPT_VARIABLE),
        ],
        on_failure:
          "I couldn't save your enquiry just now. Please call the business directly on the number I can give you.",
        timeout_seconds: 10,
        resp_template: SAVE_ENQUIRY_TEMPLATE,
        save_to_variables: [
          { response_path: "transfer_number", variable_name: HANDOFF_TRANSFER_VARIABLE },
          { response_path: "transfer_attempt", variable_name: HANDOFF_ATTEMPT_VARIABLE },
        ],
      },
    },
    {
      name: "record_call_outcome",
      toolType: "webhook_on_end",
      lifecycle: "on_end",
      enabledBy: "always",
      description:
        "Records the call's outcome in ClickAI when the call ends (once per call) and saves a lead when the caller left details. Never saves a lead for a caller who opted out.",
      connectorConfig: {
        url: `${root}/tools/record_call_outcome`,
        method: "POST",
        lifecycle: "on_end",
        body: [
          INTERACTION,
          CALLER("caller_number"),
          AGENT_VAR("outcome", "call_outcome"),
          AGENT_VAR("summary", "call_summary"),
          AGENT_VAR("customer_name", "customer_name"),
          AGENT_VAR("interest", "caller_interest"),
          AGENT_VAR("requested_slot", "requested_slot"),
          AGENT_VAR("opted_out", "opted_out"),
        ],
        timeout_seconds: 10,
      },
    },
  ];
  if (!ref) return tools;
  return tools.map((t) => ({
    ...t,
    connectorConfig: {
      ...t.connectorConfig,
      body: [
        ...(t.connectorConfig["body"] as unknown[]),
        { name: "agent_ref", type: "static", value: ref },
      ],
    },
  }));
}

/** What a template tool spec carries (sarvamToolConfiguration in sarvam-agent-api.server.ts). */
export interface TemplateToolSpec {
  name: string;
  lifecycle: "on_start" | "run" | "on_end";
  url: string;
  body: Record<string, string>;
  purpose: string;
  saveIntoVariables?: string[];
  responseTemplate?: string;
}

const SYSTEM_VARIABLES: Record<string, string> = {
  "@Interaction ID": "interaction_id",
  "@User Identifier": "user_identifier",
};
const TOOL_TYPE = {
  on_start: "webhook_on_start",
  run: "webhook",
  on_end: "webhook_on_end",
} as const;
/** Tools that change something wait longer, like the inbound booking tool. */
const SLOW_TOOLS = ["book_appointment", "reschedule_appointment", "cancel_appointment"];

/**
 * Connector configs for exactly the tools of one agent template, in template order, each with
 * the agent's fixed agent_ref. "@x" is a system or agent variable, "true (constant)…" a fixed
 * value, anything else a value the model fills, described by that text.
 */
export function templateToolDefinitions(
  specs: readonly TemplateToolSpec[],
  ref: string,
): ToolDefinition[] {
  return specs.map((t) => ({
    name: t.name,
    toolType: TOOL_TYPE[t.lifecycle],
    lifecycle: t.lifecycle,
    enabledBy: "always" as const,
    description: t.purpose,
    connectorConfig: {
      url: t.url,
      method: "POST",
      lifecycle: t.lifecycle,
      body: [
        ...Object.entries(t.body).map(([name, value]) =>
          value in SYSTEM_VARIABLES
            ? { name, type: "system_variable", value: { variable_name: SYSTEM_VARIABLES[value] } }
            : value.startsWith("@")
              ? AGENT_VAR(name, value.slice(1))
              : value.startsWith("true (constant)")
                ? { ...REQUIRE_SERVICE, name }
                : LLM(name, value, !value.includes("(optional)") && name !== "service_name"),
        ),
        { name: "agent_ref", type: "static", value: ref },
      ],
      timeout_seconds: SLOW_TOOLS.includes(t.name) ? 20 : 10,
      ...(t.lifecycle === "run"
        ? { on_failure: "I couldn't do that just now, so nothing was changed." }
        : {}),
      ...(t.responseTemplate ? { resp_template: t.responseTemplate } : {}),
      ...(t.saveIntoVariables ? { save_to_variables: save(t.saveIntoVariables) } : {}),
    },
  }));
}

/**
 * Sarvam's prompt validator refuses lines that tell the agent to choose its reply
 * language (the platform's language identification does that). These are the six
 * bullets of the ClickAI prompt's Language section it rejected; the master was
 * built without them and every customer prompt must be too.
 */
const REJECTED_LANGUAGE_BULLETS = [
  /^- Reply in the language the person is speaking.*\n/m,
  /^- If they change language, change with them.*\n/m,
  /^- If they mix languages.*\n/m,
  /^- Stay in their language for follow-up.*\n/m,
  /^- If you did not understand them, ask them to repeat.*\n/m,
  /^- The opening line is fixed; after.*\n/m,
];

export function sarvamSafePrompt(prompt: string): { text: string; removed: number } {
  let text = prompt;
  let removed = 0;
  for (const re of REJECTED_LANGUAGE_BULLETS)
    if (re.test(text)) {
      text = text.replace(re, "");
      removed++;
    }
  return { text, removed };
}
