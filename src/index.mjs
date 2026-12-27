// The public entry: what a program that embeds unpoll needs. The event shape and
// the contract constants are at "unpoll/contract"; test helpers at "unpoll/testing".
export { createAlerts, createCommandSink } from "./alerts/index.mjs";
export { composeConfig, loadSource, readConfigFile } from "./config/index.mjs";
export { createDelivery, parseCommand } from "./delivery/index.mjs";
export { main as runCli } from "./cli/index.mjs";
export { installShutdown, startUnpoll } from "./run/index.mjs";
// For a source module that keeps its own state file.
export { atomicWrite } from "./ports/atomic-write.mjs";
export { createFileStore, createMemoryStore } from "./ports/file-store.mjs";
