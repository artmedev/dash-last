// Helpers around the Claude Code CLI sign-in: status, sign-in flow output, auth errors.
// No side effects on import, so they can be tested without starting the agent.
import { execFile } from 'node:child_process';

// The CLI's message when its login has expired or is missing, e.g.
// "Failed to authenticate: ... Run `claude auth login` to sign in again ..."
const AUTH_ERROR_RE = /Failed to authenticate|auth login/i;
export const isAuthError = (text) => AUTH_ERROR_RE.test(String(text || ''));

/**
 * Parses `claude auth status` output (JSON). Returns only what Dash may know:
 * whether Claude is signed in and until when. Email, org and plan are dropped.
 * Returns null when the output is not the expected JSON.
 */
export function parseAuthStatus(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  let data;
  try { data = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  if (typeof data?.loggedIn !== 'boolean') return null;
  const exp = data.loginExpiresAt && !Number.isNaN(Date.parse(data.loginExpiresAt)) ? new Date(data.loginExpiresAt).toISOString() : null;
  return { loggedIn: data.loggedIn, loginExpiresAt: data.loggedIn ? exp : null };
}

/** Runs `claude auth status` (exit code 1 when signed out, so the code is not used). */
export function readAuthStatus() {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--json'], { timeout: 30000, windowsHide: true }, (err, stdout) => {
      resolve(parseAuthStatus(stdout));
    });
  });
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/**
 * Finds the sign-in link in `claude auth login` output:
 * "If the browser didn't open, visit: <https://claude.com/cai/oauth/authorize?...>"
 */
export function parseLoginUrl(output) {
  const text = String(output || '').replace(ANSI_RE, '');
  const m = text.match(/visit:\s*<?(https:\/\/[^\s<>]+)/i) || text.match(/(https:\/\/[^\s<>]*\/oauth\/authorize\?[^\s<>]+)/i);
  return m ? m[1] : null;
}
