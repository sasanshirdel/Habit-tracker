import { HttpStatus, Injectable } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  DEFAULT_JOB_OPTIONS,
  QUEUE_NAMES,
  QueueProducer,
  QueueUnavailableError,
  RedisConnection,
  type QueueName,
} from '../../queue/index.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  isoOf,
  payloadKeysOf,
  safeJobId,
  safeJobName,
  sanitizeFailedReason,
} from './admin-jobs.policy.js';
import type {
  AdminFailedJobResponse,
  AdminJobRetryResponse,
  AdminQueueResponse,
  AdminQueuesResponse,
} from './admin-system.schemas.js';
import type { SystemActor } from './admin-system.service.js';

/** Upper bound for one admin read / write against Redis. */
export const ADMIN_QUEUE_TIMEOUT_MS = 5_000;

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new QueueUnavailableError('timeout')), ADMIN_QUEUE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The admin jobs view (backlog P10-12 part 2, ADR-0093): per-queue counts (and whether the queue is paused), the latest failed jobs
 * of a queue, and retrying one failed job. Reads `system.read`; the retry needs
 * `system.jobs.write` with a fresh step-up (checked by the controller's declaration).
 *
 * - Never returns a job payload value or a stack trace: payload key names and a redacted first line
 *   of the failure reason only (`admin-jobs.policy.ts`).
 * - Redis not connected or slower than {@link ADMIN_QUEUE_TIMEOUT_MS} → 503 `QUEUE_UNAVAILABLE`.
 * - Retry is idempotent: only a job in the failed set moves back to waiting (BullMQ does this
 *   atomically); a job already retried, running or done answers `retried: false` with its state.
 *   Each retry — and each no-op — is audited (`admin.system.job_retried`, before / after state).
 *   Handlers are idempotent (ADR-0026), so a retried job may safely run again.
 * - No bulk retry, clean, drain, obliterate, pause or remove (ROADMAP decision #83).
 */
@Injectable()
export class AdminJobsService {
  constructor(
    private readonly producer: QueueProducer,
    private readonly redis: RedisConnection,
    private readonly auditLog: AdminAuditService,
  ) {}

  async queues(): Promise<AdminQueuesResponse> {
    this.ensureConnected();
    const items = await bounded(Promise.all(QUEUE_NAMES.map((name) => this.queueState(name))));
    return {
      items,
      retention: {
        failedDays: DEFAULT_JOB_OPTIONS.removeOnFail.age / 86_400,
        completedHours: DEFAULT_JOB_OPTIONS.removeOnComplete.age / 3_600,
      },
    };
  }

  async failed(name: QueueName, limit: number): Promise<AdminFailedJobResponse[]> {
    this.ensureConnected();
    const jobs = await bounded(this.queue(name).getFailed(0, limit - 1));
    return jobs.flatMap((job) => {
      const view = failedJobView(job);
      return view ? [view] : [];
    });
  }

  async retry(actor: SystemActor, name: QueueName, jobId: string): Promise<AdminJobRetryResponse> {
    this.ensureConnected();
    const queue = this.queue(name);
    const job = await bounded(queue.getJob(jobId));
    if (!job) {
      await this.auditLog.recordBestEffort({
        action: 'admin.system.job_retried',
        outcome: 'refused',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: { type: 'queue_job', id: jobId },
        details: { reason: 'not_found', queue: name, actorRole: actor.role },
      });
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such job.');
    }
    const before = await bounded(job.getState());
    let retried = false;
    if (before === 'failed') {
      try {
        await bounded(job.retry('failed'));
        retried = true;
      } catch (error) {
        if (error instanceof QueueUnavailableError) throw error;
        // Another admin (or the same one twice) retried it first: not in the failed set any more.
      }
    }
    const after = retried ? 'waiting' : await bounded(job.getState());
    await this.auditLog.record({
      action: 'admin.system.job_retried',
      outcome: 'success',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target: { type: 'queue_job', id: jobId },
      details: {
        queue: name,
        jobName: safeJobName(job.name),
        changed: retried,
        actorRole: actor.role,
      },
      before: { state: before, attemptsMade: job.attemptsMade },
      after: { state: after },
    });
    return { queue: name, id: jobId, retried, state: after };
  }

  private async queueState(name: QueueName): Promise<AdminQueueResponse> {
    const queue = this.queue(name);
    const [counts, paused] = await Promise.all([
      queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'prioritized'),
      queue.isPaused(),
    ]);
    const n = (key: string) => counts[key] ?? 0;
    return {
      name,
      paused,
      counts: {
        // Prioritized jobs wait too (BullMQ keeps them in their own set).
        waiting: n('waiting') + n('prioritized'),
        active: n('active'),
        delayed: n('delayed'),
        failed: n('failed'),
        completed: n('completed'),
      },
    };
  }

  private queue(name: QueueName): Queue {
    return this.producer.queue(name);
  }

  private ensureConnected(): void {
    if (!this.redis.isReady) throw new QueueUnavailableError('not_connected');
  }
}

function failedJobView(job: Job): AdminFailedJobResponse | null {
  const id = safeJobId(job.id);
  if (!id) return null;
  return {
    id,
    name: safeJobName(job.name),
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts.attempts ?? 1,
    createdAt: isoOf(job.timestamp),
    processedAt: isoOf(job.processedOn),
    failedAt: isoOf(job.finishedOn),
    reason: sanitizeFailedReason(job.failedReason),
    payloadKeys: payloadKeysOf(job.data),
  };
}
