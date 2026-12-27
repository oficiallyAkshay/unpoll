import { DEFAULTS } from "../contract/spec.mjs";
import { systemRandom } from "./random.mjs";

// The range rule of the backoff settings.
export const isValidBackoff = ({ baseMs, factor, maxMs, jitter }) =>
  baseMs > 0 && factor >= 1 && maxMs >= baseMs && jitter >= 0 && jitter <= 1;

// Port: how long to wait before retry number `attempt` (counting from 1).
// Exponential from baseMs, spread by +/- jitter, never above maxMs.
export function createBackoff(options = {}, random = systemRandom) {
  const merged = { ...DEFAULTS.backoff, ...options };
  const { baseMs, factor, maxMs, jitter } = merged;
  if (!isValidBackoff(merged)) {
    throw new RangeError("invalid backoff options");
  }
  return {
    delay(attempt) {
      const n = attempt >= 1 ? Math.floor(attempt) : 1;
      const base = Math.min(maxMs, baseMs * factor ** (n - 1));
      const spread = 1 - jitter + 2 * jitter * random.float();
      return Math.min(maxMs, Math.round(base * spread));
    },
  };
}
