// The SQLite job queue: claiming, leases, retries, batch control and auto-abort.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobQueue } from '../../src/modules/queue/queue.ts';

function makeQueue(overrides: Partial<ConstructorParameters<typeof JobQueue>[0]> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdq-'));
    return new JobQueue({
        dbPath: path.join(dir, 'queue.sqlite'),
        maxAttempts: 3,
        leaseSeconds: 120,
        keepFailedMinutes: 1440,
        sweeperEnabled: false,
        sweeperIntervalSeconds: 300,
        sweeperDoneCancelledMinutes: 60,
        batchAbortConsecutive: 5,
        batchAbortPercent: 50,
        ...overrides,
    });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('claim takes the plain queue before the batch queue, once', () => {
    const q = makeQueue();
    q.publish('svc_batch', { n: 1 });
    q.publish('svc', { n: 2 });
    const first = q.claim('svc', 'a')!;
    assert.equal(first.queue, 'svc');
    assert.deepEqual(first.payload, { n: 2 });
    assert.equal(first.attempts, 1);
    const second = q.claim('svc', 'b')!;
    assert.equal(second.queue, 'svc_batch');
    assert.equal(q.claim('svc', 'c'), null);
    assert.equal(q.complete(first.id, 'b'), false, 'only the claiming adapter completes');
    assert.equal(q.complete(first.id, 'a'), true);
    assert.equal(q.heartbeat(second.id, 'b'), true);
    q.close();
});

test('failures retry with backoff, then fail permanently', async () => {
    const q = makeQueue({ maxAttempts: 2 });
    q.publish('svc', { n: 1 });
    let job = q.claim('svc', 'a')!;
    assert.deepEqual(q.fail(job.id, 'x', 'a'), { ok: true, permanent: false });
    assert.equal(q.claim('svc', 'a'), null, 'backing off');
    await sleep(600);
    job = q.claim('svc', 'a')!;
    assert.equal(job.attempts, 2);
    assert.deepEqual(q.fail(job.id, 'y', 'a'), { ok: true, permanent: true });
    assert.equal(q.claim('svc', 'a'), null);
    q.close();
});

test('only pipeline-aware workers claim pipeline jobs, and stale leases cannot report status', (t) => {
    const q = makeQueue();
    t.after(() => q.close());
    const pipeline = { version: 1 as const, run_id: 'run', step_attempt_id: 'step-attempt' };
    const message = { n: 1, process: { '@rid': '#5:1' } };
    const [id] = q.publishPipelineStep(pipeline, [{ queue: 'svc', message }]);
    const legacy = q.publish('svc', { n: 2 });
    assert.equal(q.claim('svc', 'legacy')?.id, legacy);
    assert.equal(q.claim('svc', 'legacy', 2), null);

    const first = q.claim('svc', 'same-worker', 1)!;
    assert.equal(first.id, id);
    assert.deepEqual(first.pipeline, pipeline);
    assert.deepEqual(first.payload, message);
    assert.equal(q.complete(id, 'same-worker'), false);

    q.open().prepare('UPDATE queue_jobs SET lease_until = ? WHERE id = ?').run('2000-01-01', id);
    assert.equal(q.heartbeat(id, 'same-worker', first.attempts), false);
    const second = q.claim('svc', 'same-worker', 1)!;
    assert.equal(second.id, id);
    assert.equal(second.attempts, first.attempts + 1);
    assert.equal(q.complete(id, 'same-worker', first.attempts), false);
    assert.equal(q.fail(id, 'stale', 'same-worker', first.attempts), false);
    assert.equal(q.heartbeat(id, 'same-worker', second.attempts), true);
    assert.equal(q.complete(id, 'same-worker', second.attempts), true);
});

test('permanent pipeline failure stops claims immediately and lets active jobs settle', (t) => {
    const q = makeQueue({ maxAttempts: 1 });
    t.after(() => q.close());
    const pipeline = { version: 1 as const, run_id: 'run', step_attempt_id: 'step-attempt' };
    q.publishPipelineStep(pipeline, Array.from({ length: 3 }, () => ({
        queue: 'svc_batch', message: { process: { '@rid': '#2:2' }, set_process: '#2:2' },
    })));
    const job = q.claim('svc', 'worker', 1)!;
    const active = q.claim('svc', 'other-worker', 1)!;
    assert.deepEqual(q.fail(job.id, 'failed page', 'worker', job.attempts), { ok: true, permanent: true });
    assert.equal(q.cancelPipelineStep('run', 'step-attempt'), false, 'a later cancel must not hide a permanent failure');
    assert.equal(q.claim('svc', 'worker', 1), null);
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'pending' });
    assert.equal(q.heartbeat(active.id, 'other-worker', active.attempts), true);
    assert.equal(q.complete(active.id, 'other-worker', active.attempts), true);
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'failed', error: 'failed page' });
});

