import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProcessingService } from '../../src/modules/processing/processing.ts';
import type { PipelineRun } from '../../src/modules/pipelines/runs.ts';

test('pipeline jobs consume only the checkpoint files and recombination receives them in page order', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'md-pipeline-processing-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const projectRid = '#2:1';
    const files = new Map([
        ['#6:1', { '@rid': '#6:1', '@type': 'File', project_rid: projectRid, path: 'input.pdf', type: 'original-pdf', extension: 'pdf', label: 'input.pdf' }],
        ['#6:2', { '@rid': '#6:2', '@type': 'File', project_rid: projectRid, path: 'z.jpg', type: 'image', extension: 'jpg', page_number: 1 }],
        ['#6:3', { '@rid': '#6:3', '@type': 'File', project_rid: projectRid, path: 'a.jpg', type: 'image', extension: 'jpg', page_number: 2 }],
    ]);
    for (const file of files.values()) {
        file.path = path.join(dir, file.path);
        await fs.writeFile(file.path, '');
    }
    const descriptors = new Map([
        ['merge', {
            id: 'merge', consumers: ['worker'], tasks: {
                combine: { name: 'Combine', behaviour: 'whole-set', output: 'file', supported_types: ['image'] },
                accumulate: { name: 'Accumulate', behaviour: 'many-to-one', output: 'file', supported_types: ['image'] },
            },
        }],
        ['md-pypdf_fs', {
            id: 'md-pypdf_fs', consumers: ['worker'], tasks: {
                split: { name: 'Split', behaviour: 'one-to-many', supported_types: ['original-pdf'] },
            },
        }],
    ]);
    const attempts: string[] = [];
    type Deps = ConstructorParameters<typeof ProcessingService>[0];
    const processing = new ProcessingService({
        db: { firstByRid: async () => ({ active: true, service_groups: [] }) } as Pick<Deps['db'], 'firstByRid'> as Deps['db'],
        files: { metadata: async (rid: string) => files.get(rid) } as Pick<Deps['files'], 'metadata'> as Deps['files'],
        registry: { get: (name: string) => descriptors.get(name) } as Pick<Deps['registry'], 'get'> as Deps['registry'],
        nodes: {
            createProcess: async (_msg: unknown, identity: { attemptId: string }) => {
                attempts.push(identity.attemptId);
                return { '@rid': '#5:1', path: path.join(dir, 'files') };
            },
        } as Pick<Deps['nodes'], 'createProcess'> as Deps['nodes'],
    } as Deps);
    const run: PipelineRun = {
        id: 'run', definitionId: 'recipe', projectRid, userRid: '#9:1', sourceRids: ['#6:1'],
        steps: [{ serviceId: 'merge', taskId: 'combine', params: {} }], status: 'running',
        inputIndex: 0, stepIndex: 0, inputRids: ['#6:3', '#6:2'], attemptId: 'step-attempt', error: null,
    };
    const wholeSet = await processing.preparePipelineStep(run);
    assert.equal(wholeSet.length, 1);
    assert.equal(wholeSet[0].queue, 'merge_batch');
    assert.equal(wholeSet[0].message.whole_set, true);
    assert.deepEqual(wholeSet[0].message.files, [files.get('#6:2'), files.get('#6:3')]);
    assert.deepEqual(wholeSet[0].message.root_source, files.get('#6:1'));
    const perPage = await processing.preparePipelineStep({
        ...run, attemptId: 'grouped', steps: [{ serviceId: 'merge', taskId: 'accumulate', params: {} }],
    });
    assert.deepEqual(perPage.map(({ message }) => [message.file, message.current_file, message.total_files]), [
        [files.get('#6:2'), 1, 2], [files.get('#6:3'), 2, 2],
    ]);
    await assert.rejects(processing.preparePipelineStep({ ...run, inputRids: ['#6:8'] }), /missing or not accessible/);
    await assert.rejects(processing.preparePipelineStep({
        ...run, inputRids: ['#6:1'], steps: [{ serviceId: 'md-pypdf_fs', taskId: 'split', params: {} }],
    }), /must keep its source/);
    assert.deepEqual(attempts, ['step-attempt', 'grouped'], 'invalid settings and inputs do not create an attempt node');
});
