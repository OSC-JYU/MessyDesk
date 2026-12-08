import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    get, post, put, del, call, OTHER, onlyNew, onlyOld, ensureOtherUser, uniq, stripHash,
    createProject, createSet, upload, PNG_1x1, SseListener, waitFor, FakeConsumer, sampleDescriptor,
} from './helpers.ts';

test('POST /api/projects creates a project with an expiration date', async () => {
    const label = uniq('Desk');
    const project = await createProject(label);
    assert.match(project['@rid'], /^#\d+:\d+$/);
    assert.equal(project['@type'], 'Project');
    assert.equal(project.label, label);
    assert.equal(project.description, 'contract test');
    assert.match(project.expiration_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(project.uuid);
});

test('duplicate project label is rejected', async () => {
    const label = uniq('Dup');
    await createProject(label);
    const res = await post('/api/projects', { label });
    assert.ok(res.status >= 400);
    if (process.env.TARGET !== 'old') assert.equal(res.status, 409);
});

test('project without label is rejected', async () => {
    const res = await post('/api/projects', { description: 'x' });
    assert.ok(res.status >= 400);
    if (process.env.TARGET !== 'old') assert.equal(res.status, 400);
});

test('GET /api/projects lists own projects sorted by label with counts', async () => {
    const project = await createProject(uniq('AAA list'));
    const res = await get('/api/projects');
    assert.equal(res.status, 200);
    const row = res.body.find((p: any) => p['@rid'] === project['@rid']);
    assert.ok(row);
    assert.equal(row.label, project.label);
    assert.equal(row.node_count, 0);
    assert.equal(row.file_count, 0);
    const labels = res.body.map((p: any) => String(p.label || '').toUpperCase());
    assert.deepEqual(labels, [...labels].sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)));

    await ensureOtherUser();
    const others = await get('/api/projects', { user: OTHER });
    assert.ok(!others.body.find((p: any) => p['@rid'] === project['@rid']));
});

test('desk sharing grants role-based access and supports owner transfer', { skip: onlyNew }, async () => {
    const project = await createProject();
    const projectRid = stripHash(project['@rid']);
    const file = (await upload(project['@rid'], [
        { name: 'shared.txt', type: 'text/plain', content: 'shared desk content' },
    ])).body;
    const memberRid = await ensureOtherUser();
    const memberPath = `/api/projects/${projectRid}/members`;

    const added = await post(memberPath, { email: OTHER, role: 'viewer' });
    assert.equal(added.status, 200, added.text);
    assert.equal(added.body.find((member: any) => member.rid === memberRid)?.role, 'viewer');
    assert.equal((await post(memberPath, { email: OTHER, role: 'editor' })).status, 409);

    const desk = (await get('/api/projects', { user: OTHER })).body.find((row: any) => row['@rid'] === project['@rid']);
    assert.equal(desk?.role, 'viewer');
    const graph = await get(`/api/projects/${projectRid}`, { user: OTHER });
    assert.equal(graph.status, 200);
    assert.equal(graph.body.role, 'viewer');
    assert.ok(graph.body.nodes.some((node: any) => node.data.id === file['@rid']));
    assert.equal((await get(`/api/files/${stripHash(file['@rid'])}`, { user: OTHER })).text, 'shared desk content');
    assert.equal((await put(`/api/projects/${projectRid}`, { key: 'description', value: 'no' }, { user: OTHER })).status, 404);
    assert.equal((await post(memberPath, { email: uniq('missing') + '@invalid.test', role: 'viewer' })).status, 404);
    assert.equal((await get(memberPath, { user: OTHER })).status, 404);
    assert.equal((await upload(project['@rid'], [{ name: 'blocked.txt', type: 'text/plain', content: 'no' }], undefined, OTHER)).status, 404);

    assert.equal((await put(`${memberPath}/${stripHash(memberRid)}`, { role: 'coder' })).status, 200);
    assert.equal((await post(`/api/projects/${projectRid}/sets`, { label: 'blocked' }, { user: OTHER })).status, 404);
    assert.equal((await put(`${memberPath}/${stripHash(memberRid)}`, { role: 'editor' })).status, 200);
    assert.equal((await put(`/api/projects/${projectRid}`, { key: 'description', value: 'edited' }, { user: OTHER })).status, 200);
    assert.equal((await get(memberPath, { user: OTHER })).status, 404);
    assert.equal((await post(memberPath, { email: uniq('blocked') + '@invalid.test', role: 'viewer' }, { user: OTHER })).status, 404);

    const adminRid = (await get('/api/me')).body.rid;
    assert.equal((await put(`${memberPath}/${stripHash(memberRid)}`, { role: 'owner' })).status, 200);
    assert.equal((await put(`${memberPath}/${stripHash(memberRid)}`, { role: 'editor' }, { user: OTHER })).status, 409);
    assert.equal((await del(`${memberPath}/${stripHash(memberRid)}`, { user: OTHER })).status, 409);

    assert.equal((await put(`${memberPath}/${stripHash(adminRid)}`, { role: 'viewer' }, { user: OTHER })).status, 200);
    assert.ok(!(await get('/api/projects')).body.some((row: any) => row['@rid'] === project['@rid']));
    assert.equal((await del(`${memberPath}/${stripHash(adminRid)}`, { user: OTHER })).status, 200);
    assert.equal((await get(`/api/files/${stripHash(file['@rid'])}`)).status, 404);
    assert.equal((await get(`/api/files/${stripHash(file['@rid'])}`, { user: OTHER })).status, 200);
    assert.equal((await del(`${memberPath}/${stripHash(memberRid)}`, { user: OTHER })).status, 409);
});

