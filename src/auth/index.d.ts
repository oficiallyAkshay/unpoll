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

/** Milliseconds to wait before read number `attempt` again: Retry-After, else the core backoff (at most 60000). */
export function retryDelayMs(attempt: number, err?: { retryAfterMs?: number }): number;

/** The one error of the Google clients. */
export function googleError(name: string, res: { status: number; headers?: { get(name: string): string | null } }, body?: string): Error & { code: string | number; status: number; transient: boolean; retryAfterMs?: number };

export interface GoogleCallOptions {
  method?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
}

/** One request path for a Google REST client: URL, token, abort signal, JSON read, failure mapping. */
export function createGoogleCaller(options: {
  name: string;
  base: string;
  fetch?: typeof fetch;
  getAccessToken: (options?: { force?: boolean }) => Promise<string>;
  fail?: (res: { status: number }, body: string) => object | undefined;
}): (path: string, options?: GoogleCallOptions) => Promise<any>;
