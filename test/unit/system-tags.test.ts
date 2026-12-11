import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../../src/platform/storage/fsutil.ts';
import { TagsService } from '../../src/modules/tags/tags.ts';

test('a system tag is a machine tag of type System, linked or unlinked on request', async () => {
    const tags: any = new TagsService({} as any, {} as any);
    const calls: any[] = [];
    tags.findOrCreateMachineEntity = async (...args: any[]) => (calls.push(['entity', ...args]), { '@rid': '#7:1' });
    tags.link = async (...args: any[]) => calls.push(['link', ...args]);
    tags.unlink = async (...args: any[]) => calls.push(['unlink', ...args]);
    await tags.setSystemTag('#9:1', 'edited', '#3:0', true);
    await tags.setSystemTag('#9:1', 'edited', '#3:0', false);
    assert.deepEqual(calls[0].slice(0, 5), ['entity', 'System', 'edited', '#3:0', null]);
    assert.deepEqual(calls[1], ['link', '#7:1', '#9:1', '#3:0', { created_by: 'machine', service_id: 'system', task: 'edited' }]);
    assert.deepEqual(calls[3], ['unlink', '#7:1', '#9:1', '#3:0']);
});

test('regions in a roi.json are counted from a list or a map', async () => {
    const { RoisService } = await import('../../src/modules/rois/rois.ts');
    assert.equal(RoisService.regionCount({ rois: [{ x: 1 }, { x: 2 }] }), 2);
    assert.equal(RoisService.regionCount({ rois: { a: {}, b: {}, c: {} } }), 3);
    assert.equal(RoisService.regionCount({ rois: [] }), 0);
    assert.equal(RoisService.regionCount(null), 0);
});

test('AI tag links keep the process that first attached the tag without duplicating it on reruns', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-autotag-link-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    await writeJson(root, 'tags.json', { file_tags: { '#9:1': [{ label: 'History' }] } });
    const user = '#3:0';
    const inserts: Array<Record<string, unknown>> = [];
    const tags = new TagsService({
        firstByRid: async () => ({ created_by: 'machine', owner: user }),
        first: async (sql: string) => {
            assert.doesNotMatch(sql, /process_rid/);
            return inserts.length ? { rid: '#8:1' } : null;
        },
        rowsByRids: async () => [],
        rows: async (sql: string) => sql.includes('FROM Entity') ? [{ '@rid': '#7:1' }] : [],
        sql: async (sql: string, params: Record<string, unknown>) => {
            assert.match(sql, /INSERT INTO TagLink[\s\S]+process_rid = :process_rid/);
            inserts.push(params);
            return { result: [{ '@rid': '#8:1' }] };
        },
    } as any, {
        findOwned: async () => ({ projectRid: '#1:1' }),
        canEdit: async () => true,
        projectRole: async () => 'editor',
    } as any);
    const message = { userId: user, service: { id: 'llm' }, task: { id: 'autotag', model: { id: 'classifier' } } };
    await tags.autotag(path.join(root, 'tags.json'), '#10:1', { ...message, process: { '@rid': '#30:1' } });
    await tags.autotag(path.join(root, 'tags.json'), '#10:1', { ...message, process: { '@rid': '#30:2' } });

    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].process_rid, '#30:1');
    assert.equal(inserts[0].model, 'classifier');
    assert.equal(inserts[0].t, '#9:1');
});
