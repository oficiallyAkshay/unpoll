/** Google's OAuth token address, shared by the Google adapters. */
export const GOOGLE_TOKEN_URL: string;

export interface RefreshingTokenOptions {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  /** The token address; Google's when left out. */
  tokenUrl?: string | null;
  fetch?: typeof fetch;
  now?: () => number;
  /** Milliseconds before expiry at which the access token is renewed (default 60000). */
  skewMs?: number;
}

/** A getAccessToken for a source: renews the access token from an OAuth refresh token. */
/** With { force: true } it drops the held token and renews at once (after a 401). */
export function refreshingToken(options: RefreshingTokenOptions): (options?: { force?: boolean }) => Promise<string>;

/** Sends a request with the held token; on a 401 sends once more with getAccessToken({ force: true }). A second 401 is returned as it is. */
export function requestWithFreshToken<R extends { status: number }>(
  getAccessToken: (options?: { force?: boolean }) => Promise<string>,
  send: (token: string) => Promise<R>,
): Promise<R>;