test('a pipeline checkpoint survives reopening and excludes files from superseded leases', (t) => {
    const q = makeQueue();
    t.after(() => q.close());
    const pipeline = { version: 1 as const, run_id: 'run', step_attempt_id: 'step-attempt' };
    const processRid = '#2:2';
    const jobs = [1, 2].map((n) => ({ queue: 'svc', message: { n, process: { '@rid': processRid } } }));
    assert.throws(() => q.publishPipelineStep(pipeline, [...jobs, { queue: 'svc', message: {} }]), /process ID/);
    assert.equal(q.claim('svc', 'worker', 1), null, 'a failed dispatch must not publish the first jobs');
    const ids = q.publishPipelineStep(pipeline, jobs);
    const save = (job: NonNullable<ReturnType<JobQueue['claim']>>, fileRid: string) => {
        const claim = { jobId: job.id, adapterId: 'worker', processRid, leaseAttempt: job.attempts, outputIndex: 1 };
        assert.equal(q.reservePipelineOutput(claim), 'reserved');
        assert.equal(q.commitPipelineOutput(claim, fileRid), true);
    };
    const first = q.claim('svc', 'worker', 1)!;
    const second = q.claim('svc', 'worker', 1)!;
    save(second, '#6:2');
    assert.equal(q.complete(second.id, 'worker', second.attempts), true);
    save(first, '#6:3');
    q.close();
    assert.deepEqual(q.publishPipelineStep(pipeline, jobs), ids);
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'pending' });
    q.open().prepare('UPDATE queue_jobs SET lease_until = ? WHERE id = ?').run('2000-01-01', first.id);
    const retry = q.claim('svc', 'worker', 1)!;
    assert.equal(retry.id, first.id);
    save(retry, '#6:1');
    assert.equal(q.complete(retry.id, 'worker', retry.attempts), true);
    q.close();
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'complete', fileRids: ['#6:1', '#6:2'] });
    assert.equal(q.claim('svc', 'worker', 1), null);
});

test('cancel drains active leases without reclaiming them, and a new attempt starts independently', (t) => {
    const q = makeQueue({ maxAttempts: 1 });
    t.after(() => q.close());
    const pipeline = { version: 1 as const, run_id: 'run', step_attempt_id: 'step-attempt' };
    const jobs = [1, 2].map((n) => ({ queue: 'svc', message: { n, process: { '@rid': '#2:2' } } }));
    q.publishPipelineStep(pipeline, jobs);
    const active = q.claim('svc', 'worker', 1)!;
    assert.equal(q.cancelPipelineStep('run', 'step-attempt'), true);
    q.close();
    assert.equal(q.claim('svc', 'worker', 1), null);
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'pending' });
    q.open().prepare('UPDATE queue_jobs SET lease_until = ? WHERE id = ?').run('2000-01-01', active.id);
    assert.deepEqual(q.pipelineStepOutcome('run', 'step-attempt'), { status: 'cancelled' });

    q.publishPipelineStep({ ...pipeline, step_attempt_id: 'resume' }, jobs);
    const lost = q.claim('svc', 'worker', 1)!;
    q.open().prepare('UPDATE queue_jobs SET lease_until = ? WHERE id = ?').run('2000-01-01', lost.id);
    assert.equal(q.claim('svc', 'worker', 1), null, 'exhaustion closes the claim gate before a sibling starts');
    assert.deepEqual(q.pipelineStepOutcome('run', 'resume'), { status: 'failed', error: 'Worker lease expired on the final attempt' });
});

