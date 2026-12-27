import { createGoogleCaller } from "unpoll/auth";
import { HOSTS } from "./constants.mjs";

const PEOPLE_BASE = `${HOSTS.find((h) => h.includes("people.googleapis.com"))}/v1`;

// A People REST client: a call table over the shared Google caller, with the one
// call this source makes, read only: people.connections.list, resolving { data }.
// Failures are the shared Google error; a 400 also names its reason when the
// answer holds EXPIRED_SYNC_TOKEN or INVALID_ARGUMENT (what Google answers to a
// sync token it does not accept at all).
const reason = (res, body) => {
  const found = res.status !== 400 ? undefined : body.includes("EXPIRED_SYNC_TOKEN") ? "EXPIRED_SYNC_TOKEN" : body.includes("INVALID_ARGUMENT") ? "INVALID_ARGUMENT" : undefined;
  return found ? { reason: found } : undefined;
};

export function createPeopleClient({ fetch = globalThis.fetch, getAccessToken, base = PEOPLE_BASE } = {}) {
  const call = createGoogleCaller({ name: "Contacts", base, fetch, getAccessToken, fail: reason });
  return {
    people: {
      connections: {
        list: async ({ resourceName = "people/me", ...query }, { signal } = {}) => ({ data: await call(`/${resourceName}/connections`, { query, signal }) }),
      },
    },
  };
}
