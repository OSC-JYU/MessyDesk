import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeskGraph } from '../../src/modules/projects/desk-graph.ts';
import { ArcadeClient } from '../../src/platform/arcade/client.ts';

test('a process reconstructed for the desk keeps its description separate from its info', async (t) => {
    const db = new ArcadeClient({ url: 'http://unused', user: '', password: undefined, legacy: false, writeRetries: 1, backoffBaseMs: 0, backoffMaxMs: 0 });
    const description = 'Find the text lines on the page and read them.';
    const info = 'Text recognised with nafrec';
    t.mock.method(db, 'firstByRid', async () => ({ node_type: 'Process', label: 'Recognise text', description, info }));
    const graph = await new DeskGraph(db, '').toVueFlow({
        vertices: [
            { r: '#1:1', t: 'File', p: { type: 'image' } },
            { r: '#1:2', t: 'Set', p: { label: 'Recognised text' } },
        ],
        edges: [{ r: '#2:1', t: 'DERIVED_FROM', i: '#1:1', o: '#1:2', p: { process_rid: '#3:1' } }],
    });

    const process = graph.nodes.find(({ data }) => data.id === '#3:1');
    assert.ok(process);
    assert.equal(process.data.description, description);
    assert.equal(process.data.info, info);
});
