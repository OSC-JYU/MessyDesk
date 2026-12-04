import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from '@hapi/hapi';
import { createLogger } from 'winston';
import { JobQueue } from '../../src/modules/queue/queue.ts';
import { resultRoutes } from '../../src/modules/results/routes.ts';
import { ResultsService, type ResultDeps } from '../../src/modules/results/results.ts';

test('pipeline callback receipts deduplicate saves and reject stale leases', { timeout: 5000 }, async (t) => {
    const queue = new JobQueue({
        dbPath: ':memory:', maxAttempts: 3, leaseSeconds: 120, keepFailedMinutes: 10, sweeperEnabled: false,
        sweeperIntervalSeconds: 60, sweeperDoneCancelledMinutes: 10, batchAbortConsecutive: 5, batchAbortPercent: 50,
    });

    t.after(() => queue.close());
    const server = new Server();
    server.auth.scheme('fixture', () => ({ authenticate: (_request, h) => h.authenticated({ credentials: {} }) }));
    server.auth.strategy('service', 'fixture');
    let saves = 0;
    let resolvePaths = 0;
    let releaseSave: () => void = () => {};
    let beginSave: () => void = () => {};
    const saving = new Promise<void>((resolve) => { beginSave = resolve; });
    const canFinish = new Promise<void>((resolve) => { releaseSave = resolve; });
    server.route(resultRoutes({
        queue,
        logger: createLogger({ silent: true }),
        semantic: { deliver: async () => {}, fail() {} },
        results: {
            resolveTmpFile() { resolvePaths += 1; return '/tmp/output'; },
            async handleFile(_message, _path, pipeline) {
                assert.equal(pipeline, true);
                saves += 1;
                beginSave();
                await canFinish;
                return '#6:2';
            },
            handleDone: async () => {},
            handleError: async () => {},
            handleMetadata: async () => {},
        },
    }));
    const process = { '@rid': '#5:1' };
    const [jobId] = queue.publishPipelineStep({ version: 1, run_id: 'run', step_attempt_id: 'step-attempt' }, [
        { queue: 'svc', message: { process } },
    ]);
    const first = queue.claim('svc', 'worker', 1)!;
    const callback = (attempt: number, output: number, target = process, tagged = true) => server.inject({
        method: 'POST',
        url: '/api/nomad/process/files/tmp',
        payload: { message: { process: target } },
        headers: tagged ? {
            'x-md-pipeline-job': String(jobId),
            'x-md-pipeline-adapter': 'worker',
            'x-md-pipeline-attempt': String(attempt),
            'x-md-pipeline-output': String(output),
        } : {},
    });
    assert.equal((await callback(first.attempts, 1, process, false)).statusCode, 400);
    queue.open().prepare('UPDATE queue_jobs SET lease_until = ? WHERE id = ?').run('2000-01-01', jobId);
    const second = queue.claim('svc', 'worker', 1)!;
    assert.equal((await callback(first.attempts, 1)).statusCode, 404);
    assert.equal((await callback(second.attempts, 1, { '@rid': '#5:2' })).statusCode, 404);
    const original = callback(second.attempts, 1);
    await saving;
    try {
        assert.equal((await callback(second.attempts, 1)).statusCode, 409);
        assert.equal(queue.complete(jobId, 'worker', second.attempts), false, 'must not complete during a save');
    } finally {
        releaseSave();
    }
    assert.equal((await original).statusCode, 200);
    assert.equal((await callback(second.attempts, 1)).statusCode, 200);
    assert.equal(saves, 1);
    assert.equal(resolvePaths, 1, 'a duplicate does not need the temp file, which may have moved');
    assert.equal(queue.complete(jobId, 'worker', second.attempts), true);
    assert.equal((await callback(first.attempts, 1, process, false)).statusCode, 400, 'cleanup does not remove process ownership');
    assert.deepEqual(queue.pipelineStepOutcome('run', 'step-attempt'), { status: 'complete', fileRids: ['#6:2'] });
    assert.deepEqual(queue.open().prepare(`
        SELECT run_id, step_attempt_id, lease_attempt, file_rid FROM pipeline_output_receipts
    `).all().map((row) => ({ ...row })), [
        { run_id: 'run', step_attempt_id: 'step-attempt', lease_attempt: second.attempts, file_rid: '#6:2' },
    ]);
});

test('a pipeline PDF split with missing pages cannot checkpoint a partial result', async () => {
    const results = new ResultsService({} as ResultDeps);
    await assert.rejects(results.handleFile({
        service: { id: 'md-pypdf_fs' }, task: { id: 'split', params: { delete_original: false } },
        file: { type: 'pdf' }, response: { failed_pages: [{ page: 2, error: 'could not export page' }] },
    }, '/tmp/page.pdf', true), /could not write 1 page/);
});
