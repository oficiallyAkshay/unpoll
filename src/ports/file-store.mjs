import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWrite } from "./atomic-write.mjs";

// Port: a JSON state file for a source module. The folder is always set to mode
// 700 (also one that existed with another mode) and the file, through the core's
// atomic write, to mode 600: state can hold tokens.
async function writeState(path, text) {
  const folder = dirname(path);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  await atomicWrite(path, text);
}

// read and write can be replaced, so a test can use fakes.
export function createFileStore({ path, read = (p) => readFile(p, "utf8"), write = writeState }) {
  return {
    async read() {
      let text;
      try {
        text = await read(path);
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
      return text == null ? null : JSON.parse(text);
    },
    write: (data) => write(path, JSON.stringify(data)),
  };
}

// State in memory only: a restart starts from nothing.
export function createMemoryStore() {
  let data = null;
  return {
    read: async () => structuredClone(data),
    write: async (next) => {
      data = structuredClone(next);
    },
  };
}
