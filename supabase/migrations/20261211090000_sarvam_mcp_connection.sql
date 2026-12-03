-- ClickAI's own sign-in to Sarvam's Voice Agents MCP server (src/lib/sarvam-mcp.server.ts),
-- used by the server-side agent builder. One row per workspace. Tokens are AES-256-GCM
-- encrypted by the Worker (SARVAM_MCP_TOKEN_KEY); no plaintext token is ever stored.
-- Service role only: RLS on with no policies, and no grants to anon/authenticated.

CREATE TABLE IF NOT EXISTS public.sarvam_mcp_connections (
  id TEXT PRIMARY KEY DEFAULT 'default' CHECK (id = 'default'),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  encrypted_tokens TEXT,
  access_expires_at TIMESTAMPTZ,
  connected_by UUID,
  connected_at TIMESTAMPTZ,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per started sign-in: single use, 10 minutes. The state is stored hashed.
CREATE TABLE IF NOT EXISTS public.sarvam_mcp_oauth_states (
  state_hash TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

ALTER TABLE public.sarvam_mcp_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sarvam_mcp_oauth_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sarvam_mcp_connections FROM anon, authenticated;
REVOKE ALL ON public.sarvam_mcp_oauth_states FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sarvam_mcp_connections TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sarvam_mcp_oauth_states TO service_role;
