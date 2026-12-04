import { randomUUID } from 'node:crypto';
import type { JobQueue, PipelineDispatchJob } from '../queue/queue.ts';

export interface PipelineStep {
    serviceId: string;
    taskId: string;
    params: Record<string, unknown>;
    modelId?: string;
}

export interface PipelineRunSpec {
    definitionId: string;
    projectRid: string;
    userRid: string;
    sourceRids: string[];
    steps: PipelineStep[];
}

export interface PipelineRun extends PipelineRunSpec {
    id: string;
    status: 'running' | 'draining' | 'cancelled' | 'failed' | 'complete';
    inputIndex: number;
    stepIndex: number;
    inputRids: string[];
    attemptId: string;
    error: string | null;
}

interface StoredRun extends PipelineRun {
    revision: number;
}

export class PipelineRuns {
    private readonly reconciliations = new Map<string, Promise<PipelineRun | null>>();
    private readonly queue: JobQueue;
    // The project process must be reused if preparation is replayed with the same attempt ID.
    private readonly prepare: (run: PipelineRun) => Promise<readonly PipelineDispatchJob[]>;

    constructor(queue: JobQueue, prepare: PipelineRuns['prepare']) {
        this.queue = queue;
        this.prepare = prepare;
        this.queue.open().exec(`
            CREATE TABLE IF NOT EXISTS pipeline_runs (
                id TEXT PRIMARY KEY,
                revision INTEGER NOT NULL DEFAULT 0,
                data TEXT NOT NULL
            )
        `);
    }

    start(spec: PipelineRunSpec): PipelineRun {
        if (!spec.sourceRids.length || !spec.steps.length) throw new Error('A pipeline run needs inputs and steps');
        const run: PipelineRun = {
            ...structuredClone(spec), id: randomUUID(), attemptId: randomUUID(), status: 'running',
            inputIndex: 0, stepIndex: 0, inputRids: [spec.sourceRids[0]], error: null,
        };
        this.queue.open().prepare('INSERT INTO pipeline_runs (id, data) VALUES (?, ?)').run(run.id, JSON.stringify(run));
        return run;
    }

    get(id: string): PipelineRun | null {
        const current = this.read(id);
        if (!current) return null;
        const { revision: _revision, ...run } = current;
        return run;
    }

    activeIds(): string[] {
        const rows = this.queue.open().prepare(`
            SELECT id FROM pipeline_runs WHERE json_extract(data, '$.status') IN ('running', 'draining')
        `).all() as Array<{ id: string }>;
        return rows.map(({ id }) => id);
    }

    listFor(projectRid: string, userRid: string): PipelineRun[] {
        return this.queue.open().prepare(`
            SELECT data FROM pipeline_runs WHERE json_extract(data, '$.projectRid') = ?
                AND json_extract(data, '$.userRid') = ? ORDER BY rowid DESC
        `).all(projectRid, userRid).map(({ data }) => JSON.parse(String(data)));
    }

    cancel(id: string): boolean {
        const db = this.queue.open();
        db.exec('BEGIN IMMEDIATE');
        try {
            const run = this.read(id);
            const stopped = run?.status === 'running' && this.update(run, { status: 'draining' });
            if (stopped) this.queue.cancelPipelineStep(id, run.attemptId);
            db.exec('COMMIT');
            return stopped;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    async resume(id: string, userRid: string, validate: (run: PipelineRun) => Promise<void>): Promise<boolean> {
        const run = this.read(id);
        if (!run || run.userRid !== userRid || (run.status !== 'failed' && run.status !== 'cancelled')) return false;
        await validate(run);
        return this.update(run, { status: 'running', error: null, attemptId: randomUUID() });
    }

    reconcile(id: string): Promise<PipelineRun | null> {
        const pending = this.reconciliations.get(id);
        if (pending) return pending;
        const work = this.reconcileRun(id).finally(() => this.reconciliations.delete(id));
        this.reconciliations.set(id, work);
        return work;
    }

    private async reconcileRun(id: string): Promise<PipelineRun | null> {
        const run = this.read(id);
        if (!run || (run.status !== 'running' && run.status !== 'draining')) return this.get(id);
        const outcome = this.queue.pipelineStepOutcome(id, run.attemptId);
        if (outcome?.status === 'complete') {
            const lastStep = run.stepIndex + 1 === run.steps.length;
            const nextInput = lastStep ? run.inputIndex + 1 : run.inputIndex;
            const complete = nextInput === run.sourceRids.length;
            this.update(run, {
                status: complete ? 'complete' : run.status === 'draining' ? 'cancelled' : 'running',
                inputIndex: nextInput,
                stepIndex: lastStep ? 0 : run.stepIndex + 1,
                inputRids: complete ? [] : lastStep ? [run.sourceRids[nextInput]] : outcome.fileRids,
                attemptId: randomUUID(),
            });
        } else if (outcome?.status === 'failed') {
            this.update(run, { status: 'failed', error: outcome.error });
        } else if (outcome?.status === 'cancelled' || (!outcome && run.status === 'draining')) {
            this.update(run, { status: 'cancelled' });
        } else if (!outcome) {
            let jobs: readonly PipelineDispatchJob[];
            try {
                jobs = await this.prepare(run);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                this.update(run, { status: 'failed', error: reason || 'Could not prepare pipeline step' });
                return this.get(id);
            }
            if (!jobs.length) this.update(run, { status: 'failed', error: 'Pipeline step has no jobs to dispatch' });
            else this.queue.publishPipelineStep({ version: 1, run_id: id, step_attempt_id: run.attemptId }, jobs,
                () => this.read(id)?.revision === run.revision);
        }
        return this.get(id);
    }

    private read(id: string): StoredRun | null {
        const row = this.queue.open().prepare('SELECT data, revision FROM pipeline_runs WHERE id = ?').get(id) as
            { data: string; revision: number } | undefined;
        return row ? { ...JSON.parse(row.data), revision: row.revision } : null;
    }

    private update(current: StoredRun, patch: Partial<PipelineRun>): boolean {
        const { revision, ...run } = current;
        const result = this.queue.open().prepare(`
            UPDATE pipeline_runs SET data = ?, revision = revision + 1 WHERE id = ? AND revision = ?
        `).run(JSON.stringify({ ...run, ...patch }), current.id, revision);
        return Number(result.changes) > 0;
    }
}