test('a drained manual cancellation preserves a completed checkpoint but never accepts an empty step', (t) => {
    const q = makeQueue();
    t.after(() => q.close());
    const processRid = '#2:2';
    const dispatch = (step_attempt_id: string) => q.publishPipelineStep({ version: 1, run_id: 'run', step_attempt_id }, [
        { queue: 'svc', message: { process: { '@rid': processRid } } },
    ]);
    dispatch('output');
    const job = q.claim('svc', 'worker', 1)!;
    q.cancelPipelineStep('run', 'output');
    const output = { jobId: job.id, adapterId: 'worker', processRid, leaseAttempt: job.attempts, outputIndex: 1 };
    assert.equal(q.reservePipelineOutput(output), 'reserved');
    assert.equal(q.commitPipelineOutput(output, '#6:1'), true);
    assert.equal(q.complete(job.id, 'worker', job.attempts), true);
    assert.deepEqual(q.pipelineStepOutcome('run', 'output'), { status: 'complete', fileRids: ['#6:1'] });
    dispatch('empty');
    const empty = q.claim('svc', 'worker', 1)!;
    assert.equal(q.complete(empty.id, 'worker', empty.attempts), true);
    assert.deepEqual(q.pipelineStepOutcome('run', 'empty'), { status: 'failed', error: 'Pipeline step produced no output files' });
});

test('per-message max_attempts override', () => {
    const q = makeQueue();
    q.publish('svc', { queue_options: { max_attempts: 1 } });
    const job = q.claim('svc', 'a')!;
    assert.equal(job.max_attempts, 1);
    assert.equal((q.fail(job.id, 'x', 'a') as any).permanent, true);
    q.close();
});

test('pause and cancel survive a reopen of the queue file', () => {
    const q = makeQueue();
    for (let i = 0; i < 3; i += 1) q.publish('svc_batch', { set_process: '#1:1', process: { '@rid': '#1:1' }, userId: '#9:9' });
    const running = q.claim('svc', 'a')!;
    assert.equal(q.pauseBatch('#1:1').deleted, 2);
    q.close();
    // Reopen: the cancel state must still be known (it was in memory before).
    q.cancelBatch('#1:1');
    q.close();
    const result = q.fail(running.id, 'late', 'a');
    assert.deepEqual(result, { ok: true, permanent: false, cancelled: true });
    q.close();
});

test('active jobs are grouped per batch, filtered per user, without thumbnails', () => {
    const q = makeQueue();
    q.publish('svc_batch', { set_process: '#1:1', process: { '@rid': '#1:1' }, userId: '#9:9', service: { id: 'svc' } });
    q.publish('svc_batch', { set_process: '#1:1', process: { '@rid': '#1:1' }, userId: '#9:9', service: { id: 'svc' } });
    q.publish('md-thumbnailer', { userId: '#9:9', service: { id: 'md-thumbnailer' } });
    q.publish('other', { userId: '#8:8', service: { id: 'other' } });
    const mine = q.activeJobs('#9:9');
    assert.equal(mine.length, 1);
    assert.equal(mine[0].rid, '#1:1');
    assert.equal(mine[0].total_files, 2);
    assert.equal(mine[0].service_id, 'svc');
    assert.equal(q.activeJobs(null).length, 2);
    assert.equal(q.ownerOf('#1:1'), '#9:9');
    q.close();
});

test('a batch is aborted after consecutive permanent failures', () => {
    const q = makeQueue({ maxAttempts: 1, batchAbortConsecutive: 2, batchAbortPercent: 101 });
    for (let i = 0; i < 4; i += 1) q.publish('svc_batch', { set_process: '#2:2', process: { '@rid': '#2:2' }, userId: '#9:9' });
    const a = q.claim('svc', 'x')!;
    assert.equal((q.fail(a.id, 'e', 'x') as any).batch_aborted, undefined);
    const b = q.claim('svc', 'x')!;
    const result = q.fail(b.id, 'e', 'x') as any;
    assert.equal(result.batch_aborted, true);
    assert.equal(result.abort_reason, 'consecutive_failures');
    assert.equal(result.userId, '#9:9');
    assert.equal(q.claim('svc', 'x'), null, 'remaining jobs were cancelled');
    q.close();
});

test('flush and dismiss', () => {
    const q = makeQueue();
    q.publish('svc', { a: 1 });
    q.publish('svc_batch', { a: 2 });
    assert.deepEqual(q.flush('svc'), { deleted: 2 });
    const id = q.publish('svc', { a: 3 });
    assert.equal(q.dismiss(`job_${id}`), true);
    assert.equal(q.claim('svc', 'x'), null);
    q.close();
});
