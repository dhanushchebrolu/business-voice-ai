/**
 * Reads Sarvam's sign-in result from the address the admin pasted back (the loopback page that
 * loads nothing). Returns the one-time code and state, or why it cannot be used.
 */
export function sarvamReturnParams(
  pasted: string,
): { code: string; state: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    return { error: "Paste the whole address from the browser's address bar." };
  }
  const p = url.searchParams;
  if (p.get("error")) return { error: `Sarvam sign-in was not completed (${p.get("error")}).` };
  const code = p.get("code");
  const state = p.get("state");
  if (!code || !state) return { error: "That address has no sign-in code. Start again." };
  return { code, state };
}
