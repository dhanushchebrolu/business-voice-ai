# Next release: Sarvam connection store (not in `supabase/migrations/` yet)

`20261211090000_sarvam_mcp_connection.sql` creates the two service-role-only tables the
server-side agent builder needs (`sarvam_mcp_connections`, `sarvam_mcp_oauth_states`), and
`production-rollback-20261211090000-sarvam-mcp-connection.sql` removes them.

They live here, not in `supabase/migrations/`, because the release tooling
(`scripts/ops/release-sql.mjs`, its tests) is built around the release now in production
(latest 20261210090000) and refuses any other pending migration. Until the migration is
applied the admin screen shows "connection store not installed" and building is refused
with that message; nothing else changes.

To ship it (each step needs the owner's approval):
1. Move the migration into `supabase/migrations/` and the rollback into `docs/`.
2. Prepare the next release in the tooling: `APPLIED = "20261210090000"`,
   `NAMES = { 20261211090000: "sarvam_mcp_connection" }`, `AFTER_DEPLOY = {}` in
   `scripts/ops/release-sql.mjs`; add a `GATES[20261211090000]` entry to
   `scripts/build-gate-outbound-package.mjs` (absent: both tables missing; present: RLS on, no
   policies, no anon/authenticated privileges, service_role read/write); run the generator and
   `node scripts/ops/release-sql.mjs write`; move the release tests' fixtures
   (`scripts/ops/release-checks.test.mjs`, `release-preflight.test.mjs`) to this release.
3. Set the Worker secret `SARVAM_MCP_TOKEN_KEY` (`openssl rand -base64 32`).
4. Apply the migration through its gate, deploy, then "Connect Sarvam" on Provisioning.
   From then on a verified setup-fee payment starts the job and the per-minute sweep builds
   the agent by itself (audit doc section 11); without the connection the sweep skips building.
