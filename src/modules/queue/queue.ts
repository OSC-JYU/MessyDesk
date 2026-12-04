// The job queue: a SQLite table (same schema and file as before), claimed by consumers over HTTP.
//
// Jobs live in a per-service queue named after the service id (`md-sharp`) or its batch twin
// (`md-sharp_batch`). Consumers claim from both, plain queue first. A claim takes a lease; a job
// whose lease runs out can be claimed again. Failures are retried with exponential backoff up to
// max_attempts, and a batch whose jobs keep failing is aborted automatically.
//
// Paused and cancelled batches are remembered in the `batch_state` table, so a restart does not
// forget them (plan/decisions.md D8; the old backend kept them in memory).
//
// This module knows nothing about the graph: callers build complete messages and react to the
// `batch_aborted` result of fail().

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface QueueOptions {
    dbPath: string;
    maxAttempts: number;
    leaseSeconds: number;
    keepFailedMinutes: number;
    sweeperEnabled: boolean;
    sweeperIntervalSeconds: number;
    sweeperDoneCancelledMinutes: number;
    batchAbortConsecutive: number;
    batchAbortPercent: number;
}

export interface ClaimedJob {
    id: number;
    queue: string;
    payload: any;
    attempts: number;
    max_attempts: number;
    pipeline?: PipelineJob;
}

export interface PipelineJob {
    version: 1;
    run_id: string;
    step_attempt_id: string;
}

export interface PipelineDispatchJob {
    queue: string;
    message: Record<string, unknown>;
}

export interface PipelineOutputClaim {
    jobId: number;
    adapterId: string;
    leaseAttempt: number;
    processRid: string;
    outputIndex: number;
}

export type PipelineStepOutcome =
    | { status: 'pending' }
    | { status: 'cancelled' }
    | { status: 'failed'; error: string }
    | { status: 'complete'; fileRids: string[] };

const LEASE_OWNER = `id = ? AND status = 'running' AND claimed_by = ?
    AND (json_type(payload_json, '$.pipeline_job') IS NULL OR (attempts = ? AND lease_until >= ?))`;
const PIPELINE_OUTPUT_LEASE = `${LEASE_OWNER} AND process_rid = ? AND json_type(payload_json, '$.pipeline_job') = 'object'`;
const PIPELINE_CLAIMS_CLOSED = `EXISTS (
    SELECT 1 FROM pipeline_step_jobs member
    JOIN pipeline_step_dispatches step ON step.run_id = member.run_id AND step.step_attempt_id = member.step_attempt_id
    WHERE member.job_id = queue_jobs.id AND (
        step.cancel_requested = 1 OR EXISTS (
            SELECT 1 FROM pipeline_step_jobs failed WHERE failed.run_id = member.run_id
                AND failed.step_attempt_id = member.step_attempt_id AND failed.status IN ('failed', 'cancelled')
        )
    )
)`;

export interface FailResult {
    ok: true;
    permanent: boolean;
    cancelled?: boolean;
    batch_aborted?: boolean;
    abort_reason?: string;
    batch_rid?: string;
    userId?: string | null;
    abort_detail?: Record<string, unknown>;
}

const JOB_STATUSES = new Set(['queued', 'running', 'done', 'failed', 'cancelled']);

export function isThumbnailPayload(payload: any): boolean {
    const serviceId = String(payload?.service?.id || payload?.id || '').toLowerCase();
    const topicId = String(payload?.topic?.id || '').toLowerCase();
    const taskId = String(payload?.task?.id || '').toLowerCase();
    const role = String(payload?.role || '').toLowerCase();
    return serviceId === 'md-thumbnailer' || topicId === 'md-thumbnailer'
        || (serviceId === 'md-poppler' && taskId === 'thumbnail')
        || role === 'thumbnail' || role === 'thumbnails';
}

export class JobQueue {
    private db: DatabaseSync | null = null;
    private readonly opts: QueueOptions;
    private sweeperTimer: NodeJS.Timeout | null = null;
    private sweeperRunning = false;

    constructor(opts: QueueOptions) {
        this.opts = opts;
    }

