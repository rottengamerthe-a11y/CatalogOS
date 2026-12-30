/**
 * Invitation link helpers.
 *
 * Invitation links use the URL fragment (`#token=...`) rather than a query string so
 * the raw token is never sent to the web server, proxies or third-party resources in
 * the request URL or the `Referer` header. The token is read once, kept in component
 * memory, and removed from the visible URL immediately.
 */

export const GENERIC_INVITE_ERROR = 'This invitation link is invalid or has expired';
export const NULL_PASSWORD_ERROR = 'Open the invitation link and set a password to finish joining.';
export const WRONG_ACCOUNT_ERROR = 'This invitation is not valid for the signed-in account';

/** Extracts the token from a location hash such as `#token=raw-token`. */
export function readInviteToken(hash: string): string | null {
  if (!hash) return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const token = params.get('token');
  return token && token.length > 0 ? token : null;
}

/** Removes the fragment from the visible URL without adding a history entry. */
export function stripInviteHash(): void {
  if (typeof window === 'undefined' || !window.location.hash) return;
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}`,
  );
}

/** Builds the one-time share link for an invitation token. */
export function buildInviteLink(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, '');
  return `${base}/accept-invite#token=${encodeURIComponent(token)}`;
}
