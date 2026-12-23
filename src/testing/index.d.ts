import type { Alert, DeliveryReply, HostHooks, LogEntry, UnpollEvent } from "unpoll/contract";

export interface FakeClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  pending(): number;
  advance(ms: number): Promise<void>;
}

export interface FakeRandom {
  float(): number;
  uuid(): string;
}

export interface FakeHost extends HostHooks {
  delivered: UnpollEvent[];
  alerts: Alert[];
  logs: LogEntry[];
  deliver(event: UnpollEvent): Promise<DeliveryReply>;
  alert(alert: Alert): void;
  log(entry: LogEntry): void;
}

export interface FakeAtomicWrite {
  files: Map<string, string>;
  failNext(error?: Error): void;
  write(path: string, data: string | Uint8Array): Promise<void>;
}

export declare function createFakeClock(startMs?: number): FakeClock;
export declare function createFakeRandom(options?: { floats?: number[] }): FakeRandom;
export declare function createFakeHost(options?: { replies?: Array<DeliveryReply | Error> }): FakeHost;
export declare function createFakeAtomicWrite(): FakeAtomicWrite;
export declare function makeEvent(overrides?: Partial<UnpollEvent>): UnpollEvent;

export interface KitResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface KitOptions {
  options?: Record<string, unknown>;
  change?: (source: any) => unknown;
  push?: { body: string; headers?: Record<string, string>; badBody?: string };
  /** The poll interval the settings entry sets; one read must finish within it. */
  pollIntervalMs?: number;
}

export declare function runKit(module: unknown, options?: KitOptions): Promise<{ ok: boolean; results: KitResult[] }>;
