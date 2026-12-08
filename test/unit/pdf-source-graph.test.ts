import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeskGraph } from '../../src/modules/projects/desk-graph.ts';

test('hidden PDF sources and their desk edges are omitted without hiding ordinary PDFs', async () => {
    const graph = new DeskGraph({} as any, '');
    const result = await graph.toVueFlow({
        vertices: [
            { r: '#1:1', t: 'File', p: { type: 'pdf', pdf_source: true, label: 'source.pdf' } },
            { r: '#1:2', t: 'File', p: { type: 'pdf', label: 'joined.pdf' } },
            { r: '#1:3', t: 'Set', p: { label: 'Pages' } },
        ],
        edges: [{ r: '#2:1', t: 'DERIVED_FROM', i: '#1:1', o: '#1:3', p: {} }],
    });
    assert.deepEqual(result.nodes.map((node) => node.data.id), ['#1:2', '#1:3']);
    assert.deepEqual(result.edges, []);
});
