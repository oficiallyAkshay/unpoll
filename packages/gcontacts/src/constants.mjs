// At most this many reads of the People API in one minute.
export const MAX_READS_PER_MINUTE = 90;
export const WINDOW_MS = 60 * 1000;

// A read answered 429 is tried again after a wait, this many times in all.
export const MAX_ATTEMPTS = 5;
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 60 * 1000;

export const DEFAULT_PERSON_FIELDS = "names,emailAddresses,phoneNumbers";

// Runtime hosts, as full URLs, so the worker's new-host rule finds them in main code.
// connections.list calls the People API at the first; the client built from the
// oauth setting gets its access token from the second.
export const HOSTS = ["https://people.googleapis.com", "https://oauth2.googleapis.com"];
