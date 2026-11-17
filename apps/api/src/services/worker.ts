import type { FastifyInstance } from 'fastify';
import { claimNextJob, runIngestionJob } from './jobRunner.js';

let timer: NodeJS.Timeout | null = null;
let busy = false;

/**
 * Single-process background queue. Jobs are persisted in ingestion_jobs, so a restart
 * re-queues running jobs instead of losing them. Move to a dedicated worker process
 * (or pg-boss/SQS) when horizontal scaling is needed.
 */
export function startWorker(app: FastifyInstance, intervalMs = 1200): void {
  if (timer) return;
  // Jobs interrupted by a restart are re-queued rather than silently lost.
  void import('../db/index.js')
    .then(({ getDb }) =>
      getDb().then((db) =>
        db.exec(
          "update ingestion_jobs set status = 'queued', stage = 'recovered after restart', progress = 0 where status = 'running'",
        ),
      ),
    )
    .catch((err) => app.log.error({ err }, 'could not recover interrupted ingestion jobs'));
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const jobId = await claimNextJob();
      if (jobId) await runIngestionJob(jobId);
    } catch (err) {
      app.log.error({ err }, 'ingestion worker iteration failed');
    } finally {
      busy = false;
    }
  };
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  void tick();
}

export function stopWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