test('PUT /api/projects/{rid} renames, other users cannot', async () => {
    const project = await createProject();
    const label = uniq('Renamed');
    const res = await put(`/api/projects/${stripHash(project['@rid'])}`, { key: 'label', value: label });
    assert.equal(res.status, 200);
    const list = await get('/api/projects');
    assert.equal(list.body.find((p: any) => p['@rid'] === project['@rid']).label, label);

    await ensureOtherUser();
    const forbidden = await put(`/api/projects/${stripHash(project['@rid'])}`, { key: 'label', value: 'x' }, { user: OTHER });
    assert.equal(forbidden.status, 400);
    const bad = await put(`/api/projects/${stripHash(project['@rid'])}`, { key: 'owner', value: 'x' });
    assert.equal(bad.status, 400);
});

test('storage summary and update-size', async () => {
    const summary = await get('/api/projects/storage-summary');
    assert.equal(summary.status, 200);
    assert.equal(typeof summary.body.used_mb, 'number');
    assert.equal(typeof summary.body.quota_gb, 'number');
    assert.equal(summary.body.quota_mb, summary.body.quota_gb * 1024);
    assert.equal(typeof summary.body.used_percent, 'number');

    const sizes = await post('/api/projects/update-size');
    assert.equal(sizes.status, 200);
    assert.equal(typeof sizes.body.updated, 'number');
    assert.ok(Array.isArray(sizes.body.projects));
    if (sizes.body.projects.length) {
        const p = sizes.body.projects[0];
        assert.ok(p.rid && typeof p.size === 'number' && typeof p.bytes === 'number');
    }
});

