import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobQueue } from '../../src/modules/queue/queue.ts';
import { PipelineRuns, type PipelineRun } from '../../src/modules/pipelines/runs.ts';

function setup(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-runs-'));
    const queue = new JobQueue({
        dbPath: path.join(dir, 'queue.sqlite'), maxAttempts: 1, leaseSeconds: 120, keepFailedMinutes: 10,
        sweeperEnabled: false, sweeperIntervalSeconds: 60, sweeperDoneCancelledMinutes: 10,
        batchAbortConsecutive: 5, batchAbortPercent: 50,
    });
    t.after(() => {
        queue.close();
        fs.unlinkSync(path.join(dir, 'queue.sqlite'));
        fs.rmdirSync(dir);
    });
    const processRid = '#5:1';
    const prepare = async (run: PipelineRun) => [{ queue: 'svc', message: { process: { '@rid': processRid }, inputs: run.inputRids } }];
    const spec = {
        definitionId: 'recipe', projectRid: '#2:1', userRid: '#9:1', sourceRids: ['#6:1', '#6:2'],
        steps: [
            { serviceId: 'svc', taskId: 'split', params: { keep: true } },
            { serviceId: 'svc', taskId: 'merge', params: {} },
        ],
    };
    const claim = () => {
        const job = queue.claim('svc', 'worker', 1);
        assert.ok(job);
        return job;
    };
    const save = (job: ReturnType<typeof claim>, fileRid: string, outputIndex = 1) => {
        const output = { jobId: job.id, adapterId: 'worker', leaseAttempt: job.attempts, processRid, outputIndex };
        assert.equal(queue.reservePipelineOutput(output), 'reserved');
        assert.equal(queue.commitPipelineOutput(output, fileRid), true);
    };
    const complete = (job: ReturnType<typeof claim>) => assert.equal(queue.complete(job.id, 'worker', job.attempts), true);
    return { queue, prepare, spec, claim, save, complete };
}

test('a recovered run consumes only the current input and advances on a durable checkpoint', async (t) => {
    const { queue, prepare, spec, claim, save, complete } = setup(t);
    let runs = new PipelineRuns(queue, prepare);
    const { id } = runs.start(spec);
    spec.steps[0].params.keep = false;
    await runs.reconcile(id);
    const split = claim();
    assert.deepEqual(split.payload.inputs, ['#6:1']);
    save(split, '#7:1');
    save(split, '#7:2', 2);
    await runs.reconcile(id);
    assert.equal(queue.claim('svc', 'worker', 1), null, 'files alone must not advance the cursor');
    complete(split);
    queue.close();
    runs = new PipelineRuns(queue, prepare);
    assert.deepEqual(runs.activeIds(), [id]);
    await runs.reconcile(id);
    assert.equal(runs.get(id)?.steps[0].params.keep, true, 'uses the frozen definition');
    await runs.reconcile(id);
    const merge = claim();
    assert.deepEqual(merge.payload.inputs, ['#7:1', '#7:2']);
    assert.equal(queue.claim('svc', 'worker', 1), null);
    save(merge, '#8:1');
    complete(merge);
    await runs.reconcile(id);
    await runs.reconcile(id);
    const next = claim();
    assert.deepEqual(next.payload.inputs, ['#6:2']);
    assert.equal(runs.get(id)?.stepIndex, 0);
    save(next, '#7:3');
    complete(next);
    await runs.reconcile(id);
    await runs.reconcile(id);
    const final = claim();
    save(final, '#8:2');
    complete(final);
    assert.equal((await runs.reconcile(id))?.status, 'complete');
    assert.deepEqual(runs.activeIds(), []);
});

test('cancel during preparation does not enqueue jobs, and Resume rechecks access and files', async (t) => {
    const { queue, prepare, spec, claim } = setup(t);
    let release: () => void = () => {};
    const preparing = new Promise<void>((resolve) => { release = resolve; });
    const runs = new PipelineRuns(queue, async (run) => {
        await preparing;
        return prepare(run);
    });
    const { id, attemptId } = runs.start(spec);
    const inFlight = runs.reconcile(id);
    assert.equal(runs.cancel(id), true);
    release();
    await inFlight;
    assert.equal(queue.claim('svc', 'worker', 1), null);
    assert.equal((await runs.reconcile(id))?.status, 'cancelled');
    assert.equal(await runs.resume(id, '#9:2', async () => assert.fail('must not validate another user')), false);
    await assert.rejects(runs.resume(id, '#9:1', async () => { throw new Error('Missing input'); }), /Missing input/);
    assert.equal(runs.get(id)?.status, 'cancelled');
    assert.equal(await runs.resume(id, '#9:1', async (run) => assert.deepEqual(run.inputRids, ['#6:1'])), true);
    await runs.reconcile(id);
    assert.notEqual(claim().pipeline?.step_attempt_id, attemptId);
});

test('a step that completes during cancellation is reused on resume', async (t) => {
    const { queue, prepare, spec, claim, save, complete } = setup(t);
    const runs = new PipelineRuns(queue, prepare);
    const { id } = runs.start(spec);
    await runs.reconcile(id);
    const split = claim();
    assert.equal(runs.cancel(id), true);
    save(split, '#7:1');
    complete(split);
    assert.equal((await runs.reconcile(id))?.status, 'cancelled');
    assert.equal(queue.claim('svc', 'worker', 1), null);
    assert.equal(await runs.resume(id, '#9:1', async () => {}), true);
    await runs.reconcile(id);
    assert.deepEqual(claim().payload.inputs, ['#7:1']);
    assert.equal(runs.get(id)?.stepIndex, 1);
});

test('a failed attempt never advances and its partial files are not reused after resume', async (t) => {
    const { queue, prepare, spec, claim, save, complete } = setup(t);
    const runs = new PipelineRuns(queue, prepare);
    const { id } = runs.start(spec);
    await Promise.all([runs.reconcile(id), runs.reconcile(id)]);
    const failed = claim();
    assert.equal(queue.claim('svc', 'worker', 1), null);
    save(failed, '#7:1');
    assert.deepEqual(queue.fail(failed.id, 'split failed', 'worker', failed.attempts), { ok: true, permanent: true });
    const state = await runs.reconcile(id);
    assert.equal(state?.status, 'failed');
    assert.equal(state?.error, 'split failed');
    assert.equal(state?.stepIndex, 0);
    assert.equal(queue.claim('svc', 'worker', 1), null);
    assert.equal(await runs.resume(id, '#9:1', async () => {}), true);
    await runs.reconcile(id);
    const retry = claim();
    assert.deepEqual(retry.payload.inputs, ['#6:1']);
    save(retry, '#7:2');
    complete(retry);
    await runs.reconcile(id);
    await runs.reconcile(id);
    assert.deepEqual(claim().payload.inputs, ['#7:2']);
});
