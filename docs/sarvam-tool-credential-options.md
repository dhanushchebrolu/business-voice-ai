# Sarvam tool credentials: the one manual step left

**Status (2026-12-03):** the agent builder runs unattended up to `waiting_for_console_credentials`.
This was verified live against the real Sarvam workspace on the demo agent. The remaining step:
a person opens the agent in the Sarvam console and selects the customer's credential on each of
its six ClickAI tools. That takes about a minute per customer.

## Why it is manual

Sarvam's MCP server refuses `auth` on a tool ("This server sends a stored credential to no URL").
The builder can create the secret (`configure_secret`) and the tools, but only the console can
attach one to the other. This is a deliberate Sarvam control. We do not work around it:
no browser automation, and no token copied into a plain header.

## Request to Sarvam support (draft: the owner sends it)

> Subject: Allow-list app.clickai.in for tool credentials via the Voice Agents MCP server
>
> Hello Sarvam team,
>
> We (ClickAI, workspace `01a04bbb-79a6-7b8c-aac4-969f309b9afb`) create one voice agent per
> customer through the Voice Agents MCP server. Each agent has six HTTP tools that call
> `https://app.clickai.in/api/public/sarvam/agent/...` with a bearer token kept as a workspace
> secret, one per agent.
>
> The MCP server refuses `auth` on `configure_app_tool` / `create_api_tool`, so a person has to
> select the secret on each tool in the console for every new customer. Could you allow-list
> the host `app.clickai.in` for our workspace, so that a tool may reference a workspace secret
> by id when its URL is on that host? We only need bearer auth with an existing secret id. We
> never need the MCP server to return a secret value.
>
> If allow-listing is not possible, is there another supported way to attach a secret to a tool
> without the console (an API, or secrets scoped to an integration)?
>
> Thank you.

## Alternatives considered

| Option                                                                       | Secure?                                                                                    | Verdict                                                                                                           |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Sarvam allow-lists `app.clickai.in`                                          | Yes: the secret stays in Sarvam's store                                                    | **Preferred.** Needs Sarvam.                                                                                      |
| Token in a static `Authorization` header on the tool                         | No: plain text in the agent config, readable by every workspace member and any MCP client  | Rejected.                                                                                                         |
| No token; ClickAI verifies `interaction_id` with Sarvam before acting        | Yes, if Sarvam exposes an interaction lookup ClickAI can call within the tool's time limit | Worth asking Sarvam. Needs a REST endpoint we have not confirmed. Adds a Sarvam round trip to every tool call.    |
| A per-workspace integration (`configure_integration`) holding the credential | Depends on whether its binding carries auth to webhook tools                               | Open question for Sarvam, in the same email.                                                                      |
| Keep the console step                                                        | Yes                                                                                        | Current state: one person, about a minute per customer. The builder names the exact tools and the secret to pick. |

Until Sarvam answers, the console step stays. The builder resumes automatically on its next
pass after the credential is selected (no further admin action).
