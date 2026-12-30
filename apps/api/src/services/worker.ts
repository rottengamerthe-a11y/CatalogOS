import type { FastifyInstance } from 'fastify';
import {
  claimNextJob,
  DEFAULT_JOB_LEASE_MS,
  generateWorkerId,
  recoverExpiredJobs,
  runIngestionJob,
  type ClaimJobOptions,
  type RecoverExpiredJobsOptions,
  type RunIngestionOptions,
} from './jobRunner.js';

export interface StartWorkerOptions {
  intervalMs?: number;
  maxIdleIntervalMs?: number;
  maxErrorBackoffMs?: number;
  drainIntervalMs?: number;
  workerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  executionTimeoutMs?: number;
  /** Optional runner override for deterministic lifecycle/timeout tests. */
  runner?: (jobId: string, options: RunIngestionOptions) => Promise<void>;
  /** Optional recovery override for deterministic scheduling/outage tests. */
  recoverFn?: (options?: RecoverExpiredJobsOptions) => Promise<string[]>;
  /** Optional claim override for deterministic scheduling/outage tests. */
  claimFn?: (options?: ClaimJobOptions) => Promise<string | null>;
  /** Optional jitter multiplier in [0.85, 1.15] for deterministic backoff tests. */
  jitterFn?: () => number;
}

export interface StopWorkerOptions {
  timeoutMs?: number;
}

export interface StopWorkerResult {
  drained: boolean;
  timedOut: boolean;
}

const DEFAULT_BASE_INTERVAL_MS = 1_200;
const DEFAULT_MAX_IDLE_INTERVAL_MS = 5_000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 30_000;

let timer: NodeJS.Timeout | null = null;
let started = false;
let busy = false;
let stopping = false;
let idleStreak = 0;
let errorStreak = 0;
let activeJobPromise: Promise<void> | null = null;
let activeAbortController: AbortController | null = null;
let shutdownPromise: Promise<StopWorkerResult> | null = null;
let currentWorkerId = generateWorkerId();

function clearScheduledTimer(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export function computeIdleDelayMs(baseMs: number, maxIdleMs: number, streak: number): number {
  if (streak <= 1) return baseMs;
  const scaled = Math.round(baseMs * Math.pow(1.5, Math.min(streak - 1, 6)));
  return Math.min(maxIdleMs, Math.max(baseMs, scaled));
}

export function computeErrorBackoffMs(
  baseMs: number,
  maxErrorMs: number,
  streak: number,
  jitter = 0.85 + Math.random() * 0.3,
): number {
  const exp = Math.min(maxErrorMs, baseMs * Math.pow(2, Math.max(0, streak - 1)));
  return Math.max(baseMs, Math.min(maxErrorMs, Math.round(exp * jitter)));
}

/**
 * Single-process background queue with DB-backed lease ownership, expired-lease
 * recovery, self-rescheduling adaptive backoff, and graceful shutdown draining.
 */
export function startWorker(
  app: FastifyInstance,
  intervalMsOrOptions: number | StartWorkerOptions = DEFAULT_BASE_INTERVAL_MS,
): void {
  if (started && !stopping) return;
  const opts: StartWorkerOptions =
    typeof intervalMsOrOptions === 'number' ? { intervalMs: intervalMsOrOptions } : intervalMsOrOptions;
  const baseIntervalMs = Math.max(10, opts.intervalMs ?? DEFAULT_BASE_INTERVAL_MS);
  const maxIdleIntervalMs = Math.max(baseIntervalMs, opts.maxIdleIntervalMs ?? DEFAULT_MAX_IDLE_INTERVAL_MS);
  const maxErrorBackoffMs = Math.max(baseIntervalMs, opts.maxErrorBackoffMs ?? DEFAULT_MAX_ERROR_BACKOFF_MS);
  const drainIntervalMs = Math.max(0, opts.drainIntervalMs ?? 0);
  const leaseDurationMs = opts.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs;
  const runner = opts.runner ?? runIngestionJob;
  const recoverFn = opts.recoverFn ?? recoverExpiredJobs;
  const claimFn = opts.claimFn ?? claimNextJob;
  const jitterFn = opts.jitterFn ?? (() => 0.85 + Math.random() * 0.3);

  currentWorkerId = opts.workerId ?? generateWorkerId();
  clearScheduledTimer();
  started = true;
  stopping = false;
  idleStreak = 0;
  errorStreak = 0;
  shutdownPromise = null;

  const scheduleNext = (delayMs: number) => {
    clearScheduledTimer();
    if (!started || stopping) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    timer.unref?.();
  };

  const tick = async () => {
    if (!started || stopping || busy) return;
    clearScheduledTimer();
    busy = true;
    let nextDelayMs = baseIntervalMs;

    try {
      await recoverFn();
      if (!started || stopping) return;

      const jobId = await claimFn({ workerId: currentWorkerId, leaseDurationMs });
      // Successful DB communication resets error backoff even when queue is empty.
      errorStreak = 0;

      if (!jobId || !started || stopping) {
        idleStreak += 1;
        nextDelayMs = computeIdleDelayMs(baseIntervalMs, maxIdleIntervalMs, idleStreak);
        return;
      }

      idleStreak = 0;
      const controller = new AbortController();
      activeAbortController = controller;
      const runPromise = runner(jobId, {
        workerId: currentWorkerId,
        leaseDurationMs,
        heartbeatIntervalMs,
        executionTimeoutMs: opts.executionTimeoutMs,
        signal: controller.signal,
      });
      activeJobPromise = runPromise;
      try {
        await runPromise;
      } finally {
        if (activeJobPromise === runPromise) activeJobPromise = null;
        if (activeAbortController === controller) activeAbortController = null;
      }
      // Drain backlog promptly when a job completes without waiting for idle interval.
      nextDelayMs = drainIntervalMs;
    } catch (err) {
      errorStreak += 1;
      idleStreak = 0;
      nextDelayMs = computeErrorBackoffMs(baseIntervalMs, maxErrorBackoffMs, errorStreak, jitterFn());
      app.log.error({ err, errorStreak, nextDelayMs }, 'ingestion worker iteration failed');
    } finally {
      busy = false;
      if (started && !stopping) {
        scheduleNext(nextDelayMs);
      }
    }
  };

  void tick();
}

export function stopWorker(options: StopWorkerOptions = {}): Promise<StopWorkerResult> {
  if (shutdownPromise) return shutdownPromise;

  stopping = true;
  started = false;
  clearScheduledTimer();

  const inFlight = activeJobPromise;
  if (!inFlight) {
    return Promise.resolve({ drained: true, timedOut: false });
  }

  const timeoutMs = Math.max(0, options.timeoutMs ?? 15_000);
  shutdownPromise = (async (): Promise<StopWorkerResult> => {
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      const outcome = await Promise.race([
        inFlight.then(
          () => 'drained' as const,
          () => 'drained' as const,
        ),
        new Promise<'timed_out'>((resolve) => {
          timeoutHandle = setTimeout(() => resolve('timed_out'), timeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
      if (outcome === 'timed_out') {
        activeAbortController?.abort();
        return { drained: false, timedOut: true };
      }
      return { drained: true, timedOut: false };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  })();

  return shutdownPromise;
}

export function getWorkerState(): {
  running: boolean;
  busy: boolean;
  stopping: boolean;
  workerId: string;
  idleStreak: number;
  errorStreak: number;
  hasScheduledTimer: boolean;
} {
  return {
    running: started && !stopping,
    busy,
    stopping,
    workerId: currentWorkerId,
    idleStreak,
    errorStreak,
    hasScheduledTimer: Boolean(timer),
  };
}
