import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import winston from 'winston';
import type { Deps } from '../../src/app/deps.ts';
import type { MailConfig } from '../../src/config.ts';
import { userRoutes } from '../../src/modules/users/routes.ts';
import { UsersService } from '../../src/modules/users/users.ts';
import { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { createServer } from '../../src/platform/http/server.ts';
import { DEFAULT_APPROVAL_TEMPLATE, readApprovalTemplate, type ApprovalTemplate } from '../../src/platform/mail/approval-template.ts';
import { Mailer } from '../../src/platform/mail/mailer.ts';
import { DataLayout } from '../../src/platform/storage/layout.ts';
import { GraphStore } from '../../src/shared/graph-store.ts';

const config: MailConfig = { accessRequestTo: '', host: 'smtp.example.org', port: 587, secure: false, user: '', password: '', from: 'desk@example.org' };

test('account email renders the template and reports unconfigured or rejected delivery', async () => {
    const sent: any[] = [];
    const transport: any = { sendMail: async (message: any) => { sent.push(message); return { rejected: [] }; } };
    const mailer = new Mailer(config, { warn: () => {} }, transport);
    await mailer.notifyAccountCreated('user@example.org', 'Ada', { subject: 'Welcome {{name}}', body: 'Hello {{name}}!' });
    assert.equal(sent[0].to, 'user@example.org');
    assert.equal(sent[0].subject, 'Welcome Ada');
    assert.equal(sent[0].text, 'Hello Ada!');
    await mailer.notifyAccountCreated('other@example.org', '', { subject: 'Hello', body: '{{name}}' });
    assert.equal(sent[1].text, 'other@example.org');
    transport.sendMail = async () => ({ rejected: ['user@example.org'] });
    await assert.rejects(mailer.notifyAccountCreated('user@example.org', 'Ada', DEFAULT_APPROVAL_TEMPLATE), /rejected/);
    const disabled = new Mailer({ ...config, host: '' }, { warn: () => {} }, transport);
    await assert.rejects(disabled.notifyAccountCreated('user@example.org', 'Ada', DEFAULT_APPROVAL_TEMPLATE), /SMTP_HOST/);
});

test('account email is sent through SMTP', async (t) => {
    let message = '';
    const smtp = net.createServer((socket) => {
        let input = '';
        let receiving = false;
        socket.setEncoding('utf8');
        socket.write('220 localhost test SMTP\r\n');
        socket.on('data', (chunk) => {
            input += chunk;
            let end: number;
            while ((end = input.indexOf('\r\n')) !== -1) {
                const line = input.slice(0, end);
                input = input.slice(end + 2);
                if (receiving) {
                    if (line === '.') {
                        receiving = false;
                        socket.write('250 queued\r\n');
                    } else {
                        message += `${line}\n`;
                    }
                } else if (/^EHLO /i.test(line)) socket.write('250 localhost\r\n');
                else if (/^(MAIL FROM|RCPT TO):/i.test(line)) socket.write('250 ok\r\n');
                else if (line === 'DATA') {
                    receiving = true;
                    socket.write('354 enter message\r\n');
                } else if (line === 'QUIT') socket.end('221 bye\r\n');
                else socket.write('250 ok\r\n');
            }
        });
    });
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve, reject) => smtp.close((error) => error ? reject(error) : resolve())));
    const address = smtp.address();
    assert.ok(address && typeof address !== 'string');
    const mailer = new Mailer({ ...config, host: '127.0.0.1', port: address.port }, { warn: () => {} });
    await mailer.notifyAccountCreated('user@example.org', 'Ada', { subject: 'Welcome {{name}}', body: 'Hello {{name}}!' });
    assert.match(message, /To: user@example.org/);
    assert.match(message, /Subject: Welcome Ada/);
    assert.match(message, /Hello Ada!/);
    message = '';
    await mailer.notifyAccountDeactivated('user@example.org', 'Ada');
    assert.match(message, /To: user@example.org/);
    assert.match(message, /Subject: Your MessyDesk account has been deactivated/);
});

test('admin can persist the shared template and account creation reports delivery without undoing it', async (t) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-approval-test-'));
    t.after(async () => {
        await fsp.rm(path.join(dir, 'approval-email.json'), { force: true });
        await fsp.rmdir(dir);
    });
    const db = new ArcadeClient({ url: 'http://unused', user: '', password: undefined, legacy: false, writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0 });
    const store = new GraphStore(db);
    t.mock.method(db, 'first', async (sql: string, params?: Record<string, unknown>) => {
        if (sql.includes('count(*)')) return { users: 0 };
        return params?.id === 'ada@example.org' ? { language: 'fi' } : null;
    });
    t.mock.method(store, 'createVertex', async (_type: string, data: Record<string, unknown>) => ({ '@rid': '#1:1', ...data }));
    const users = new UsersService(db, store, async () => {});
    const mailer = new Mailer(config, { warn: () => {} });
    const delivered: Array<{ mail: string; name: string; subject: string; body: string }> = [];
    const send = t.mock.method(mailer, 'notifyAccountCreated', async (mail: string, name: string, template: ApprovalTemplate) => {
        delivered.push({ mail, name, ...template });
    });
    const logger = winston.createLogger();
    const warning = t.mock.method(logger, 'warn', () => logger);
    const server = await createServer(0, dir);
    t.after(() => server.stop());
    server.auth.scheme('test-user', () => ({
        authenticate: (request, h) => h.authenticated({
            credentials: { user: { rid: '#1:0', id: 'admin@example.org', access: request.headers['x-role'] || 'admin' } },
        }),
    }));
    server.auth.strategy('test-user', 'test-user');
    server.auth.default('test-user');
    server.route(userRoutes({ users, mailer, layout: new DataLayout(dir), logger } as Deps).filter((route) =>
        route.path === '/api/admin/approval-email' || (route.method === 'POST' && route.path === '/api/users')));
    const inject = (method: 'GET' | 'PUT', payload?: object, role = 'admin') =>
        server.inject({ method, url: '/api/admin/approval-email', headers: { 'x-role': role }, ...(payload ? { payload } : {}) });
    assert.deepEqual((await inject('GET')).result, DEFAULT_APPROVAL_TEMPLATE);
    assert.equal((await inject('GET', undefined, 'user')).statusCode, 403);
    assert.equal((await inject('PUT', { subject: 'x', body: 'y' }, 'user')).statusCode, 403);
    assert.equal((await inject('PUT', { subject: 'x\nBcc: other', body: 'Hello' })).statusCode, 400);
    assert.equal((await inject('PUT', { subject: 'Welcome {{name}}', body: 'Account ready' })).statusCode, 200);
    assert.deepEqual(await readApprovalTemplate(dir), { subject: 'Welcome {{name}}', body: 'Account ready' });

    const create = (id: string) => server.inject({ method: 'POST', url: '/api/users', payload: { id, label: 'Ada' } });
    const ok = await create('ada@example.org');
    assert.equal(ok.statusCode, 200);
    assert.deepEqual((ok.result as any).email_notification, { sent: true });
    assert.equal((ok.result as any).settings.language, 'fi');
    assert.deepEqual(delivered[0], { mail: 'ada@example.org', name: 'Ada', subject: 'Welcome {{name}}', body: 'Account ready' });
    send.mock.mockImplementation(async () => { throw new Error('SMTP failed'); });
    const failed = await create('other@example.org');
    assert.equal(failed.statusCode, 200);
    assert.equal((failed.result as any).id, 'other@example.org');
    assert.deepEqual((failed.result as any).email_notification, { sent: false });
    assert.equal(warning.mock.callCount(), 1);
});
