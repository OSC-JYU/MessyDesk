import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArcadeClient } from '../../src/platform/arcade/client.ts';
import { backfillProjectMemberships, ensureSchema } from '../../src/platform/arcade/schema.ts';

test('startup can index Project.label on an existing legacy database without the property', async () => {
    let hasLabel = false;
    let hasIndex = false;
    const warnings: string[] = [];
    await ensureSchema({
        legacy: true,
        sql: async (command) => {
            if (command.startsWith('CREATE PROPERTY Project.label IF NOT EXISTS STRING')) hasLabel = true;
            return { result: [] };
        },
        ensureIndex: async (type, property) => {
            if (type !== 'Project' || property !== 'label') return;
            if (!hasLabel) throw new Error('The property does not exist');
            hasIndex = true;
        },
    }, (warning) => warnings.push(warning));
    assert.deepEqual(warnings, []);
    assert.ok(hasIndex);
});

test('startup backfill creates membership schema and promotes legacy owners', async () => {
    const statements: string[] = [];
    const db = {
        sql: async (command: string) => {
            statements.push(command);
            return { result: [] };
        },
        rows: async () => [{ rid: '#2:1' }],
        edgesOf: async (_direction: string, edge: string) => {
            if (edge === 'HAS_OWNER') return [{ target: '#2:1', source: '#3:1' }];
            return [{ rid: '#4:1', role: 'editor' }];
        },
    } as unknown as ArcadeClient;

    await backfillProjectMemberships(db);

    assert.ok(statements.includes('CREATE EDGE TYPE HAS_MEMBER IF NOT EXISTS'));
    assert.ok(statements.includes('CREATE PROPERTY HAS_MEMBER.role IF NOT EXISTS STRING'));
    assert.ok(statements.includes('CREATE EDGE HAS_MEMBER FROM #2:1 TO #3:1 IF NOT EXISTS'));
    assert.ok(statements.includes("UPDATE #4:1 SET role = 'owner'"));
});