    open(): DatabaseSync {
        if (this.db) return this.db;
        fs.mkdirSync(path.dirname(this.opts.dbPath), { recursive: true });
        const db = new DatabaseSync(this.opts.dbPath);
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec('PRAGMA busy_timeout = 5000;');
        db.exec('PRAGMA synchronous = NORMAL;');
        db.exec(`
            CREATE TABLE IF NOT EXISTS queue_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                queue TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                process_rid TEXT,
                set_process_rid TEXT,
                status TEXT NOT NULL DEFAULT 'queued',
                attempts INTEGER NOT NULL DEFAULT 0,
                max_attempts INTEGER NOT NULL DEFAULT 3,
                claimed_by TEXT,
                claimed_at TEXT,
                lease_until TEXT,
                next_retry_at TEXT NOT NULL,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_queue_claim ON queue_jobs(queue, status, next_retry_at, created_at);
            CREATE INDEX IF NOT EXISTS idx_queue_process ON queue_jobs(process_rid, set_process_rid, status);
            CREATE INDEX IF NOT EXISTS idx_queue_cleanup ON queue_jobs(status, updated_at);
            CREATE TABLE IF NOT EXISTS pending_deletes (
                rid TEXT PRIMARY KEY,
                user_rid TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS batch_state (
                process_rid TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS pipeline_output_receipts (
                job_id INTEGER NOT NULL,
                lease_attempt INTEGER NOT NULL,
                output_index INTEGER NOT NULL,
                run_id TEXT NOT NULL,
                step_attempt_id TEXT NOT NULL,
                file_rid TEXT,
                PRIMARY KEY (job_id, lease_attempt, output_index)
            );
            CREATE TABLE IF NOT EXISTS pipeline_step_dispatches (
                run_id TEXT NOT NULL,
                step_attempt_id TEXT NOT NULL,
                cancel_requested INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (run_id, step_attempt_id)
            );
            CREATE TABLE IF NOT EXISTS pipeline_step_jobs (
                job_id INTEGER PRIMARY KEY,
                run_id TEXT NOT NULL,
                step_attempt_id TEXT NOT NULL,
                job_index INTEGER NOT NULL,
                process_rid TEXT NOT NULL,
                status TEXT,
                lease_attempt INTEGER,
                error TEXT,
                UNIQUE (run_id, step_attempt_id, job_index)
            );
            CREATE INDEX IF NOT EXISTS idx_pipeline_step_job_process ON pipeline_step_jobs(process_rid);
            CREATE TRIGGER IF NOT EXISTS pipeline_job_terminal
            AFTER UPDATE OF status ON queue_jobs
            WHEN NEW.status IN ('done', 'failed', 'cancelled')
            BEGIN
                UPDATE pipeline_step_jobs SET status = NEW.status, lease_attempt = NEW.attempts, error = NEW.last_error
                WHERE job_id = NEW.id AND status IS NULL;
            END;
            CREATE TRIGGER IF NOT EXISTS pipeline_job_removed
            AFTER DELETE ON queue_jobs
            BEGIN
                UPDATE pipeline_step_jobs SET status = 'cancelled', lease_attempt = OLD.attempts,
                    error = 'Queue job was removed before completion'
                WHERE job_id = OLD.id AND status IS NULL;
            END;
        `);
        this.db = db;
        return db;
    }

    close(): void {
        this.stopSweeper();
        this.db?.close();
        this.db = null;
    }

    // ---- paused / cancelled batches ------------------------------------------------------

    private setBatchState(processRid: string, state: 'paused' | 'cancelled' | null): void {
        const db = this.open();
        if (state === null) db.prepare('DELETE FROM batch_state WHERE process_rid = ?').run(processRid);
        else db.prepare('INSERT INTO batch_state (process_rid, state, updated_at) VALUES (?, ?, ?) ON CONFLICT(process_rid) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at')
            .run(processRid, state, new Date().toISOString());
    }

    private batchState(...rids: Array<string | null | undefined>): string | null {
        const db = this.open();
        for (const rid of rids) {
            if (!rid) continue;
            const row = db.prepare('SELECT state FROM batch_state WHERE process_rid = ?').get(rid) as { state: string } | undefined;
            if (row) return row.state;
        }
        return null;
    }

    // ---- background deletes (graph/deletes.ts) -------------------------------------------

    addPendingDelete(rid: string, userRid: string): void {
        this.open().prepare('INSERT OR REPLACE INTO pending_deletes (rid, user_rid, created_at) VALUES (?, ?, ?)').run(rid, userRid, new Date().toISOString());
    }

    removePendingDelete(rid: string): void {
        this.open().prepare('DELETE FROM pending_deletes WHERE rid = ?').run(rid);
    }

    pendingDeletes(): Array<{ rid: string; user_rid: string }> {
        return this.open().prepare('SELECT rid, user_rid FROM pending_deletes ORDER BY created_at').all() as any[];
    }

