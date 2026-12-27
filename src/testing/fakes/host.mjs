// The three host hooks, recording every call. deliver() plays the given replies
// in order (an Error is thrown instead of returned), then answers "delivered".
export function createFakeHost({ replies = [] } = {}) {
  const queue = [...replies];
  const host = {
    delivered: [],
    alerts: [],
    logs: [],
    async deliver(event) {
      host.delivered.push(event);
      const next = queue.length ? queue.shift() : { status: "delivered" };
      if (next instanceof Error) throw next;
      return next;
    },
    alert(alert) {
      host.alerts.push(alert);
    },
    log(entry) {
      host.logs.push(entry);
    },
  };
  return host;
}
