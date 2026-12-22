import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ServiceHelp, type HelpLimits } from '../../src/modules/service-help/bundle.ts';

async function helpStorage(t: TestContext): Promise<HelpLimits> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-service-help-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    return {
        dir: path.join(root, 'data', 'service-help'),
        legacyDir: path.join(root, 'public', 'help', 'services'),
        bundleMaxFiles: 10,
        archiveMaxBytes: 1024,
        archiveMaxEntries: 10,
    };
}

test('help fetched from a resolved URL survives replacement of the public directory', async (t) => {
    const limits = await helpStorage(t);
    const source = createServer((request, response) => {
        if (request.url === '/help') {
            response.setHeader('content-type', 'text/markdown');
            response.end('# NAFRec help\n\n![Example](/example.png)');
        } else if (request.url === '/example.png') {
            response.end('example image');
        } else {
            response.writeHead(404).end();
        }
    });
    t.after(() => new Promise<void>((resolve, reject) => {
        source.close((error) => error ? reject(error) : resolve());
    }));
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
    const address = source.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/help`;
    const result = await new ServiceHelp(limits).ingest('md-nafrec', {}, url);
    assert.equal(result.source, url);
    assert.equal(result.bundle.files, 2);

    const restarted = new ServiceHelp({ ...limits, legacyDir: `${limits.legacyDir}-replacement` });
    const page = await restarted.page('md-nafrec');
    assert.match(page, /<h1>NAFRec help<\/h1>/);
    assert.match(page, /\/api\/services\/md-nafrec\/help\/assets\/example\.png/);
    const asset = await restarted.asset('md-nafrec', 'example.png');
    assert.equal(asset.contentType, 'image/png');
    assert.equal(asset.body.toString(), 'example image');
});

test('legacy help pages and assets remain readable until the service publishes a new bundle', async (t) => {
    const limits = await helpStorage(t);
    assert.ok(limits.legacyDir);
    const legacy = path.join(limits.legacyDir, 'md-sharp');
    await fsp.mkdir(path.join(legacy, 'bundle'), { recursive: true });
    await fsp.writeFile(path.join(legacy, 'index.html'), '<h1>Old help</h1>');
    await fsp.writeFile(path.join(legacy, 'bundle', 'old.png'), 'old image');

    const help = new ServiceHelp(limits);
    assert.match(await help.page('md-sharp'), /Old help/);
    assert.equal((await help.asset('md-sharp', 'old.png')).body.toString(), 'old image');
    await help.ingestMarkdown('md-sharp', '# New help');
    assert.match(await help.page('md-sharp'), /New help/);
    await assert.rejects(help.asset('md-sharp', 'old.png'), /Service help asset not found/);
});
