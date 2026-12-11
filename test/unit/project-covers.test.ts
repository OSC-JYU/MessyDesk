import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Deps } from '../../src/app/deps.ts';
import { AccessService } from '../../src/modules/access/access.ts';
import { ProjectCovers } from '../../src/modules/projects/covers.ts';
import { projectRoutes } from '../../src/modules/projects/routes.ts';
import { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { createServer } from '../../src/platform/http/server.ts';
import { DataLayout } from '../../src/platform/storage/layout.ts';
import { GraphStore } from '../../src/shared/graph-store.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6zQAAAABJRU5ErkJggg==', 'base64');
const PROJECT = '#12:3';
const USER = '#9:1';

for (const relative of [true, false]) {
    test(`uploaded cover is served from ${relative ? 'relative' : 'absolute'} DATA_DIR, not the public directory`, async (t) => {
        const dir = await fsp.mkdtemp(path.join(process.cwd(), '.test-cover-'));
        const publicDir = path.join(dir, 'public');
        await fsp.mkdir(publicDir);
        const server = await createServer(0, publicDir);
        t.after(async () => {
            await server.stop();
            await fsp.rm(dir, { recursive: true, force: true });
        });
        const dataDir = path.join(dir, 'data');
        const layout = new DataLayout(relative ? path.relative(process.cwd(), dataDir) : dataDir);
        const db = new ArcadeClient({
            url: 'http://unused', user: '', password: undefined, legacy: false,
            writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0,
        });
        const project: Record<string, unknown> = { '@rid': PROJECT };
        t.mock.method(db, 'firstByRid', async () => project);
        const store = new GraphStore(db);
        t.mock.method(store, 'setAttributes', async (_rid: string, patch: Record<string, unknown>) => {
            Object.assign(project, patch);
        });
        t.mock.method(store, 'removeAttribute', async (_rid: string, key: string) => {
            delete project[key];
        });
        const access = new AccessService(db);
        t.mock.method(access, 'projectRole', async (_rid: unknown, user: string) => user === USER ? 'owner' : null);
        const covers = new ProjectCovers(db, store, layout, access, 'http://localhost/');
        server.auth.scheme('test-user', () => ({
            authenticate: (request, h) => h.authenticated({
                credentials: { user: { rid: request.headers.mail || USER } },
            }),
        }));
        server.auth.strategy('test-user', 'test-user');
        server.auth.default('test-user');
        server.route(projectRoutes({ covers } as Deps).filter((route) => route.path === '/api/projects/{rid}/cover'));

        const uploaded = await server.inject({
            method: 'PUT', url: '/api/projects/12:3/cover',
            headers: { 'content-type': 'image/png' }, payload: PNG,
        });
        assert.equal(uploaded.statusCode, 200, uploaded.payload);
        assert.deepEqual(await fsp.readFile(path.join(layout.projectDir(PROJECT), 'cover.png')), PNG);
        const [cover] = await covers.describe([project]);
        assert.equal(cover?.kind, 'upload');
        const url = new URL(cover!.url);
        const image = await server.inject(url.pathname + url.search);
        assert.equal(image.statusCode, 200, image.payload);
        assert.match(String(image.headers['content-type']), /^image\/png/);
        assert.deepEqual(image.rawPayload, PNG);
        const forbidden = await server.inject({ url: url.pathname, headers: { mail: '#9:2' } });
        assert.equal(forbidden.statusCode, 404);
    });
}
