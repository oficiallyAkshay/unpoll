import { randomUUID } from "node:crypto";

// Port: randomness. float() is in [0, 1); uuid() is a version 4 uuid.
export const systemRandom = Object.freeze({
  float: () => Math.random(),
  uuid: () => randomUUID(),
});
