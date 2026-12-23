import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { systemRandom } from "./random.mjs";

// Port: replace a file whole or not at all. Writes a private temporary file
// next to the target, flushes it to disk, then renames it over the target.
export async function atomicWrite(path, data, { random = systemRandom } = {}) {
  const temp = join(dirname(path), `.${basename(path)}.${random.uuid()}.tmp`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}
