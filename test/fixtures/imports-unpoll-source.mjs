// A source that imports from "unpoll", as the packaged adapters do. Its feed
// changes on every poll, so the first poll sets the baseline and later ones deliver.
import { atomicWrite } from "unpoll";

export const apiVersion = 1;
export const create = () => {
  let polls = 0;
  return {
    name: "feed",
    poll: async () => ({ a: { n: ++polls, imported: typeof atomicWrite === "function" ? "ok" : "missing" } }),
    toEvent: (change) => ({
      account: "account-1",
      subject: "inbox",
      dataschema: "urn:example:item",
      data: { id: change.id, imported: change.value?.imported },
    }),
  };
};