test('sets: create, upload into it, list files and graph shape', async () => {
    const project = await createProject();
    const set = await createSet(project['@rid'], 'My set');
    assert.equal(set['@type'], 'Set');
    assert.equal(set.label, 'My set');
    assert.equal(set.project_rid, project['@rid']);
    assert.ok(set.path && set.filepath.endsWith('set.json'));

    const many = await upload(project['@rid'], [
        { name: 'a.txt', type: 'text/plain', content: 'alpha text' },
        { name: 'b.txt', type: 'text/plain', content: 'beta text' },
    ], set['@rid']);
    assert.equal(many.status, 200);
    assert.equal(many.body.total, 2);
    assert.equal(many.body.uploaded.length, 2);
    assert.deepEqual(many.body.failed, []);

    const files = await get(`/api/sets/${stripHash(set['@rid'])}/files?skip=0&limit=10`);
    assert.equal(files.status, 200);
    assert.equal(files.body.file_count, 2);
    assert.equal(files.body.limit, 10);
    assert.equal(files.body.skip, 0);
    assert.deepEqual(files.body.files.map((f: any) => f.label), ['a.txt', 'b.txt']);
    const f = files.body.files[0];
    assert.equal(f.type, 'text');
    assert.equal(f.set, set['@rid']);
    assert.ok(Array.isArray(f.entities));
    assert.match(f.thumb, /api\/thumbnails\//);

    const mixed = await upload(project['@rid'], [{ name: 'c.png', type: 'image/png', content: PNG_1x1 }], set['@rid']);
    assert.equal(mixed.status, 400);

    const graph = await get(`/api/projects/${stripHash(project['@rid'])}`);
    assert.equal(graph.status, 200);
    assert.ok(Array.isArray(graph.body.nodes) && Array.isArray(graph.body.edges));
    const setNode = graph.body.nodes.find((n: any) => n.data.id === set['@rid']);
    assert.ok(setNode);
    assert.equal(setNode.data.type, 'Set');
    assert.equal(setNode.data._type, 'Set');
    assert.equal(setNode.data.name, 'My set');
    assert.equal(setNode.data.count, 2);
    assert.deepEqual(setNode.data.types, ['text']);
    assert.equal(setNode.data.processed, false);
    assert.equal(setNode.data.text_samples.length, 2);
    assert.ok(Array.isArray(setNode.data.paths));
    assert.ok(!graph.body.nodes.find((n: any) => n.data.name === 'a.txt'), 'set members are not desk nodes');
});

test('upload a text file to the desk, read it back', async () => {
    const project = await createProject();
    const sse = await new SseListener().open();
    try {
        const res = await upload(project['@rid'], [{ name: 'note.txt', type: 'text/plain', content: 'Hello world from contract' }]);
        assert.equal(res.status, 200);
        const file = res.body;
        assert.equal(file['@type'], 'File');
        assert.equal(file.type, 'text');
        assert.equal(file.extension, 'txt');
        assert.equal(file.label, 'note.txt');
        assert.equal(file.original_filename, 'note.txt');
        assert.equal(file.project_rid, project['@rid']);
        assert.ok(file.path.endsWith('.txt'));
        assert.equal(typeof file.metadata.size, 'number');
        assert.equal(file.info, 'Hello world from contract...');
        assert.equal(file._type, 'text');

        const add = await sse.waitFor((e) => e.command === 'add' && e.node?.['@rid'] === file['@rid']);
        assert.equal(add.type, 'text');
        assert.equal(add.image, 'api/thumbnails');

        const content = await get(`/api/files/${stripHash(file['@rid'])}`);
        assert.equal(content.status, 200);
        assert.equal(content.text, 'Hello world from contract');
        assert.match(content.headers.get('content-type') || '', /text\/plain/);

        const doc = await get(`/api/documents/${stripHash(file['@rid'])}`);
        assert.equal(doc.status, 200);
        assert.equal(doc.body['@rid'], file['@rid']);
        assert.deepEqual(doc.body.entities, []);

        const graph = await get(`/api/projects/${stripHash(project['@rid'])}`);
        const node = graph.body.nodes.find((n: any) => n.data.id === file['@rid']);
        assert.ok(node);
        assert.equal(node.data.type, 'text');
        assert.equal(node.data._type, 'File');
        assert.equal(node.data.name, 'note.txt');
        assert.ok(node.data.image.startsWith('/api/thumbnails/'));
    } finally {
        sse.close();
    }
});

test('multi-file upload onto the desk is rejected', async () => {
    const project = await createProject();
    const res = await upload(project['@rid'], [
        { name: 'a.txt', type: 'text/plain', content: 'a' },
        { name: 'b.txt', type: 'text/plain', content: 'b' },
    ]);
    assert.equal(res.status, 400);
});

test('direct PDF uploads are rejected before saving files when PyPDF is unregistered', { skip: onlyNew }, async (t) => {
    const service = await get('/api/services');
    assert.equal(service.status, 200, service.text);
    if (service.body['md-pypdf_fs']) return t.skip('Requires a backend without PyPDF registered');

    const project = await createProject();
    const pdf = { name: 'report.PDF', type: 'application/octet-stream', content: '%PDF-1.4' };
    const deskUpload = await upload(project['@rid'], [pdf]);
    assert.equal(deskUpload.status, 503, deskUpload.text);
    assert.match(deskUpload.body.message, /administrator to register PyPDF/);
    const graph = await get(`/api/projects/${stripHash(project['@rid'])}`);
    assert.deepEqual(graph.body.nodes, []);

    const set = await createSet(project['@rid'], 'Upload target');
    const text = { name: 'notes.txt', type: 'text/plain', content: 'notes' };
    const mixedUpload = await upload(project['@rid'], [text, pdf], set['@rid']);
    assert.equal(mixedUpload.status, 503, mixedUpload.text);
    assert.match(mixedUpload.body.message, /administrator to register PyPDF/);
    const listing = await get(`/api/sets/${stripHash(set['@rid'])}/files`);
    assert.deepEqual(listing.body.files, []);
    const textUpload = await upload(project['@rid'], [text], set['@rid']);
    assert.equal(textUpload.status, 200, textUpload.text);
});

test('an uploaded PDF is split into a visible set and retains only source provenance', { skip: onlyNew }, async () => {
    const project = await createProject();
    const splitter = new FakeConsumer(sampleDescriptor('md-pypdf_fs', { supported_types: ['pdf'], tasks: {} }));
    await splitter.register();
    try {
        await splitter.unregister();
        const res = await upload(project['@rid'], [{ name: 'x.pdf', type: 'application/pdf', content: '%PDF-1.4' }]);
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body['@type'], 'Set');
        const set = res.body['@rid'];
        const waiting = await get(`/api/projects/${stripHash(project['@rid'])}`);
        assert.ok(waiting.body.nodes.some((node: any) => node.data.id === set && node.data.pdf_split.status === 'waiting'));
        await splitter.register();
        const job = await splitter.claimWait((entry) => entry.payload.output_set === set);
        assert.equal(job.payload.role, 'pdf_intake');
        const source = job.payload.file['@rid'];
        assert.equal(job.payload.file.set, undefined);
        const desk = await get(`/api/projects/${stripHash(project['@rid'])}`);
        assert.ok(desk.body.nodes.some((node: any) => node.data.id === set && node.data.pdf_split.status === 'running'));
        assert.ok(!desk.body.nodes.some((node: any) => node.data.id === source));
        const page = { label: 'page_001.pdf', type: 'pdf', extension: 'pdf', page_number: 1 };
        const send = (number: number, extra: Record<string, unknown>) => splitter.sendFile(job.payload, '%PDF-1.4', { ...page, page_number: number }, extra);
        const partial = await send(1, { response: { page_count: 2, failed_pages: [{ page: 2 }] }, file_count: 1, file_total: 1 });
        assert.equal(partial.status, 422, partial.text);
        assert.equal((await get(`/api/files/${stripHash(source)}`)).status, 200);
        assert.equal((await splitter.error(job.payload, { message: 'Page 2 failed' })).status, 200);
        assert.equal((await splitter.complete(job.id)).status, 200);
        assert.equal((await post(`/api/sets/${stripHash(set)}/pdf-intake/retry`)).status, 200);
        const retry = await splitter.claimWait((entry) => entry.payload.output_set === set);
        for (const number of [1, 2]) {
            const result = await splitter.sendFile(retry.payload, '%PDF-1.4', { ...page, page_number: number }, {
                response: { page_count: 2 }, file_count: number, file_total: 2,
            });
            assert.equal(result.status, 200, result.text);
        }
        assert.equal((await splitter.complete(retry.id)).status, 200);
        assert.equal((await get(`/api/files/${stripHash(source)}`)).status, 404);
        const listing = await get(`/api/sets/${stripHash(set)}/files`);
        assert.deepEqual(listing.body.files.map((file: any) => [file.label, file.origin_rid]), [['x..001.pdf', source], ['x..002.pdf', source]]);
        const pageRid = listing.body.files[0]['@rid'];
        const ancestors = await get(`/api/files/${stripHash(pageRid)}/ancestors`);
        assert.ok(ancestors.body.some((node: any) => node['@rid'] === source && node._file_removed));

        const target = await createSet(project['@rid'], 'Existing mixed set');
        const mixed = await upload(project['@rid'], [
            { name: 'notes.txt', type: 'text/plain', content: 'keep this' },
            { name: 'other.pdf', type: 'application/pdf', content: '%PDF-1.4' },
        ], target['@rid']);
        assert.equal(mixed.status, 200, mixed.text);
        assert.deepEqual(mixed.body.failed, []);
        const laterChunk = await upload(project['@rid'], [
            { name: 'data.csv', type: 'text/csv', content: 'column\nvalue' },
        ], target['@rid']);
        assert.equal(laterChunk.status, 200, laterChunk.text);
        const other = await splitter.claimWait((entry) => entry.payload.output_set === target['@rid']);
        const result = await splitter.sendFile(other.payload, '%PDF-1.4', page, { response: { page_count: 1 }, file_count: 1, file_total: 1 });
        assert.equal(result.status, 200, result.text);
        assert.equal((await splitter.complete(other.id)).status, 200);
        const targetFiles = await get(`/api/sets/${stripHash(target['@rid'])}/files`);
        assert.deepEqual(targetFiles.body.files.map((file: any) => file.label).sort(), ['data.csv', 'notes.txt', 'other..001.pdf']);
    } finally {
        await splitter.unregister();
    }
});

