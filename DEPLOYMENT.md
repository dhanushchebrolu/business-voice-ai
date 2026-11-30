# Deploying Klyro to Cloudflare Workers

This documents how the `klyro` Worker (production: `https://klyro.aiblaze-io.workers.dev`)
is built and deployed, and — most importantly — which configuration lives where,
so a deploy never wipes dashboard-managed variables/secrets again.

> **Since 2026-11-27 automatic builds of `klyro` are disabled:** a push to `main` does not deploy.
> See `docs/production-deployment-runbook.md`, step 2, before turning them back on.

## Three places configuration can live

| Where | What goes here | Example |
|---|---|---|
| **Repo: `wrangler.json`** | Non-secret, deploy-shape config that must be identical on every deploy: Worker name, Durable Object bindings, migrations, `keep_vars`, and the *names* (never values) of required secrets. | `name`, `durable_objects`, `migrations`, `keep_vars`, `secrets.required` |
| **Build-time public vars — set locally AND in Cloudflare Workers Builds, never committed** | `VITE_*`-prefixed variables, inlined into the client bundle at `vite build` time via `import.meta.env`. Public by design (shipped to every browser) and **not** secrets — but still not committed, since each environment (your machine, a Cloudflare preview, production) may point at a different Supabase project. | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` |
| **Cloudflare Dashboard only** | Every runtime value the server reads via `process.env` at request time: the Supabase service-role key, provider API keys/webhook secrets, the admin bootstrap secret, etc. **Never committed, never put in `wrangler.json`'s `[vars]`, never printed.** | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `PLATFORM_ADMIN_BOOTSTRAP_SECRET`, `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`/`RAZORPAY_WEBHOOK_SECRET`, `SARVAM_API_KEY`/`SARVAM_ORG_ID`/`SARVAM_WORKSPACE_ID`/`SARVAM_WEBHOOK_SECRET`, `EXOTEL_SID`/`EXOTEL_API_KEY`/`EXOTEL_TOKEN`/`EXOTEL_SUBDOMAIN`/`EXOTEL_WEBHOOK_SECRET`, `MEDIA_SESSION_TOKEN_SECRET`, `TELEPHONY_WEBHOOK_BASE_URL` |

`wrangler.json` intentionally has **no `[vars]` block**. Runtime secrets/variables
are managed exclusively through the Cloudflare dashboard (or `wrangler secret put`),
never through the repo — that's what keeps real values out of git.

### Build-time public vars: where they actually need to be set

`VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` are baked into the client
bundle as literal strings the moment `vite build` runs — `vite.config.ts`'s
`validateSupabasePublicEnv` plugin fails the build immediately if either is
missing, specifically because nothing set *after* the build (a Cloudflare
Worker runtime variable, a dashboard secret, `keep_vars`) can retroactively fix
an already-built bundle. This means they must be present at **every** place a
build actually runs, independently:

- **Local `npm run build`** — read from a gitignored `.env`/`.env.local` in the
  repo root (Vite's own `loadEnv`, both files covered by `.gitignore`). Copy
  `.env.example`, fill in the two `VITE_*` values from your Supabase project's
  dashboard (Project Settings → API), never commit the filled-in file.
- **Cloudflare Workers Builds** (the CI pipeline that runs on every push, if
  configured) — runs its own fresh build on Cloudflare's infrastructure, which
  has no access to your local `.env`. These two variables must be added
  separately, in the Cloudflare dashboard, under the Workers Build project's
  own **build-time environment variables** (Workers & Pages → the `klyro`
  project → Settings → Build → Environment variables in the current
  Cloudflare dashboard layout — the exact label may move as Cloudflare updates
  their UI, but it is always a *build*-scoped setting, distinct from the
  Worker's runtime "Variables and Secrets" panel referenced in the row below).
  Leaving them unset there does not fail loudly the same way — the build
  simply throws the same `Build-time environment variable(s) missing` error
  this project's build log already reports, and no build artifact is produced
  until they're added there too.
- **Manual release from a local machine** — same as local
  `npm run build` above: you must run the build locally first (with your local
  `.env` populated) before uploading the resulting `.output/`.

See `.env.example` for the full, currently-known list of variable *names* the
server code reads (kept in sync with `src/**/*.server.ts` — it documents names
only, never values).

## The Cloudflare dashboard has two separate places for "environment variables" — this is the #1 cause of "it's configured but the build doesn't see it"

Cloudflare Workers Builds (the git-connected CI that produces this project's
deployments) exposes **two distinct settings screens** that are easy to
confuse, because both are labeled some variant of "environment variables":

1. **Settings → Variables and Secrets** — the Worker's *runtime* vars/secrets.
   These populate `process.env` inside the deployed Worker at request time.
   They do **not** exist yet while `vite build` is running (the build happens
   in a separate, earlier build container) — so `import.meta.env['VITE_...']`
   (a Vite build-time static replacement, not a runtime lookup) can never see
   a value that only lives here.
2. **Settings → Build → Environment variables (build-time)** — variables
   injected into the build container's shell environment before `npm`/`bun
   run build` executes. This is the *only* place `VITE_SUPABASE_URL` /
   `VITE_SUPABASE_PUBLISHABLE_KEY` can be set for Cloudflare Workers Builds to
   pick them up, since Vite inlines them as literal strings into the client
   bundle at build time — nothing set afterward, runtime var or dashboard
   secret, can fix an already-built bundle.

If a var is confirmed present under (1) but the build still fails/ships
`undefined`, it almost always means it was added to (1) instead of (2), or
added to (2) *after* the last build already ran (Cloudflare does not
retroactively rebuild an existing deployment when you add a build variable —
a new deployment must be triggered). `vite.config.ts`'s
`validateSupabasePublicEnv` plugin (below) exists specifically to turn that
silent mismatch into a loud, immediate build failure instead of a runtime
"Application configuration is incomplete." toast per end user.

## `vite.config.ts`'s build-time Supabase env guard

`VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are required for
`vite build` to succeed (see the section above for why). A Vite plugin in
`vite.config.ts` (`validateSupabasePublicEnv`, `command === "build"` only —
`vite dev` is unaffected) prints presence/absence of each variable (never a
value) plus the resolved `NODE_ENV`/build mode on every build, then throws
and fails the build immediately if either is missing, naming which one(s).
Check the Cloudflare Workers Build log's output for lines starting
`[build-env-diagnostic]` to see exactly what the build container's
environment actually contained for that deploy — this is the fastest way to
settle a "the dashboard shows it, but the build says missing" report without
guessing.

