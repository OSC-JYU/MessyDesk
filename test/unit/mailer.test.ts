// The access request mail: only sent with an address and a server, and a failing server never throws.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mailer } from '../../src/platform/mail/mailer.ts';
import type { MailConfig } from '../../src/config.ts';

const BASE: MailConfig = { accessRequestTo: 'admin@example.org', host: 'smtp.example.org', port: 587, secure: false, user: '', password: '', from: 'md@example.org' };
const REQUEST = { mail: 'user@example.org', name: 'A User', purpose: 'OCR of newspapers' };

function fake(fail = false) {
    const sent: any[] = [];
    const transporter: any = { sendMail: async (m: any) => { if (fail) throw new Error('refused'); sent.push(m); } };
    return { sent, transporter };
}

test('sends the purpose to the configured address', async () => {
    const { sent, transporter } = fake();
    await new Mailer(BASE, { warn: () => ({}) as any }, transporter).notifyAccessRequest(REQUEST);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'admin@example.org');
    assert.equal(sent[0].from, 'md@example.org');
    assert.match(sent[0].subject, /user@example\.org/);
    assert.match(sent[0].text, /OCR of newspapers/);
});

test('sends nothing without an address or a server', async () => {
    for (const config of [{ ...BASE, accessRequestTo: '' }, { ...BASE, host: '' }]) {
        const { sent, transporter } = fake();
        const mailer = new Mailer(config, { warn: () => ({}) as any }, transporter);
        assert.equal(mailer.enabled, false);
        await mailer.notifyAccessRequest(REQUEST);
        assert.equal(sent.length, 0);
    }
});

test('a failing server is logged, not thrown', async () => {
    const warnings: string[] = [];
    const { transporter } = fake(true);
    await new Mailer(BASE, { warn: (m: string) => (warnings.push(m), {}) as any }, transporter).notifyAccessRequest(REQUEST);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /refused/);
});

test('line breaks in the identity cannot add mail headers', async () => {
    const { sent, transporter } = fake();
    await new Mailer(BASE, { warn: () => ({}) as any }, transporter).notifyAccessRequest({ ...REQUEST, mail: 'a@b.fi\r\nBcc: x@y.fi' });
    assert.ok(!/[\r\n]/.test(sent[0].subject));
});