test('upload to an unknown or foreign project is 404', async () => {
    const project = await createProject();
    await ensureOtherUser();
    const res = await upload(project['@rid'], [{ name: 'a.txt', type: 'text/plain', content: 'a' }], undefined, OTHER);
    assert.equal(res.status, 404);
});

test('files: other users cannot read', async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'secret.txt', type: 'text/plain', content: 'secret' }])).body;
    await ensureOtherUser();
    const res = await get(`/api/files/${stripHash(file['@rid'])}`, { user: OTHER });
    assert.ok([403, 404].includes(res.status));
    const doc = await get(`/api/documents/${stripHash(file['@rid'])}`, { user: OTHER });
    assert.equal(doc.status, 404);
    const graph = await get(`/api/projects/${stripHash(project['@rid'])}`, { user: OTHER });
    assert.deepEqual(graph.body.nodes, []);
});

test('text version and revert', async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'edit.txt', type: 'text/plain', content: 'original' }])).body;
    const rid = stripHash(file['@rid']);
    const sse = await new SseListener().open();
    try {
        const v = await post(`/api/files/${rid}/version`, { content: 'edited text' });
        assert.equal(v.status, 200);
        assert.equal(v.body.edited.task, 'text-edit');
        assert.equal((await get(`/api/files/${rid}`)).text, 'edited text');
        const upd = await sse.waitFor((e) => e.command === 'update' && e.target === file['@rid'] && e.node?.edited);
        assert.equal(typeof upd.node.thumbnail_version, 'number');

        const r = await post(`/api/files/${rid}/revert`);
        assert.equal(r.status, 200);
        assert.equal(r.body.edited, undefined);
        assert.equal((await get(`/api/files/${rid}`)).text, 'original');
        const again = await post(`/api/files/${rid}/revert`);
        assert.equal(again.status, 409);
        const empty = await post(`/api/files/${rid}/version`, {});
        assert.equal(empty.status, 400);
    } finally {
        sse.close();
    }
});

