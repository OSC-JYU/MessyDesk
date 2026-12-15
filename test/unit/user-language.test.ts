import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Deps } from '../../src/app/deps.ts';
import { userRoutes } from '../../src/modules/users/routes.ts';
import { UsersService } from '../../src/modules/users/users.ts';
import { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { createServer } from '../../src/platform/http/server.ts';
import { Mailer } from '../../src/platform/mail/mailer.ts';
import { GraphStore } from '../../src/shared/graph-store.ts';

test('access requests require and store a supported language', async (t) => {
    const db = new ArcadeClient({ url: 'http://unused', user: '', password: undefined, legacy: false, writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0 });
    const store = new GraphStore(db);
    const users = new UsersService(db, store, async () => {});
    let request: Record<string, unknown> = {};
    t.mock.method(db, 'first', async (sql: string) => sql.includes('count(*)') ? { n: 0 } : null);
    t.mock.method(store, 'createVertex', async (_type: string, data: Record<string, unknown>) => {
        request = data;
        return { '@rid': '#1:1' };
    });
    const server = await createServer(0, process.cwd());
    t.after(() => server.stop());
    const mailer = new Mailer({ accessRequestTo: '', host: '', port: 587, secure: false, user: '', password: '', from: '' }, { warn: () => {} });
    server.route(userRoutes({ users, mailer } as Deps).filter((route) => route.method === 'POST' && route.path === '/api/permissions/request'));
    const send = (payload: object) => server.inject({ method: 'POST', url: '/api/permissions/request', headers: { mail: 'user@example.com' }, payload });
    assert.equal((await send({})).statusCode, 400);
    assert.equal((await send({ language: 'sv' })).statusCode, 400);
    assert.equal((await send({ language: 'en', purpose: 'Research' })).statusCode, 200);
    assert.equal(request.language, 'en');
});

test('creating a user carries over their requested language without inventing one for other users', async (t) => {
    const db = new ArcadeClient({ url: 'http://unused', user: '', password: undefined, legacy: false, writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0 });
    const store = new GraphStore(db);
    let content: Record<string, unknown> = {};
    t.mock.method(db, 'first', async (sql: string, params?: Record<string, unknown>) => {
        if (sql.includes('count(*)')) return { users: 0 };
        return params?.id === 'applicant@example.com' ? { language: 'fi' } : null;
    });
    t.mock.method(store, 'createVertex', async (_type: string, data: Record<string, unknown>) => {
        content = data;
        return { '@rid': '#1:1' };
    });
    const users = new UsersService(db, store, async () => {});
    await users.create({ id: 'applicant@example.com', settings: { theme: 'dark' } });
    assert.deepEqual(content.settings, { theme: 'dark', language: 'fi' });
    await users.create({ id: 'other@example.com' });
    assert.equal(content.settings, undefined);
});