## Why dashboard variables used to disappear on deploy

By default, `wrangler deploy` treats the Wrangler config as the **complete**
description of the Worker's vars/bindings and replaces whatever is live with
exactly what's in the config. Since `wrangler.json` never held a `[vars]`
block (correctly — secrets don't belong in git), every deploy replaced the
live variable set with an *empty* one, deleting anything configured by hand
in the dashboard.

Cloudflare's fix for this is the top-level `keep_vars` setting: when `true`,
a deploy leaves any variable/secret that exists on the Worker but isn't
declared in the config untouched, instead of deleting it. `wrangler.json` now
sets `"keep_vars": true` at the top level (the only level it's valid at —
it cannot be scoped to a named environment).

A second, related bug was also found and fixed: `wrangler.json` had no
`name` field, so the build tool synthesized one
(`dhanushchebrolu-business-voice-ai`) instead of using the actual production
Worker name. Since the production URL is `https://klyro.aiblaze-io.workers.dev`
— and a `workers.dev` URL is always `<worker-name>.<subdomain>.workers.dev`
— the Worker's real name is `klyro`. `wrangler.json` now pins
`"name": "klyro"` explicitly so a deploy can never target an
auto-generated/mismatched Worker name.

## How the deploy config is actually produced

This project has no npm `deploy` script, which is why this file exists: to
document the pipeline that isn't otherwise version-controlled. Production
releases are manual (`docs/production-deployment-runbook.md`); Workers Builds
have been disabled since 2026-11-27.

1. `bun run build` runs `vite build`, which uses Nitro's Cloudflare preset
   (bundled inside `@lovable.dev/vite-tanstack-config`, not in this repo) to
   produce `.output/server/`.
2. As part of that build, Nitro reads the repo's own `wrangler.json` (via
   `readWranglerConfig`, walking up from the project root) and deep-merges it
   with its own build-generated fields (`main`, `assets`, `compatibility_date`,
   `compatibility_flags`, `no_bundle`, `rules`) using `defu(overrides,
   ctxConfig, userConfig, defaults)`. Nothing in Nitro's own `overrides` ever
   touches `name`, `keep_vars`, or `secrets` — so any value set for those keys
   in the repo's `wrangler.json` passes straight through unchanged. This was
   confirmed by reading `node_modules/nitro/dist/_presets.mjs` and by
   rebuilding: `.output/server/wrangler.json` now shows `"name": "klyro"`,
   `"keep_vars": true`, and `"secrets": { "required": [...] }` verbatim.
