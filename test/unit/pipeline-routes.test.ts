import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from '@hapi/hapi';
import Boom from '@hapi/boom';
import { JobQueue } from '../../src/modules/queue/queue.ts';
import { PipelineRuns } from '../../src/modules/pipelines/runs.ts';
import { PipelineDefinitions } from '../../src/modules/pipelines/definitions.ts';
import { pipelineRoutes } from '../../src/modules/pipelines/routes.ts';
import type { UserRecord } from '../../src/platform/http/auth.ts';

test('pipeline routes convert a chain, freeze runs and enforce sharing and project access', async (t) => {
    const queue = new JobQueue({
        dbPath: ':memory:', maxAttempts: 3, leaseSeconds: 120, keepFailedMinutes: 10, sweeperEnabled: false,
        sweeperIntervalSeconds: 60, sweeperDoneCancelledMinutes: 10, batchAbortConsecutive: 5, batchAbortPercent: 50,
    });
    t.after(() => queue.close());
    const runs = new PipelineRuns(queue, async () => []);
    const definitions = new PipelineDefinitions(queue);
    const users: Record<string, UserRecord> = {
        admin: { rid: '#9:1', id: 'admin', access: 'admin' },
        member: { rid: '#9:2', id: 'member', service_groups: ['team'] },
        outsider: { rid: '#9:3', id: 'outsider' },
    };
    const projectRid = '#2:1';
    const first = '#5:1';
    const second = '#5:2';
    let branches = false;
    let missing = false;
    let nonPortable = false;
    const server = new Server();
    server.auth.scheme('fixture', () => ({
        authenticate: (request, h) => h.authenticated({ credentials: { user: users[String(request.headers.mail)] } }),
    }));
    server.auth.strategy('fixture', 'fixture');
    server.auth.default('fixture');
    server.route(pipelineRoutes({
        runs,
        definitions,
        db: {
            rows: async <T>(_: string, params?: Record<string, unknown>) => [{ rid: params?.process === first ? '#6:2' : '#6:3' }] as T[],
            edgesOf: async <T>(_direction: string, _edge: string, rids: Iterable<unknown>) => (
                [...rids].includes('#6:2') ? [{ process_rid: second }, ...(branches ? [{ process_rid: '#5:3' }] : [])] : []
            ) as T[],
        },
        access: {
            isProjectOwner: async (project, user) => project === projectRid && user !== users.outsider.rid,
            requireOwned: async (process) => ({
                projectRid,
                node: {
                    '@type': 'Process', service_id: 'svc',
                    task_payload_json: JSON.stringify({ id: process === first ? 'split' : 'render', params: nonPortable ? { api_key: 'fixture' } : {} }),
                },
            }),
        },
        processing: {
            validatePipelineSteps() {},
            async validatePipelineInputs() { if (missing) throw Boom.badData('fixture input missing'); },
        },
    }));
    const call = (user: string, method: string, url: string, payload?: Record<string, unknown>) =>
        server.inject({ method, url, headers: { mail: user }, ...(payload ? { payload } : {}) });
    branches = true;
    assert.equal((await call('admin', 'POST', '/api/pipelines/preview', { process: first })).statusCode, 422);
    branches = false;
    nonPortable = true;
    assert.equal((await call('admin', 'POST', '/api/pipelines/preview', { process: first })).statusCode, 422);
    nonPortable = false;

    const created = await call('admin', 'POST', '/api/pipelines', { process: first, name: 'PDF', audience: { groups: ['team'], users: ['outsider'] } });
    assert.equal(created.statusCode, 201, created.payload);
    const definition = created.result as { id: string; steps: Array<{ taskId: string }> };
    const url = `/api/pipelines/${definition.id}`;
    assert.deepEqual(definition.steps.map(({ taskId }) => taskId), ['split', 'render']);
    assert.equal((await call('member', 'PUT', url, { name: 'Not allowed' })).statusCode, 404);
    assert.equal((await call('outsider', 'POST', `${url}/runs`, { project: projectRid, inputs: ['#6:1'] })).statusCode, 404);

    const started = await call('member', 'POST', `${url}/runs`, { project: projectRid, inputs: ['#6:1'] });
    assert.equal(started.statusCode, 201, started.payload);
    const { id } = started.result as { id: string };
    assert.equal((await call('admin', 'GET', `/api/pipeline-runs/${id}`)).statusCode, 404);
    assert.equal((await call('admin', 'PUT', url, { process: second })).statusCode, 200);
    assert.deepEqual(runs.get(id)?.steps.map(({ taskId }) => taskId), ['split', 'render']);
    assert.equal((await call('member', 'POST', `/api/pipeline-runs/${id}/cancel`)).statusCode, 200);
    await runs.reconcile(id);
    missing = true;
    assert.equal((await call('member', 'POST', `/api/pipeline-runs/${id}/resume`)).statusCode, 422);
    missing = false;
    assert.equal((await call('admin', 'PUT', url, { audience: { groups: [], users: [] } })).statusCode, 200);
    assert.deepEqual((await call('member', 'GET', '/api/pipelines')).result, []);
    assert.equal((await call('member', 'POST', `/api/pipeline-runs/${id}/resume`)).statusCode, 404);
    assert.equal(runs.get(id)?.status, 'cancelled');
});