    isCancelled(...rids: Array<string | null | undefined>): boolean {
        return this.batchState(...rids) === 'cancelled';
    }

    // ---- publishing ----------------------------------------------------------------------

    publish(queue: string, message: any): number {
        return this.enqueue(queue, message);
    }

    private enqueue(queue: string, message: unknown, pipeline?: PipelineJob): number {
        const messagePayload = typeof message === 'string' ? JSON.parse(message) : message;
        const payload = pipeline ? { ...messagePayload, pipeline_job: pipeline } : messagePayload;
        const now = new Date().toISOString();
        const processRid = payload?.process?.['@rid'] ? String(payload.process['@rid']) : null;
        if (pipeline && !processRid) throw new Error('Pipeline jobs require a project process ID');
        const setProcess = payload?.set_process || payload?.set_process_rid;
        const result = this.open().prepare(`
            INSERT INTO queue_jobs (queue, payload_json, process_rid, set_process_rid, status, attempts, max_attempts, next_retry_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)
        `).run(
            queue,
            JSON.stringify(payload),
            processRid,
            setProcess ? String(setProcess) : null,
            Number(payload?.queue_options?.max_attempts || this.opts.maxAttempts || 3),
            now, now, now,
        );
        return Number(result.lastInsertRowid);
    }

    /** Enqueue an entire step attempt once. Repeating the same attempt ID returns its original job IDs. */
    publishPipelineStep(pipeline: PipelineJob, jobs: readonly PipelineDispatchJob[], canDispatch?: () => boolean): number[] {
        if (!jobs.length) throw new Error('Cannot dispatch a pipeline step without jobs');
        const db = this.open();
        const key = [pipeline.run_id, pipeline.step_attempt_id];
        db.exec('BEGIN IMMEDIATE');
        try {
            if (canDispatch && !canDispatch()) {
                db.exec('COMMIT');
                return [];
            }
            const inserted = db.prepare(`
                INSERT INTO pipeline_step_dispatches (run_id, step_attempt_id) VALUES (?, ?) ON CONFLICT DO NOTHING
            `).run(...key);
            if (Number(inserted.changes) > 0) {
                const add = db.prepare(`
                    INSERT INTO pipeline_step_jobs (job_id, run_id, step_attempt_id, job_index, process_rid)
                    SELECT id, ?, ?, ?, process_rid FROM queue_jobs WHERE id = ?
                `);
                jobs.forEach(({ queue, message }, index) => add.run(...key, index, this.enqueue(queue, message, pipeline)));
            }
            const rows = db.prepare(`
                SELECT job_id FROM pipeline_step_jobs WHERE run_id = ? AND step_attempt_id = ? ORDER BY job_index
            `).all(...key) as Array<{ job_id: number }>;
            db.exec('COMMIT');
            return rows.map(({ job_id }) => job_id);
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    cancelPipelineStep(runId: string, attemptId: string): boolean {
        const result = this.open().prepare(`
            UPDATE pipeline_step_dispatches SET cancel_requested = 1 WHERE run_id = ? AND step_attempt_id = ?
            AND NOT EXISTS (
                SELECT 1 FROM pipeline_step_jobs j WHERE j.run_id = pipeline_step_dispatches.run_id
                    AND j.step_attempt_id = pipeline_step_dispatches.step_attempt_id AND j.status = 'failed'
            )
        `).run(runId, attemptId);
        return Number(result.changes) > 0;
    }

    pipelineStepOutcome(runId: string, attemptId: string): PipelineStepOutcome | null {
        const db = this.open();
        db.exec('BEGIN IMMEDIATE');
        try {
            const step = db.prepare(`
                SELECT cancel_requested FROM pipeline_step_dispatches WHERE run_id = ? AND step_attempt_id = ?
            `).get(runId, attemptId);
            if (!step) {
                db.exec('COMMIT');
                return null;
            }
            const now = new Date().toISOString();
            const members = `SELECT job_id FROM pipeline_step_jobs WHERE run_id = ? AND step_attempt_id = ?`;
            this.finalizeExpiredPipelineJobs(`id IN (${members})`, [runId, attemptId], now);
            db.prepare(`
                UPDATE queue_jobs SET status = 'cancelled', completed_at = ?, updated_at = ?, lease_until = NULL
                WHERE id IN (${members}) AND ${PIPELINE_CLAIMS_CLOSED}
                  AND (status = 'queued' OR (status = 'running' AND lease_until < ?))
            `).run(now, now, runId, attemptId, now);
            const jobs = db.prepare(`
                SELECT status, error FROM pipeline_step_jobs WHERE run_id = ? AND step_attempt_id = ? ORDER BY job_index
            `).all(runId, attemptId);
            let outcome: PipelineStepOutcome;
            const failed = jobs.find((job) => job.status === 'failed');
            if (jobs.some((job) => job.status === null)) outcome = { status: 'pending' };
            else if (step.cancel_requested && jobs.some((job) => job.status !== 'done')) outcome = { status: 'cancelled' };
            else if (failed) outcome = { status: 'failed', error: String(failed.error || 'Pipeline job failed') };
            else if (jobs.some((job) => job.status !== 'done')) outcome = { status: 'failed', error: 'A pipeline job was cancelled before completion' };
            else {
                const outputs = db.prepare(`
                    SELECT r.file_rid FROM pipeline_step_jobs j JOIN pipeline_output_receipts r
                      ON r.job_id = j.job_id AND r.lease_attempt = j.lease_attempt
                    WHERE j.run_id = ? AND j.step_attempt_id = ? AND r.file_rid IS NOT NULL
                    ORDER BY j.job_index, r.output_index
                `).all(runId, attemptId) as Array<{ file_rid: string }>;
                outcome = outputs.length
                    ? { status: 'complete', fileRids: outputs.map((file) => file.file_rid) }
                    : { status: 'failed', error: 'Pipeline step produced no output files' };
            }
            db.exec('COMMIT');
            return outcome;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    private finalizeExpiredPipelineJobs(scope: string, keys: string[], now: string): void {
        this.open().prepare(`
            UPDATE queue_jobs SET status = 'failed', last_error = 'Worker lease expired on the final attempt',
                completed_at = ?, updated_at = ?, lease_until = NULL
            WHERE ${scope} AND status = 'running' AND lease_until < ? AND attempts >= max_attempts
                AND EXISTS (SELECT 1 FROM pipeline_step_jobs WHERE job_id = queue_jobs.id)
                AND NOT ${PIPELINE_CLAIMS_CLOSED}
        `).run(now, now, ...keys, now);
    }

    // ---- consumer side -------------------------------------------------------------------

    usesPipelineResults(processRid: string): boolean {
        return Boolean(this.open().prepare(`
            SELECT 1 FROM pipeline_step_jobs WHERE process_rid = ? LIMIT 1
        `).get(processRid));
    }

    reservePipelineOutput(claim: PipelineOutputClaim): 'reserved' | 'duplicate' | 'pending' | 'stale' {
        const { jobId, adapterId, leaseAttempt, processRid, outputIndex } = claim;
        const db = this.open();
        const reserved = db.prepare(`
            INSERT INTO pipeline_output_receipts (job_id, lease_attempt, output_index, run_id, step_attempt_id)
            SELECT id, attempts, ?, json_extract(payload_json, '$.pipeline_job.run_id'),
                json_extract(payload_json, '$.pipeline_job.step_attempt_id')
            FROM queue_jobs WHERE ${PIPELINE_OUTPUT_LEASE}
            ON CONFLICT DO NOTHING
        `).run(outputIndex, jobId, adapterId, leaseAttempt, new Date().toISOString(), processRid);
        if (Number(reserved.changes) > 0) return 'reserved';
        const existing = db.prepare(`
            SELECT r.file_rid FROM pipeline_output_receipts r WHERE r.job_id = ? AND r.lease_attempt = ? AND r.output_index = ?
            AND EXISTS (SELECT 1 FROM queue_jobs WHERE ${PIPELINE_OUTPUT_LEASE})
        `).get(jobId, leaseAttempt, outputIndex, jobId, adapterId, leaseAttempt, new Date().toISOString(), processRid);
        if (!existing) return 'stale';
        return existing.file_rid ? 'duplicate' : 'pending';
    }

    commitPipelineOutput(claim: PipelineOutputClaim, fileRid: string): boolean {
        const { jobId, adapterId, leaseAttempt, processRid, outputIndex } = claim;
        const result = this.open().prepare(`
            UPDATE pipeline_output_receipts SET file_rid = ?
            WHERE job_id = ? AND lease_attempt = ? AND output_index = ? AND file_rid IS NULL
            AND EXISTS (SELECT 1 FROM queue_jobs WHERE ${PIPELINE_OUTPUT_LEASE})
        `).run(fileRid, jobId, leaseAttempt, outputIndex, jobId, adapterId, leaseAttempt, new Date().toISOString(), processRid);
        return Number(result.changes) > 0;
    }

    claim(topic: string, adapterId: string, pipelineVersion?: number): ClaimedJob | null {
        const db = this.open();
        const now = new Date().toISOString();
        const leaseUntil = new Date(Date.now() + this.opts.leaseSeconds * 1000).toISOString();
        for (const queueName of [topic, `${topic}_batch`]) {
            db.exec('BEGIN IMMEDIATE');
            try {
                if (pipelineVersion === 1) this.finalizeExpiredPipelineJobs('queue = ?', [queueName], now);
                const candidates = db.prepare(`
                    SELECT id, payload_json, attempts, max_attempts, queue, process_rid, set_process_rid
                    FROM queue_jobs
                    WHERE queue = ? AND ((status = 'queued' AND next_retry_at <= ?) OR (status = 'running' AND lease_until < ?))
                    AND (json_type(payload_json, '$.pipeline_job') IS NULL OR json_extract(payload_json, '$.pipeline_job.version') = ?)
                    AND NOT ${PIPELINE_CLAIMS_CLOSED}
                    ORDER BY created_at ASC, id ASC LIMIT 50
                `).all(queueName, now, now, pipelineVersion === 1 ? 1 : null) as any[];
                let row: any = null;
                for (const candidate of candidates) {
                    const state = this.batchState(candidate.process_rid, candidate.set_process_rid);
                    if (state === 'cancelled') {
                        // Requeued after its batch was cancelled: finalize instead of running it.
                        db.prepare(`UPDATE queue_jobs SET status = 'cancelled', lease_until = NULL, claimed_by = NULL, claimed_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?`)
                            .run(now, now, candidate.id);
                        continue;
                    }
                    if (state === 'paused') continue;
                    row = candidate;
                    break;
                }
                if (!row) {
                    db.exec('COMMIT');
                    continue;
                }
                db.prepare(`UPDATE queue_jobs SET status = 'running', claimed_by = ?, claimed_at = ?, lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`)
                    .run(adapterId, now, leaseUntil, now, row.id);
                db.exec('COMMIT');
                const payload = JSON.parse(row.payload_json);
                const pipeline = payload?.pipeline_job;
                if (pipeline) delete payload.pipeline_job;
                return {
                    id: row.id,
                    queue: row.queue,
                    payload,
                    attempts: Number(row.attempts || 0) + 1,
                    max_attempts: Number(row.max_attempts || 3),
                    ...(pipeline ? { pipeline } : {}),
                };
            } catch (error) {
                try { db.exec('ROLLBACK'); } catch { /* ignore */ }
                throw error;
            }
        }
        return null;
    }

    heartbeat(jobId: number, adapterId: string, leaseAttempt?: number): boolean {
        const now = new Date().toISOString();
        const leaseUntil = new Date(Date.now() + this.opts.leaseSeconds * 1000).toISOString();
        const result = this.open().prepare(`UPDATE queue_jobs SET lease_until = ?, updated_at = ? WHERE ${LEASE_OWNER}`)
            .run(leaseUntil, now, jobId, adapterId, leaseAttempt ?? null, now);
        return Number(result.changes) > 0;
    }

    complete(jobId: number, adapterId: string, leaseAttempt?: number): boolean {
        const db = this.open();
        const now = new Date().toISOString();
        const owner = [jobId, adapterId, leaseAttempt ?? null, now];
        const job = db.prepare(`SELECT set_process_rid FROM queue_jobs WHERE ${LEASE_OWNER}`).get(...owner) as any;
        if (!job) return false;
        const result = db.prepare(`UPDATE queue_jobs SET status = 'done', lease_until = NULL, completed_at = ?, updated_at = ? WHERE ${LEASE_OWNER}
            AND NOT EXISTS (SELECT 1 FROM pipeline_output_receipts r WHERE r.job_id = queue_jobs.id AND r.lease_attempt = queue_jobs.attempts AND r.file_rid IS NULL)`)
            .run(now, now, ...owner);
        if (Number(result.changes) <= 0) return false;
        if (!job.set_process_rid) {
            // Single jobs need no history for the batch failure statistics.
            db.prepare('DELETE FROM queue_jobs WHERE id = ?').run(jobId);
            return true;
        }
        if (!this.hasActiveBatchJobs(job.set_process_rid)) this.cleanupBatchTerminalRows(job.set_process_rid);
        return true;
    }

    fail(jobId: number, errorMessage: string, adapterId: string, leaseAttempt?: number): FailResult | false {
        const db = this.open();
        const now = new Date().toISOString();
        const owner = [jobId, adapterId, leaseAttempt ?? null, now];
        const row = db.prepare(`SELECT attempts, max_attempts, process_rid, set_process_rid, payload_json,
            json_type(payload_json, '$.pipeline_job') AS pipeline_job FROM queue_jobs WHERE ${LEASE_OWNER}`)
            .get(...owner) as any;
        if (!row) return false;
        if (this.isCancelled(row.process_rid, row.set_process_rid)) {
            const result = db.prepare(`UPDATE queue_jobs SET status = 'cancelled', lease_until = NULL, claimed_by = NULL, claimed_at = NULL, completed_at = ?, updated_at = ? WHERE ${LEASE_OWNER}`)
                .run(now, now, ...owner);
            return Number(result.changes) > 0 && { ok: true, permanent: false, cancelled: true };
        }
        const attempts = Number(row.attempts || 0);
        const maxAttempts = Number(row.max_attempts || 3);
        const message = String(errorMessage || 'processing failed');
        if (attempts < maxAttempts) {
            const backoffMs = Math.min(500 * 2 ** Math.max(0, attempts - 1), 30000);
            const result = db.prepare(`UPDATE queue_jobs SET status = 'queued', lease_until = NULL, claimed_by = NULL, claimed_at = NULL, next_retry_at = ?, last_error = ?, updated_at = ? WHERE ${LEASE_OWNER}`)
                .run(new Date(Date.now() + backoffMs).toISOString(), message, now, ...owner);
            return Number(result.changes) > 0 && { ok: true, permanent: false };
        }
        const result = db.prepare(`UPDATE queue_jobs SET status = 'failed', lease_until = NULL, claimed_by = NULL, claimed_at = NULL, last_error = ?, completed_at = ?, updated_at = ? WHERE ${LEASE_OWNER}`)
            .run(message, now, now, ...owner);
        if (Number(result.changes) <= 0) return false;
        const batchRid = row.set_process_rid;
        if (batchRid && !row.pipeline_job) {
            const abort = this.checkBatchAutoAbort(batchRid, row.payload_json);
            if (abort) {
                let userId: string | null = null;
                try { userId = JSON.parse(row.payload_json || '{}').userId ?? null; } catch { /* ignore */ }
                return { ok: true, permanent: true, batch_aborted: true, abort_reason: abort.reason, batch_rid: batchRid, userId, abort_detail: abort };
            }
        }
        return { ok: true, permanent: true };
    }

    private checkBatchAutoAbort(batchRid: string, payloadJson: string): { reason: string; [k: string]: unknown } | null {
        const db = this.open();
        let options: any = {};
        try { options = JSON.parse(payloadJson || '{}')?.queue_options || {}; } catch { /* ignore */ }
        const maxConsecutive = Number(options.abort_consecutive || this.opts.batchAbortConsecutive || 5);
        const maxPercent = Number(options.abort_percent || this.opts.batchAbortPercent || 50);
        const stats = db.prepare(`
            SELECT SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count, COUNT(*) AS total_count
            FROM queue_jobs WHERE set_process_rid = ? AND status IN ('done', 'failed', 'cancelled')
        `).get(batchRid) as any;
        if (stats && stats.total_count > 0) {
            const failPercent = (stats.failed_count / stats.total_count) * 100;
            if (failPercent >= maxPercent) {
                this.cancelBatch(batchRid);
                return { reason: 'failure_threshold', failed_percent: Math.round(failPercent) };
            }
        }
        const recent = db.prepare(`
            SELECT status FROM queue_jobs WHERE set_process_rid = ? AND status IN ('done', 'failed') AND completed_at IS NOT NULL
            ORDER BY completed_at DESC LIMIT ?
        `).all(batchRid, maxConsecutive) as any[];
        if (recent.length >= maxConsecutive && recent.every((r) => r.status === 'failed')) {
            this.cancelBatch(batchRid);
            return { reason: 'consecutive_failures', count: maxConsecutive };
        }
        return null;
    }

    // ---- batch control -------------------------------------------------------------------

    private hasActiveBatchJobs(processRid: string): boolean {
        const row = this.open().prepare(`SELECT COUNT(*) AS count FROM queue_jobs WHERE set_process_rid = ? AND status IN ('queued', 'running')`).get(processRid) as any;
        return Number(row?.count || 0) > 0;
    }

    hasActiveJobsFor(rid: string): boolean {
        const row = this.open().prepare(`SELECT id FROM queue_jobs WHERE (process_rid = ? OR set_process_rid = ?) AND status IN ('queued', 'running') LIMIT 1`).get(rid, rid);
        return Boolean(row);
    }

    private cleanupBatchTerminalRows(processRid: string): void {
        const db = this.open();
        db.prepare(`DELETE FROM queue_jobs WHERE set_process_rid = ? AND status IN ('done', 'cancelled')`).run(processRid);
        if (this.opts.keepFailedMinutes <= 0) {
            db.prepare(`DELETE FROM queue_jobs WHERE set_process_rid = ? AND status = 'failed'`).run(processRid);
        } else {
            const cutoff = new Date(Date.now() - this.opts.keepFailedMinutes * 60000).toISOString();
            db.prepare(`DELETE FROM queue_jobs WHERE set_process_rid = ? AND status = 'failed' AND updated_at < ?`).run(processRid, cutoff);
        }
    }

    /** Deletes queued (not running) jobs of a process or batch. */
    drainByProcess(processRid: string): number {
        const result = this.open().prepare(`DELETE FROM queue_jobs WHERE status = 'queued' AND (process_rid = ? OR set_process_rid = ?)`).run(processRid, processRid);
        return Number(result.changes || 0);
    }

    pauseBatch(processRid: string): { status: string; process_rid: string; deleted: number } {
        this.setBatchState(processRid, 'paused');
        return { status: 'paused', process_rid: processRid, deleted: this.drainByProcess(processRid) };
    }

    resumeBatch(processRid: string): { status: string; process_rid: string } {
        this.setBatchState(processRid, null);
        return { status: 'running', process_rid: processRid };
    }

    cancelBatch(processRid: string): { status: string; process_rid: string; deleted: number; cleaned: unknown } {
        this.setBatchState(processRid, 'cancelled');
        const deleted = this.drainByProcess(processRid);
        let cleaned = null;
        if (!this.hasActiveBatchJobs(processRid)) {
            this.cleanupBatchTerminalRows(processRid);
            cleaned = true;
        }
        return { status: 'cancelled', process_rid: processRid, deleted, cleaned };
    }

    cancelJob(jobId: number): boolean {
        const now = new Date().toISOString();
        const result = this.open().prepare(`UPDATE queue_jobs SET status = 'cancelled', lease_until = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`)
            .run(now, now, jobId);
        return Number(result.changes) > 0;
    }

    /** The payload of a job (for the routes that must know which run it belongs to). */
    payloadOf(jobId: number): any | null {
        const row = this.open().prepare('SELECT payload_json FROM queue_jobs WHERE id = ?').get(jobId) as { payload_json: string } | undefined;
        if (!row) return null;
        try { return JSON.parse(row.payload_json); } catch { return null; }
    }

    getJob(jobId: number): any | null {
        const row = this.open().prepare(`SELECT id, queue, payload_json, process_rid, set_process_rid, status, attempts, created_at, updated_at, completed_at FROM queue_jobs WHERE id = ?`).get(jobId) as any;
        if (!row) return null;
        const { payload_json: _payload, ...rest } = row;
        return rest;
    }

    /** Deletes every job of a topic and its batch twin. */
    flush(topic: string): { deleted: number } {
        const result = this.open().prepare('DELETE FROM queue_jobs WHERE queue = ? OR queue = ?').run(topic, `${topic}_batch`);
        return { deleted: Number(result.changes || 0) };
    }

    /**
     * Active (queued/running) jobs grouped by batch for the jobs panel. Internal thumbnail jobs
     * are hidden. `userRid` limits the list to that user's jobs (null = everyone, for admins).
     */
    activeJobs(userRid: string | null): any[] {
        const db = this.open();
        const rows = db.prepare(`
            SELECT id, queue, payload_json, process_rid, set_process_rid, status, attempts, claimed_by, created_at, updated_at
            FROM queue_jobs WHERE status IN ('queued', 'running') ORDER BY created_at ASC LIMIT 200
        `).all() as any[];
        const batches: Record<string, any> = {};
        for (const row of rows) {
            if (this.isCancelled(row.process_rid, row.set_process_rid)) {
                const now = new Date().toISOString();
                db.prepare(`UPDATE queue_jobs SET status = 'cancelled', lease_until = NULL, claimed_by = NULL, claimed_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?`)
                    .run(now, now, row.id);
                continue;
            }
            let payload: any = null;
            try { payload = JSON.parse(row.payload_json); } catch { /* ignore */ }
            if (payload && isThumbnailPayload(payload)) continue;
            if (payload?.role === 'semantic_search') continue; // searches are not jobs for the jobs panel
            if (userRid && payload?.userId !== userRid) continue;
            let serviceId = payload?.service?.id || payload?.topic?.id || row.queue || '';
            serviceId = String(serviceId).replace(/_batch$/, '');
            const key = row.set_process_rid || row.process_rid || `job_${row.id}`;
            if (!batches[key]) {
                batches[key] = {
                    rid: key,
                    set_process: row.set_process_rid,
                    process_rid: row.process_rid,
                    queue: row.queue,
                    service_id: serviceId,
                    status: 'running',
                    total_files: 0,
                    processed_files: 0,
                    queued_files: 0,
                    running_files: 0,
                };
            }
            batches[key].total_files += 1;
            if (row.status === 'queued') batches[key].queued_files += 1;
            if (row.status === 'running') batches[key].running_files += 1;
        }
        return Object.values(batches);
    }

    /** The user that started a job or batch, from its payload. */
    ownerOf(rid: string): string | null {
        const jobMatch = /^job_(\d+)$/.exec(rid);
        const row = jobMatch
            ? this.open().prepare('SELECT payload_json FROM queue_jobs WHERE id = ?').get(Number(jobMatch[1])) as any
            : this.open().prepare('SELECT payload_json FROM queue_jobs WHERE process_rid = ? OR set_process_rid = ? LIMIT 1').get(rid, rid) as any;
        if (!row) return null;
        try { return JSON.parse(row.payload_json).userId ?? null; } catch { return null; }
    }

    dismiss(rid: string): boolean {
        const now = new Date().toISOString();
        const jobMatch = /^job_(\d+)$/.exec(rid);
        if (jobMatch) return this.cancelJob(Number(jobMatch[1]));
        const result = this.open().prepare(`UPDATE queue_jobs SET status = 'cancelled', lease_until = NULL, completed_at = ?, updated_at = ? WHERE (process_rid = ? OR set_process_rid = ?) AND status IN ('queued', 'running')`)
            .run(now, now, rid, rid);
        return Number(result.changes) > 0;
    }

    // ---- sweeper -------------------------------------------------------------------------

    cleanupOlderThan(minutes: number, statuses: string[]): number {
        const valid = statuses.map((s) => s.toLowerCase()).filter((s) => JOB_STATUSES.has(s) && s !== 'running');
        if (!valid.length || !(minutes > 0)) return 0;
        const cutoff = new Date(Date.now() - minutes * 60000).toISOString();
        const result = this.open().prepare(`DELETE FROM queue_jobs WHERE status IN (${valid.map(() => '?').join(', ')}) AND updated_at < ?`).run(...valid, cutoff);
        return Number(result.changes || 0);
    }

    private sweepOnce(log: (m: string) => void): void {
        if (this.sweeperRunning) return;
        this.sweeperRunning = true;
        try {
            const doneCancelled = this.cleanupOlderThan(this.opts.sweeperDoneCancelledMinutes, ['done', 'cancelled']);
            const failed = this.cleanupOlderThan(this.opts.keepFailedMinutes, ['failed']);
            // Batch states nobody refers to any more.
            this.open().prepare(`DELETE FROM batch_state WHERE updated_at < ? AND process_rid NOT IN (SELECT DISTINCT set_process_rid FROM queue_jobs WHERE set_process_rid IS NOT NULL)`)
                .run(new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString());
            if (doneCancelled + failed > 0) log(`Queue sweeper removed ${doneCancelled} done/cancelled and ${failed} failed jobs`);
        } catch (error) {
            log(`Queue sweeper failed: ${(error as Error).message}`);
        } finally {
            this.sweeperRunning = false;
        }
    }

    startSweeper(log: (m: string) => void): void {
        if (!this.opts.sweeperEnabled || this.sweeperTimer) return;
        const seconds = this.opts.sweeperIntervalSeconds > 0 ? this.opts.sweeperIntervalSeconds : 300;
        this.sweeperTimer = setInterval(() => this.sweepOnce(log), seconds * 1000);
        this.sweeperTimer.unref();
        this.sweepOnce(log);
    }

    stopSweeper(): void {
        if (this.sweeperTimer) clearInterval(this.sweeperTimer);
        this.sweeperTimer = null;
    }
}
