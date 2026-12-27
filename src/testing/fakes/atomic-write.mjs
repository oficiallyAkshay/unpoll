// An in-memory stand-in for atomicWrite: files lives in a Map, failNext() makes
// the next write reject and leaves the stored content untouched.
export function createFakeAtomicWrite() {
  const files = new Map();
  let failure = null;
  return {
    files,
    failNext(error = new Error("write failed")) {
      failure = error;
    },
    async write(path, data) {
      if (failure) {
        const error = failure;
        failure = null;
        throw error;
      }
      files.set(path, typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
  };
}
