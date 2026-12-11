import assert from 'node:assert/strict';
import Boom from '@hapi/boom';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { writeJson } from '../../src/platform/storage/fsutil.ts';
import { DataLayout } from '../../src/platform/storage/layout.ts';
import type { AccessService } from '../../src/modules/access/access.ts';
import type { FilesService } from '../../src/modules/files/files.ts';
import { runSettings } from '../../src/modules/nodes/run-settings.ts';
import type { Publisher } from '../../src/modules/queue/publisher.ts';
import type { ServiceRegistry } from '../../src/modules/services/registry.ts';
import { ZipJobs } from '../../src/modules/sets/zip-jobs.ts';
import { ZipLineage } from '../../src/modules/sets/zip-lineage.ts';

test('ZIP jobs publish readable upstream lineage, complete prompts and settings, without a file inventory', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-zip-lineage-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const layout = new DataLayout(root);
    const prompt = `Summarize faithfully.\n\`\`\`\n${'paragraph '.repeat(450)}\nEnd of prompt.`;
    const processPath = layout.processFilesDir('#1:1', '#30:1');
    await writeJson(path.dirname(processPath), 'message.json', {
        task: { params: { dpi: 300, pages: '1-8' } },
    });
    const rows = new Map([
        ['#10:2', { kind: 'Set', label: 'Scans', description: 'Scanned from the first edition.' }],
        ['#20:1', { kind: 'File', label: 'book.pdf', description: 'Do not export this source file description.' }],
        ['#20:2', { kind: 'File', label: 'page.jpg' }],
        ['#20:3', { kind: 'File', label: 'summary.txt', description: 'Do not export this member description.' }],
        ['#20:4', { kind: 'File', label: 'another summary.txt' }],
        ['#20:5', { kind: 'File', label: 'private input', project_rid: '#1:2' }],
        ['#30:1', { kind: 'Process', label: 'Rasterize', service: 'PDF tools', path: processPath, info: 'Converts pages to images.' }],
        ['#30:2', { kind: 'SetProcess', label: 'Summarize', service: 'LLM', description: 'Summaries for the index.', info: 'Not the saved description.', run_settings_json: JSON.stringify(runSettings({
            model: { id: 'my-model', name: 'Research model', version: '2' },
            params: { max_output_tokens: 512, temperature: 0, prompts: { content: prompt }, nested: { password: 'never-export', mode: false } },
        })) }],
    ]);
    const edges = [
        { target: '#10:1', source: '#10:2', process_rid: '#30:2' },
        { target: '#20:2', source: '#20:1', process_rid: '#30:1' },
        { target: '#20:3', source: '#20:2', process_rid: '#30:2' },
        { target: '#20:4', source: '#20:5' },
    ];
    const db = {
        rowsByRids: async (_select: string, rids: Iterable<string>) => [...rids].flatMap((rid) => {
            const row = rows.get(rid);
            return row ? [{ rid, project_rid: '#1:1', ...row }] : [];
        }),
        edgesOf: async (_direction: string, _edge: string, rids: string[]) => edges.filter((edge) => rids.includes(edge.target)),
        rows: async (sql: string) => sql.includes('FROM TagLink') ? [] : [{ rid: '#20:2', set: '#10:2' }],
    } as unknown as ArcadeClient;
    const access = {
        requireOwned: async () => ({ node: { '@type': 'Set', label: 'Research [results]', description: 'Final research set.\n\nReviewed by the team.' }, projectRid: '#1:1', role: 'viewer' }),
        projectRole: async () => null,
    } as unknown as AccessService;
    const files = {
        setFiles: async () => ({ files: ['#20:3', '#20:4'].map((rid) => ({ '@rid': rid, path: `${rid}.txt` })) }),
    } as unknown as FilesService;
    let readme = '';
    const publisher = {
        publish: async (_topic: string, message: { readme_markdown: string }) => { readme = message.readme_markdown; },
    } as unknown as Publisher;
    const zip = new ZipJobs(layout, files, publisher, 1000, new ZipLineage(db, access, layout));
    await zip.create('#10:1', '#2:1');

    assert.ok(readme.startsWith('# Research \\[results\\]'));
    assert.match(readme, /Final research set\\\.\n\nReviewed by the team\\\./);
    assert.match(readme, /#### Scans \(set\)\n\nScanned from the first edition\\\./);
    assert.match(readme, /### 1\. Rasterize\n\nConverts pages to images\\\./);
    assert.match(readme, /### 2\. Summarize\n\nSummaries for the index\\\./);
    assert.doesNotMatch(readme, /Do not export|Not the saved description/);
    assert.match(readme, /book\\\.pdf/);
    assert.match(readme, /### 1\. Rasterize[\s\S]+### 2\. Summarize/);
    assert.equal(readme.match(/^### .*Summarize$/gm)?.length, 1);
    assert.match(readme, /Research model \\?\(my\\-model\\\), version 2/);
    assert.match(readme, /dpi: ` 300 `/);
    assert.match(readme, /max\\_output\\_tokens: ` 512 `/);
    assert.match(readme, /nested: ` \{"mode":false\} `/);
    assert.ok(readme.includes(`\`\`\`\`\n${prompt}\n\`\`\`\``));
    assert.match(readme, /not accessible/);
    assert.doesNotMatch(readme, /never-export|private input|summary\\\.txt/);
    assert.doesNotMatch(readme, /AI tagging applied/);
});

test('ZIP lineage reports downstream tagging without following downstream edges', async () => {
    const process = {
        rid: '#30:1', kind: 'SetProcess', project_rid: '#1:1', label: 'Tag with AI', description: 'Adds topic tags.',
        run_settings_json: JSON.stringify(runSettings({
            model: { id: 'classification', name: 'Classifier' },
            params: { prompts: { content: 'Tag by subject.' }, temperature: 0 },
        })),
    };
    const modern = { process_rid: process.rid, service_id: 'llm', task: 'autotag' };
    const db = {
        rowsByRids: async (select: string, rids: Iterable<string>) => select.includes('run_settings_json')
            ? ([...rids].includes(process.rid) ? [process] : [])
            : [...rids].map((rid) => ({ rid, kind: 'File', project_rid: '#1:1' })),
        edgesOf: async (direction: string) => {
            assert.equal(direction, 'out');
            return [];
        },
        rows: async (sql: string, params: Record<string, unknown>) => {
            assert.match(sql, /FROM TagLink[\s\S]+created_by = 'machine'[\s\S]+service_id <> :system/);
            assert.deepEqual(params, { targets: ['#10:1', '#20:1', '#20:2'], project: '#1:1', system: 'system' });
            return [
                { target_rid: '#10:1', ...modern },
                { target_rid: '#20:1', ...modern },
                { target_rid: '#20:1', ...modern },
                { target_rid: '#20:2', service_id: 'older', task: 'categorize', model: 'legacy' },
            ];
        },
    } as unknown as ArcadeClient;
    const access = {
        requireOwned: async () => ({ node: { '@type': 'Set', label: 'Collection' }, projectRid: '#1:1', role: 'viewer' }),
    } as unknown as AccessService;

    const readme = await new ZipLineage(db, access, new DataLayout('.')).describe('#10:1', ['#20:1', '#20:2'], '#2:1');
    assert.match(readme, /No cruncher runs were recorded[\s\S]+## AI tagging applied to this set/);
    assert.match(readme, /### Tag with AI[\s\S]+recorded on the set itself and 1 file\.[\s\S]+Classifier[\s\S]+Tag by subject\.[\s\S]+temperature: ` 0 `/);
    assert.match(readme, /Adds topic tags\\\./);
    assert.match(readme, /### categorize[\s\S]+\*\*Model:\*\* legacy[\s\S]+could not be linked/);
});

test('ZIP jobs reject an HTTP-only ZIP service before reading lineage or queuing', async () => {
    const files = { setFiles: async () => ({ files: [{ path: 'example.txt' }] }) } as unknown as FilesService;
    const registry = {
        hasActiveConsumer: () => true,
        get: () => ({ adapter: 'elg' }),
    } as unknown as ServiceRegistry;
    const zip = new ZipJobs(new DataLayout('.'), files, {} as Publisher, 1000, {} as ZipLineage, registry);
    await assert.rejects(() => zip.create('#10:1', '#2:1'), (error: unknown) =>
        Boom.isBoom(error) && error.output.statusCode === 503 && /disk mode.*MD_PATH/.test(error.message));
});
