import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { RoisService } from '../../src/modules/rois/rois.ts';

test('copies saved regions by book parity and leaves existing regions alone', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'md-roi-copy-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = '#1:1';
    const set = '#1:2';
    const user = '#2:1';
    const image = '#3:1';
    const projectRid = '#9:1';
    const files = [
        { '@rid': image, origin_rid: '#4:1', page_number: 1 },
        { '@rid': '#3:2', origin_rid: '#4:1', page_number: 2 },
        { '@rid': '#3:3', origin_rid: '#4:1', page_number: 3 },
        { '@rid': '#3:4', origin_rid: '#4:2', page_number: 3 },
        { '@rid': '#3:5', origin_rid: '#4:2', page_number: 4 },
        { '@rid': '#3:6' },
        { '@rid': '#3:7' },
    ].map((file) => ({ ...file, type: 'image', label: file['@rid'], path: path.join(dir, 'image.png'), set: input }));
    const layout = { margin: { type: 'rect', label: 'Crop', left: 10, top: 5, width: 80, height: 90 } };
    const existing = { note: { type: 'circle', label: 'Keep', cx: 50, cy: 50, r: 10 } };
    const annotations = new Map<string, { '@rid': string; path: string }>();
    const written = new Map<string, { '@rid': string; path: string }>();
    for (const [i, [target, data]] of ([[image, layout], ['#3:4', existing], ['#3:6', {}]] as const).entries()) {
        const annotation = { '@rid': `#6:${i}`, path: path.join(dir, `${i}.json`) };
        annotations.set(target, annotation);
        await writeFile(annotation.path, JSON.stringify(data));
    }
    const lookup = async (rid: unknown) => {
        const node = rid === set ? { type: 'roi-set' } : files.find((file) => file['@rid'] === rid);
        assert.ok(node, `Unknown node: ${String(rid)}`);
        return { node, projectRid };
    };
    const deps: Parameters<typeof makeService> = [
        {
            first: async (_query: string, params: { image: string }) => ({ roi: annotations.get(params.image) }),
            rows: async () => [],
            edgesOf: async () => [{ source: input }],
        },
        {
            createVertex: async () => ({ '@rid': `#7:${written.size}`, uuid: 'test' }),
            connectDerivedFrom: async (rid: string, target: string) => {
                const annotation = { '@rid': rid, path: '' };
                annotations.set(target, annotation);
                written.set(rid, annotation);
            },
            setAttributes: async (rid: string, attributes: { path: string }) => {
                Object.assign(written.get(rid)!, attributes);
            },
        },
        {
            findOwned: lookup,
            requireOwned: lookup,
            canRead: async () => true,
            requireEditableProject: async () => 'editor',
        },
        {},
        { setSystemTag: async () => {} },
        { setFiles: async (_rid, _user, { skip }) => ({ file_count: files.length, files: files.slice(Number(skip), Number(skip) + 2) }) },
    ];
    const service = makeService(...deps);

    assert.deepEqual(await service.copy(image, set, 'odd', user), { copied: 2, skipped: 1 });
    assert.equal(annotations.has('#3:2'), false);
    assert.equal(annotations.has('#3:5'), false);
    assert.equal(annotations.has('#3:7'), false);
    assert.deepEqual(await service.read('#3:3', set, user), layout);
    assert.deepEqual(await service.read('#3:4', set, user), existing);
    assert.deepEqual(await service.read('#3:6', set, user), layout);

    assert.deepEqual(await service.copy(image, set, 'even', user), { copied: 3, skipped: 0 });
    assert.deepEqual(await service.copy(image, set, 'all', user), { copied: 0, skipped: 6 });
    assert.deepEqual(JSON.parse(await readFile(annotations.get(image)!.path, 'utf8')), layout);
});

function makeService(...deps: [...object[], ConstructorParameters<typeof RoisService>[5]]) {
    return new RoisService(...(deps as ConstructorParameters<typeof RoisService>));
}