3. The merged result is written to `.output/server/wrangler.json`, and
   `.wrangler/deploy/config.json` is written pointing at it
   (`{"configPath":"../../.output/server/wrangler.json"}`).
4. `npx wrangler deploy` and `npx nitro deploy --prebuilt` both ultimately
   deploy using that generated file — **not** the repo's `wrangler.json`
   directly. Because Nitro forwards `keep_vars`/`name`/`secrets` through
   unmodified, fixing the repo's `wrangler.json` is sufficient; no separate
   Nitro-level setting is needed or bypassed.

So: **edit `wrangler.json` at the repo root.** It is the single source of
truth for deploy-shape config, and every upload or deploy of the built
output picks up its `keep_vars`/`name`/`secrets`
values through Nitro's build step.

## `secrets.required`

```json
"secrets": {
  "required": ["SUPABASE_SERVICE_ROLE_KEY"]
}
```

This declares (by name only) that the Worker cannot run without
`SUPABASE_SERVICE_ROLE_KEY` configured as a dashboard secret. `wrangler
deploy` / `wrangler versions upload` will refuse to deploy if it's missing,
catching a misconfigured environment before it ships instead of after.

Deliberately **not** included:

- `PLATFORM_ADMIN_BOOTSTRAP_SECRET` — by design (see `admin.functions.ts`),
  this is meant to be unset once the first platform admin has been
  bootstrapped. Declaring it required would force it to stay configured
  forever, which is the opposite of its intended lifecycle.
- `SUPABASE_URL` — required for the app to boot, but it's a project URL, not
  a sensitive secret; it isn't configured as a Cloudflare "secret" binding.
- Every provider-specific credential (`RAZORPAY_*`, `SARVAM_*`, `EXOTEL_*`,
  `MEDIA_SESSION_TOKEN_SECRET`, etc.) — these gate individual telephony/
  billing providers, not the app as a whole. Requiring all of them would
  block deploys in any environment that hasn't connected every provider.

This list only grows when a value becomes unconditionally required for the
Worker to serve *any* request, not merely one feature.

Note: `secrets.required` also affects `wrangler dev`/local dev loading from
`.dev.vars`/`.env` — but this project's `dev` script is a plain `vite dev`
(no `@cloudflare/vite-plugin`, no `wrangler dev` in the loop), so that
behavior doesn't apply here.

## Deploying

**Production (`klyro`) is released only as `docs/production-deployment-runbook.md`
describes:** a preflighted commit, `wrangler versions upload`, then
`wrangler versions deploy`. Do not run `wrangler deploy`, `wrangler rollback`
or `nitro deploy` against `klyro`.

Both commands read `.output/server/wrangler.json` (generated by `bun run build`),
which now always carries `name: "klyro"` and `keep_vars: true` forward from the repo's
`wrangler.json`. Dashboard-configured variables/secrets not listed in the
config survive the deploy. This is idempotent: running the same build+deploy
repeatedly never removes an existing dashboard variable, because nothing in
the generated config ever declares a `[vars]` block that would replace them,
and `keep_vars` protects anything already live.

**Never** put a real secret value in `wrangler.json`, `.env.example`, or any
committed file. Set/update secrets only through the Cloudflare dashboard or
`wrangler secret put <NAME>`.

## Google Calendar integration

