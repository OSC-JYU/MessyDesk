import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { AdminOverview } from '../../src/modules/admin/overview.ts';
import { adminRoutes } from '../../src/modules/admin/routes.ts';
import { registerAuth } from '../../src/platform/http/auth.ts';
import { createServer } from '../../src/platform/http/server.ts';
import { createLogger } from '../../src/platform/logger.ts';
import { DataLayout } from '../../src/platform/storage/layout.ts';

test('overview reads a cached, paginated inventory and marks failed measurements', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'md-overview-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const layout = new DataLayout(dir);
    const desks = Array.from({ length: 12 }, (_, i) => ({ rid: `#12:${i}`, label: `Desk ${i}` }));
    for (let i = 0; i < 11; i++) {
        const folder = path.join(layout.projectDir(desks[i].rid), 'processes');
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'output'), Buffer.alloc(i + 1));
    }
    let graphOffline = false;
    const db = {
        rows: async <T>(query: string): Promise<T[]> => {
            if (graphOffline) throw new Error('test outage');
            if (query.includes('FROM Project')) return desks as T[];
            if (query.includes('last_app_visit')) return [{ count: 2 }] as T[];
            if (query.includes('FROM User')) return [{ count: query.includes('WHERE') ? 4 : 5 }] as T[];
            if (query.includes('FROM File')) {
                return [{ project_rid: '#12:10', count: 2 }, { project_rid: '12:10', count: 3 }, { project_rid: '#99:1', count: 6 }] as T[];
            }
            throw new Error('Unexpected query');
        },
    };
    const warnings: string[] = [];
    const startedAt = Date.now() - 60_000;
    const overview = new AdminOverview(db, layout, { overview: () => [] }, { all: () => ({ ocr: {} }) }, (message) => warnings.push(message), startedAt);
    assert.equal((await overview.snapshot(1)).storage, null, 'requests do not start an inventory');
    await overview.refreshInventory();
    const first = await overview.snapshot(1);
    assert.deepEqual(first.counts, { registeredUsers: 5, enabledAccounts: 4, desks: 12, files: 5 });
    assert.deepEqual(first.activity, { users: 2, startedAt: new Date(startedAt).toISOString(), partial: true });
    assert.deepEqual(first.queues, { rows: [], idle: ['ocr'] });
    assert.equal(first.storage?.measured, 11);
    assert.equal(first.storage.deskCount, 12);
    assert.equal(first.storage.bytes, 66);
    assert.deepEqual(first.storage.desks[0], { ...desks[10], bytes: 11, files: 5 });
    assert.equal(first.storage.desks.length, 10);
    assert.match(warnings[0], /storage for desk #12:11/);

    await writeFile(path.join(layout.projectDir(desks[0].rid), 'processes', 'output'), Buffer.alloc(100));
    assert.deepEqual((await overview.snapshot(2)).storage?.desks, [{ ...desks[0], bytes: 1, files: 0 }]);
    graphOffline = true;
    await overview.refreshInventory();
    const stale = await overview.snapshot(1);
    assert.equal(stale.counts, null);
    assert.equal(stale.activity, null);
    assert.equal(stale.inventoryState, 'failed');
    assert.equal(stale.storage?.bytes, 66);
    assert.equal(stale.storage.desks[0].files, null);
    assert.ok(stale.volume, 'disk capacity remains available during a database outage');
});

test('overview is limited to human admins and cannot be cached', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'md-overview-route-'));
    const server = await createServer(0, dir);
    t.after(async () => {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
    });
    const overview = new AdminOverview(
        { rows: async () => [] }, new DataLayout(dir), { overview: () => [] }, { all: () => ({}) }, () => {},
    );
    await registerAuth(server, {
        development: false, devUser: '', serviceToken: 'test-token', legacyMail: false,
        logger: createLogger(dir, 'error'),
        lookup: async (id) => ({ id, rid: '#1:1', access: id === 'admin@example.test' ? 'admin' : 'user' }),
    });
    server.route(adminRoutes(overview));
    const url = '/api/admin/overview';
    const admin = { mail: 'admin@example.test' };
    assert.equal((await server.inject({ url, headers: { authorization: 'Bearer test-token' } })).statusCode, 401);
    assert.equal((await server.inject({ url, headers: { mail: 'user@example.test' } })).statusCode, 403);
    assert.equal((await server.inject({ url: `${url}?page=0`, headers: admin })).statusCode, 400);
    const response = await server.inject({ url, headers: admin });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(response.payload).counts, { registeredUsers: 0, enabledAccounts: 0, desks: 0, files: 0 });
    assert.equal(JSON.parse(response.payload).activity, null);
});