test('graph vertex attribute update and delete', async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'v.txt', type: 'text/plain', content: 'v' }])).body;
    const rid = stripHash(file['@rid']);
    const sse = await new SseListener().open();
    try {
        const res = await post(`/api/graph/vertices/${rid}`, { key: 'description', value: 'described' });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body, { nodes: [], edges: [] });
        await sse.waitFor((e) => e.command === 'update' && e.target === file['@rid'] && e.description === 'described');
    } finally {
        sse.close();
    }
    const doc = await get(`/api/documents/${rid}`);
    assert.equal(doc.body.description, 'described');
    const bad = await post(`/api/graph/vertices/${rid}`, { key: 'owner', value: 'x' });
    assert.ok(bad.status >= 400);

    await ensureOtherUser();
    const foreign = await call('DELETE', `/api/graph/vertices/${rid}`, { user: OTHER });
    assert.ok([403, 404].includes(foreign.status));

    const deleted = await del(`/api/graph/vertices/${rid}`);
    assert.equal(deleted.status, 200);
    // Deletes finish in the background (plan/decisions.md G5); the node is gone for the user at once.
    if (process.env.TARGET !== 'old') assert.equal(deleted.body.status, 'deleting');
    else assert.equal(deleted.body.deleted, 1);
    assert.equal((await get(`/api/documents/${rid}`)).status, 404);
    assert.equal((await del(`/api/graph/vertices/${rid}`)).status, 404);
});

