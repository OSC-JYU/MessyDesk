import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Hapi from '@hapi/hapi';
import winston from 'winston';
import type { Deps } from '../../src/app/deps.ts';
import { AccessService } from '../../src/modules/access/access.ts';
import { BackgroundDeletes } from '../../src/modules/graph/deletes.ts';
import { GraphService } from '../../src/modules/graph/graph.ts';
import { JobQueue } from '../../src/modules/queue/queue.ts';
import { TagsService } from '../../src/modules/tags/tags.ts';
import { userRoutes } from '../../src/modules/users/routes.ts';
import { UsersService } from '../../src/modules/users/users.ts';
import { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { registerAuth, type UserRecord } from '../../src/platform/http/auth.ts';
import { Mailer } from '../../src/platform/mail/mailer.ts';
import { SolrClient } from '../../src/platform/solr/solr.ts';
import { SseHub } from '../../src/platform/sse/hub.ts';
import { DataLayout } from '../../src/platform/storage/layout.ts';
import { GraphStore } from '../../src/shared/graph-store.ts';

test('admin must deactivate and notify before deleting the account and its private desk', async (t) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-account-test-'));
    const layout = new DataLayout(dir);
    const queue = new JobQueue({
        dbPath: path.join(dir, 'queue.sqlite'), maxAttempts: 3, leaseSeconds: 120, keepFailedMinutes: 1440,
        sweeperEnabled: false, sweeperIntervalSeconds: 300, sweeperDoneCancelledMinutes: 60,
        batchAbortConsecutive: 5, batchAbortPercent: 50,
    });
    t.after(async () => { queue.close(); await fsp.rm(dir, { recursive: true, force: true }); });
    const db = new ArcadeClient({ url: 'http://unused', user: '', password: undefined, legacy: false, writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0 });
    const store = new GraphStore(db);
    const users = new UsersService(db, store, async () => {});
    const admin: UserRecord = { rid: '#1:1', id: 'admin@example.org', access: 'admin' };
    const user: UserRecord = { rid: '#1:2', id: 'user@example.org', active: true };
    const privateDesk = '#2:1';
    const sharedDesk = '#2:2';
    const privateFile = '#3:1';
    const sharedFile = '#3:2';
    const records = new Map([
        [privateDesk, { '@rid': privateDesk, '@type': 'Project' }],
        [sharedDesk, { '@rid': sharedDesk, '@type': 'Project' }],
        [privateFile, { '@rid': privateFile, '@type': 'File', project_rid: privateDesk }],
        [sharedFile, { '@rid': sharedFile, '@type': 'File', project_rid: sharedDesk }],
    ]);
    const memberships = [
        { rid: '#4:1', target: privateDesk, source: user.rid, role: 'owner' },
        { rid: '#4:2', target: sharedDesk, source: user.rid, role: 'owner' },
        { rid: '#4:3', target: sharedDesk, source: admin.rid, role: 'owner' },
    ];
    let accountExists = true;
    t.mock.method(db, 'firstByRid', async (_select: string, rid: unknown) =>
        rid === admin.rid ? admin : rid === user.rid && accountExists ? user : records.get(String(rid)) || null);
    t.mock.method(db, 'first', async (_sql: string, params?: Record<string, unknown>) => [admin, ...(accountExists ? [user] : [])].find((record) => record.id === params?.id) || null);
    t.mock.method(db, 'rowsByRids', async (_select: string, rids: string[]) => rids.flatMap((rid) => records.get(rid) || []));
    t.mock.method(db, 'rows', async (sql: string) => sql.includes('FROM File WHERE project_rid') ? [{ rid: privateFile }] : []);
    t.mock.method(db, 'edgesOf', async (direction: string, kind: string, [rid]: string[], _properties?: string[], _where?: string, params?: Record<string, unknown>) => {
        if (kind === 'HAS_MEMBER') return memberships.filter((edge) =>
            direction === 'in' ? edge.source === rid : edge.target === rid && (!params?.user || edge.source === params.user));
        if (kind === 'DERIVED_FROM' && rid === privateFile) return [{ source: privateFile, target: sharedFile }];
        return [];
    });
    t.mock.method(db, 'sql', async (sql: string, params?: Record<string, unknown>) => {
        if (sql.startsWith(`UPDATE ${user.rid} SET active`)) Object.assign(user, { active: false, deactivation_notified: false });
        if (sql.startsWith(`UPDATE ${user.rid} SET deactivation_notified`)) user.deactivation_notified = params?.value === true;
        if (sql.startsWith(`DELETE FROM ${user.rid}`)) accountExists = false;
        if (sql.startsWith('DELETE FROM')) for (const rid of sql.match(/#\d+:\d+/g) || []) records.delete(rid);
        return { result: [] };
    });
    for (const desk of [privateDesk, sharedDesk]) {
        await fsp.mkdir(layout.projectDir(desk), { recursive: true });
        await fsp.writeFile(path.join(layout.projectDir(desk), 'file.txt'), 'content');
    }

    const mailer = new Mailer({ accessRequestTo: '', host: '', port: 587, secure: false, user: '', password: '', from: '' }, { warn() {} });
    const notify = t.mock.method(mailer, 'notifyAccountDeactivated', async () => { throw new Error('SMTP failed'); });
    const sse = new SseHub();
    const access = new AccessService(db);
    const tags = new TagsService(db, access);
    const solr = new SolrClient({ url: 'http://unused', core: 'test' });
    const dropIndex = t.mock.method(solr, 'dropFilesIndex', async () => {});
    const graph = new GraphService(db, store, access, tags, solr, layout);
    const deletes = new BackgroundDeletes(graph, store, access, users, queue, sse, () => {});
    const logger = winston.createLogger({ silent: true });
    const server = Hapi.server();
    t.after(() => server.stop());
    await registerAuth(server, { development: false, devUser: '', serviceToken: 'test-token', legacyMail: true, lookup: (id) => users.find(id), logger });
    server.route(userRoutes({ users, mailer, deletes, sse, logger } as Deps).filter(({ path }) => path === '/api/users/{rid}' || path.endsWith('/deactivate')));
    const url = '/api/users/1:2';
    const inject = (method: 'DELETE' | 'PUT', mail = admin.id) =>
        server.inject({ method, url: method === 'PUT' ? `${url}/deactivate` : url, headers: { mail } });

    assert.equal((await inject('DELETE', user.id)).statusCode, 403);
    assert.equal((await inject('DELETE')).statusCode, 409);
    const stream = sse.open(user.rid).stream;
    assert.equal((await inject('PUT')).statusCode, 503);
    assert.equal(stream.writableEnded, true);
    assert.equal((await inject('DELETE', user.id)).statusCode, 401);
    assert.equal((await inject('DELETE')).statusCode, 409);
    assert.equal(await fsp.readFile(path.join(layout.projectDir(privateDesk), 'file.txt'), 'utf8'), 'content');

    notify.mock.mockImplementation(async () => {});
    assert.equal((await inject('PUT')).statusCode, 200);
    assert.equal((await inject('PUT')).statusCode, 200);
    assert.equal(notify.mock.callCount(), 2);
    const privateJob = queue.publish('test', { project_rid: privateDesk, userId: user.rid });
    const sharedJob = queue.publish('test', { project_rid: sharedDesk, userId: admin.rid });
    assert.equal((await inject('DELETE')).statusCode, 202);
    await deletes.idle();
    assert.equal(accountExists, false);
    assert.equal(records.has(privateDesk), false);
    assert.equal(records.has(privateFile), false);
    assert.equal(records.has(sharedDesk), true);
    assert.equal(records.has(sharedFile), true);
    assert.deepEqual(dropIndex.mock.calls[0]?.arguments, [[privateFile]]);
    await assert.rejects(fsp.stat(layout.projectDir(privateDesk)), { code: 'ENOENT' });
    assert.equal(await fsp.readFile(path.join(layout.projectDir(sharedDesk), 'file.txt'), 'utf8'), 'content');
    assert.equal(queue.getJob(privateJob)?.status, 'cancelled');
    assert.equal(queue.getJob(sharedJob)?.status, 'queued');
    assert.deepEqual(queue.pendingDeletes(), []);
});
