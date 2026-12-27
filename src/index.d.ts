import type { Alert, DeliveryReply, LogEntry, UnpollEvent } from "unpoll/contract";

export type DeliverFunction = (event: UnpollEvent) => DeliveryReply | Promise<DeliveryReply>;

export interface Settings {
  readonly stateDir: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly bodyLimitBytes: number;
  readonly pollIntervalMs: number;
  readonly jitter: number;
  readonly maxAttempts: number;
  readonly senderLimit: number;
  readonly senderWindowMs: number;
  readonly backoff: { readonly baseMs: number; readonly factor: number; readonly maxMs: number; readonly jitter: number };
  readonly sources: ReadonlyArray<{ name: string; instance: string; module: string; options: Record<string, unknown>; pollIntervalMs?: number }>;
}

export interface RunOutcome {
  code: number;
  reason: string;
}

export interface RunHandle {
  /** The port that receives pushes, or null when no source takes pushes. */
  port: number | null;
  /** Resolves when the run ends: 0 after stop(), 4 sign-in needed, 6 unhealthy. */
  exited: Promise<RunOutcome>;
  stop(): Promise<void>;
}

export interface StartOptions {
  config: Settings;
  /** What receives each change: a function, or a command (argv list). Give one. */
  deliver?: DeliverFunction;
  command?: string[];
  alert?: (alert: Alert) => void | Promise<void>;
  alertCommand?: string[];
  log?: (entry: LogEntry) => void;
  /** Shared secret that trusts pushes, sent as a bearer token. */
  token?: string;
  verify?: (request: { headers: Record<string, string | string[] | undefined>; body: string }) => Promise<{ ok: true } | { ok: false; kind: string; reason?: string }>;
  baseDir?: string;
  commandTimeoutMs?: number;
  healthIntervalMs?: number;
}

export interface Alerts {
  raise(alert: Alert): Promise<boolean>;
}

export declare function startUnpoll(options: StartOptions): Promise<RunHandle>;
export declare function composeConfig(layers?: {
  file?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  flags?: Record<string, unknown>;
}): Settings;
/** Replace a file whole or not at all, mode 600: a private temporary file, flushed, then renamed over the target. */
export declare function atomicWrite(path: string, data: string | Uint8Array): Promise<void>;
/** A JSON state file for a source module: the folder is set to mode 700, the file written atomically at mode 600. */
export declare function createFileStore(options: { path: string; read?: (path: string) => Promise<string | null | undefined>; write?: (path: string, text: string) => Promise<void> }): { read(): Promise<any>; write(data: unknown): Promise<void> };
/** A { read, write } pair that keeps state in memory only. */
export declare function createMemoryStore(): { read(): Promise<any>; write(data: unknown): Promise<void> };
export declare function readConfigFile(path: string): Promise<Record<string, unknown>>;
export declare function loadSource(entry: { name: string; module: string; options?: Record<string, unknown> }, options?: { baseDir?: string }): Promise<unknown>;
export declare function createDelivery(options: { deliver?: DeliverFunction; command?: string | string[]; timeoutMs?: number }): DeliverFunction;
export declare function parseCommand(text: string): string[];
export declare function createAlerts(options?: { sink?: (alert: Alert) => void | Promise<void>; log?: (entry: LogEntry) => void; repeatMs?: number }): Alerts;
export declare function createCommandSink(options: { argv: string[]; timeoutMs?: number; onFailure?: (reason: string) => void }): (alert: Alert) => Promise<void>;
export declare function installShutdown(options: { stop: (signal: string) => unknown; signals?: string[]; forceAfterMs?: number }): { dispose(): void };
export declare function runCli(argv: string[]): Promise<number>;