Customers connect their own calendar with "Connect Google Calendar" on
**Integrations** (OAuth; they never paste an API key). ClickAI uses one
Google Cloud OAuth client per deployment. All of the following is manual
setup; nothing in the build does it.

### 1. Google Cloud project

1. In Google Cloud Console, pick or create the project and **enable the Google
   Calendar API** (APIs & Services → Library).
2. **OAuth consent screen**: set it to External, and give it an app name,
   support email, privacy policy URL and authorized domain (your production
   host). Add exactly these two scopes. ClickAI requests nothing else:
   - `https://www.googleapis.com/auth/calendar.readonly`
   - `https://www.googleapis.com/auth/calendar.events`
3. Both scopes are **sensitive**, so Google requires app verification before
   arbitrary customers can use the app. Until verification is complete, only
   accounts listed as test users can connect. Testing-mode grants also
   expire after 7 days, which shows up as "Reconnect needed" on the card.
4. **Credentials → Create OAuth client ID → Web application.** Under
   *Authorized redirect URIs*, add the exact callback URL. It must match
   `GOOGLE_CALENDAR_REDIRECT_URI` character for character: scheme, host,
   path, and no trailing slash.

   ```
   https://<your-production-host>/api/public/integrations/google-calendar/callback
   ```

   Add one entry per host that serves the app (for example a staging host),
   each paired with that environment's own `GOOGLE_CALENDAR_REDIRECT_URI`.

The callback is bound to the browser that started the flow by an HttpOnly
`clickai_gcal_oauth_state` cookie (Secure, SameSite=Lax, 10 minutes). The
redirect URI must therefore be on the **same host** the dashboard runs on.
Otherwise the cookie isn't sent and every connection fails with
"invalid_state".

### 2. Cloudflare Worker secrets

Set these with `wrangler secret put <NAME>` or in the dashboard
(Settings → Variables and Secrets, as **secrets**):

| Name | Value |
| --- | --- |
| `GOOGLE_CALENDAR_CLIENT_ID` | OAuth client ID from step 4 |
| `GOOGLE_CALENDAR_CLIENT_SECRET` | OAuth client secret from step 4 |
| `GOOGLE_CALENDAR_REDIRECT_URI` | The exact callback URL registered above |
| `GOOGLE_CALENDAR_CREDENTIAL_ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts stored refresh tokens (AES-256-GCM). **Never rotate it casually:** existing connections can't be decrypted afterwards and must reconnect. |
| `GOOGLE_CALENDAR_WEBHOOK_URL` | `https://<your-production-host>/api/public/webhooks/google-calendar` (push notifications). Optional: without it, push channels aren't started and changes are picked up only by the cron sweep. |

If the first three are missing, the card says Google Calendar isn't set up
on this deployment. None of them are in `secrets.required`, because
Calendar is a per-feature integration (see above).

### 3. Scheduled sweep (external cron)

`POST /api/public/cron/sync-google-calendars` (with
`Authorization: Bearer $LOVABLE_CRON_SECRET`) does three things for every
connected calendar:

- renews push channels before they expire;
- runs the fallback incremental sync;
- retries the Google event for up to 20 upcoming `CALENDAR_SYNC_FAILED`
  bookings per run.

The retry follows a backoff of 5 minutes, then 30 minutes, then 2 hours, with
at most 3 automatic attempts per booking. Staff can retry any time from
**Bookings → Retry calendar sync**.

`wrangler.json` has no cron trigger for it. Schedule it externally (Lovable
scheduled job, Cloudflare cron, or any HTTPS scheduler), e.g. every 10–15
minutes:

```sh
curl -fsS -X POST \
  -H "Authorization: Bearer $LOVABLE_CRON_SECRET" \
  https://<your-production-host>/api/public/cron/sync-google-calendars
```

The response is a JSON summary: connections processed, channels renewed and
booking retries. It never contains tokens or customer data.

### 4. Who can manage it

Only organization **owners and admins** can connect, choose a calendar, test,
reconnect or disconnect. This is enforced server-side. Disconnecting stops the
push channel and revokes ClickAI's Google grant (best-effort), then deletes
the stored credentials. Existing events and ClickAI bookings are kept.