test('traverse and ancestors', async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 't.txt', type: 'text/plain', content: 't' }])).body;
    const rid = stripHash(file['@rid']);
    const tr = await get(`/api/graph/traverse/${rid}/out`);
    assert.equal(tr.status, 200);
    assert.deepEqual(tr.body.map((n: any) => n['@type']), ['File']);
    const anc = await get(`/api/files/${rid}/ancestors`);
    assert.equal(anc.status, 200);
    assert.deepEqual(anc.body, []);
    await ensureOtherUser();
    const foreign = await get(`/api/files/${rid}/ancestors`, { user: OTHER });
    assert.equal(foreign.status, 403);
});

test('DELETE /api/projects/{rid} removes the project', async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'd.txt', type: 'text/plain', content: 'd' }])).body;
    await ensureOtherUser();
    const foreign = await del(`/api/projects/${stripHash(project['@rid'])}`, { user: OTHER });
    assert.equal(foreign.status, 404);
    const res = await del(`/api/projects/${stripHash(project['@rid'])}`);
    assert.equal(res.status, 200);
    assert.equal(res.body, project['@rid']);
    const list = await get('/api/projects');
    assert.ok(!list.body.find((p: any) => p['@rid'] === project['@rid']));
    if (process.env.TARGET !== 'old') {
        // The desk's content goes with it (the old backend left files behind).
        // It is deleted in the background (decisions G5).
        await waitFor(async () => (await get(`/api/files/${stripHash(file['@rid'])}`)).status === 404);
    }
});

test('set zip job: queued job and status', async () => {
    const project = await createProject();
    const set = await createSet(project['@rid']);
    await upload(project['@rid'], [{ name: 'z.txt', type: 'text/plain', content: 'z' }], set['@rid']);
    const job = await post(`/api/sets/${stripHash(set['@rid'])}/files/zip/jobs`);
    assert.equal(job.status, 202);
    assert.equal(job.body.status, 'queued');
    assert.equal(job.body.status_url, `/api/sets/${stripHash(set['@rid'])}/files/zip/jobs/${job.body.job_id}`);
    assert.equal(job.body.download_url, `${job.body.status_url}/download`);
    const status = await get(job.body.status_url);
    assert.equal(status.status, 200);
    assert.equal(status.body.status, 'processing');
    const dl = await get(job.body.download_url);
    assert.equal(dl.status, 409);
    const missing = await get(`/api/sets/${stripHash(set['@rid'])}/files/zip/jobs/00000000-0000-0000-0000-000000000000`);
    assert.equal(missing.status, 404);

    const empty = await createSet(project['@rid'], 'empty');
    const none = await post(`/api/sets/${stripHash(empty['@rid'])}/files/zip/jobs`);
    assert.equal(none.status, 404);
});

test('set thumbnails re-queue', async () => {
    const project = await createProject();
    const set = await createSet(project['@rid']);
    await upload(project['@rid'], [{ name: 'p.png', type: 'image/png', content: PNG_1x1 }], set['@rid'], undefined, '?no-thumbnails=true');
    const res = await post(`/api/sets/${stripHash(set['@rid'])}/thumbnails`);
    assert.equal(res.status, 202);
    assert.equal(res.body.set_rid, set['@rid']);
    assert.equal(res.body.total_files, 1);
    assert.equal(res.body.queued, 1);
    assert.deepEqual(res.body.queued_by_type, { image: 1, pdf: 0 });
});

test('image upload extracts dimensions', async () => {
    const project = await createProject();
    const res = await upload(project['@rid'], [{ name: 'dot.png', type: 'image/png', content: PNG_1x1 }], undefined, undefined, '?no-thumbnails=true');
    assert.equal(res.status, 200);
    assert.equal(res.body.type, 'image');
    assert.equal(res.body.metadata.width, 1);
    assert.equal(res.body.metadata.height, 1);
    const content = await get(`/api/files/${stripHash(res.body['@rid'])}`);
    assert.equal(content.status, 200);
    assert.match(content.headers.get('content-type') || '', /image\/png/);
    const thumb = await get(`/api/thumbnails/${res.body.path.split('/').slice(0, -1).join('/')}`);
    assert.equal(thumb.status, 404);
});

test('dropped routes', { skip: onlyNew }, async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'x.txt', type: 'text/plain', content: 'x' }])).body;
    for (const [m, p] of [
        ['GET', '/events/test'],
        ['PUT', `/api/files/${stripHash(file['@rid'])}`],
        ['GET', `/api/graph/vertices/${stripHash(file['@rid'])}`],
        ['GET', `/api/projects/${stripHash(project['@rid'])}/files`],
        ['GET', '/api/queue/sweeper/summary'],
        ['GET', '/api/nomad/status'],
    ] as const) {
        const res = await call(m, p);
        assert.equal(res.status, 404, `${m} ${p}`);
    }
});

test('old: PUT /api/files/{rid} is a no-op returning the node', { skip: onlyOld }, async () => {
    const project = await createProject();
    const file = (await upload(project['@rid'], [{ name: 'x.txt', type: 'text/plain', content: 'x' }])).body;
    const res = await put(`/api/files/${stripHash(file['@rid'])}`, { label: 'y' });
    assert.equal(res.status, 200);
    assert.equal(res.body.label, 'x.txt');
});

test('desk cover: first image by default, a chosen file, an upload, back to default', { skip: onlyNew }, async () => {
    const desk = await createProject(uniq('Cover'));
    const rid = stripHash(desk['@rid']);
    const coverOf = async () => (await get('/api/projects')).body.find((p: any) => p['@rid'] === desk['@rid']).cover;
    assert.equal(await coverOf(), null, 'a desk without images has no cover');

    const first = (await upload(desk['@rid'], [{ name: 'a.png', type: 'image/png', content: PNG_1x1 }])).body;
    const second = (await upload(desk['@rid'], [{ name: 'b.png', type: 'image/png', content: PNG_1x1 }])).body;
    const auto = await coverOf();
    assert.equal(auto.kind, 'first-image');
    assert.equal(auto.file, first['@rid']);
    assert.match(auto.url, /api\/thumbnails\//);

    const chosen = await put(`/api/projects/${rid}/cover-file`, { file: second['@rid'] });
    assert.equal(chosen.status, 200, chosen.text);
    const picked = await coverOf();
    assert.equal(picked.kind, 'file');
    assert.equal(picked.file, second['@rid']);

    // Only images of your own desk can be the cover.
    const text = (await upload(desk['@rid'], [{ name: 'n.txt', type: 'text/plain', content: 'x' }])).body;
    assert.equal((await put(`/api/projects/${rid}/cover-file`, { file: text['@rid'] })).status, 400);
    const foreign = await createProject();
    const alien = (await upload(foreign['@rid'], [{ name: 'c.png', type: 'image/png', content: PNG_1x1 }])).body;
    assert.equal((await put(`/api/projects/${rid}/cover-file`, { file: alien['@rid'] })).status, 404);

    const uploaded = await call('PUT', `/api/projects/${rid}/cover`, { headers: { 'content-type': 'image/png' }, rawBody: PNG_1x1 });
    assert.equal(uploaded.status, 200, uploaded.text);
    const own = await coverOf();
    assert.equal(own.kind, 'upload');
    const image = await call('GET', `/api/projects/${rid}/cover`, { raw: true });
    assert.equal(image.status, 200);
    assert.match(image.headers.get('content-type') || '', /image\/png/);
    const bad = await call('PUT', `/api/projects/${rid}/cover`, { headers: { 'content-type': 'image/gif' }, rawBody: PNG_1x1 });
    assert.ok(bad.status >= 400);

    assert.equal((await del(`/api/projects/${rid}/cover`)).status, 200);
    assert.equal((await coverOf()).kind, 'first-image');
    assert.equal((await call('GET', `/api/projects/${rid}/cover`, { raw: true })).status, 404);

    // The description is saved with the desk.
    assert.equal((await put(`/api/projects/${rid}`, { key: 'description', value: 'About this desk' })).status, 200);
    assert.equal((await get('/api/projects')).body.find((p: any) => p['@rid'] === desk['@rid']).description, 'About this desk');
});
