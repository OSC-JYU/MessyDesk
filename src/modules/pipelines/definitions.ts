import Boom from '@hapi/boom';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import type { UserRecord } from '../../platform/http/auth.ts';
import { tryRid } from '../../platform/ids.ts';
import { exists, readJson } from '../../platform/storage/fsutil.ts';
import { EDGE } from '../../shared/graph-store.ts';
import type { AccessService } from '../access/access.ts';
import type { JobQueue } from '../queue/queue.ts';
import type { PipelineStep } from './runs.ts';

type Audience = { groups: string[]; users: string[] };

export interface PipelineDefinition {
    id: string;
    name: string;
    ownerRid: string;
    audience: Audience | null;
    steps: PipelineStep[];
}

export function canManagePipeline(definition: PipelineDefinition, user: UserRecord): boolean {
    return definition.audience ? user.access === 'admin' : definition.ownerRid === user.rid;
}

function canUse(definition: PipelineDefinition, user: UserRecord): boolean {
    return canManagePipeline(definition, user) || Boolean(definition.audience && (
        definition.audience.users.includes(user.id) || user.service_groups?.some((group) => definition.audience?.groups.includes(group))
    ));
}

export function pipelineView(definition: PipelineDefinition, user: UserRecord) {
    const editable = canManagePipeline(definition, user);
    return {
        id: definition.id, name: definition.name, editable, shared: Boolean(definition.audience),
        steps: definition.steps.map(({ serviceId, taskId }) => ({ serviceId, taskId })),
        ...(editable && definition.audience ? { audience: definition.audience } : {}),
    };
}

export class PipelineDefinitions {
    private readonly queue: JobQueue;

    constructor(queue: JobQueue) {
        this.queue = queue;
        this.queue.open().exec(`
            CREATE TABLE IF NOT EXISTS pipeline_definitions (id TEXT PRIMARY KEY, data TEXT NOT NULL)
        `);
    }

    list(user: UserRecord): PipelineDefinition[] {
        return this.queue.open().prepare('SELECT data FROM pipeline_definitions').all()
            .map(({ data }) => JSON.parse(String(data)) as PipelineDefinition)
            .filter((definition) => canUse(definition, user))
            .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    }

    require(id: string, user: UserRecord, edit = false): PipelineDefinition {
        const row = this.queue.open().prepare('SELECT data FROM pipeline_definitions WHERE id = ?').get(id);
        const definition: PipelineDefinition | null = row ? JSON.parse(String(row.data)) : null;
        if (!definition || !(edit ? canManagePipeline(definition, user) : canUse(definition, user))) throw Boom.notFound('Pipeline not found');
        return definition;
    }

    save(user: UserRecord, name: string, steps: PipelineStep[], audience: Audience | null, id?: string): PipelineDefinition {
        if (audience && user.access !== 'admin') throw Boom.forbidden('Only admins can assign shared pipelines');
        const current = id ? this.require(id, user, true) : null;
        if (current && Boolean(current.audience) !== Boolean(audience)) throw Boom.badRequest('Cannot change whether a saved pipeline is shared');
        const definition = { id: current?.id ?? randomUUID(), name, steps, audience, ownerRid: current?.ownerRid ?? user.rid };
        this.queue.open().prepare(`
            INSERT INTO pipeline_definitions (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data
        `).run(definition.id, JSON.stringify(definition));
        return definition;
    }
}

const NON_PORTABLE = /(?:api.?key|password|credential|secret|^(?:(?:access|auth|bearer|refresh)_?)?token$|(?:^|_)path$|(?:^|_)(?:project|set|file|user)_?(?:id|rid)$)/i;

function portableParams(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Boom.badData('Recorded task parameters must be an object');
    const review = (input: unknown) => {
        if (!input || typeof input !== 'object') return;
        for (const [key, nested] of Object.entries(input)) {
            if (NON_PORTABLE.test(key)) throw Boom.badData(`Recorded setting ${key} is not portable`);
            review(nested);
        }
    };
    review(value);
    return value as Record<string, unknown>;
}

async function recordedTask(process: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof process.task_payload_json === 'string') return JSON.parse(process.task_payload_json);
    if (typeof process.path === 'string' && process.path) {
        const dir = path.dirname(process.path);
        const params = path.join(dir, 'params.json');
        if (await exists(params)) return readJson(params);
        const message = path.join(dir, 'message.json');
        if (await exists(message)) return (await readJson(message))?.task;
    }
    throw Boom.badData('The original task settings were not retained');
}

export async function convertPipeline(db: Pick<ArcadeClient, 'rows' | 'edgesOf'>, access: Pick<AccessService, 'requireOwned'>, first: string, userRid: string): Promise<PipelineStep[]> {
    const steps: PipelineStep[] = [];
    const visited = new Set<string>();
    let processRid: string | null = first;
    let projectRid: string | null = null;
    while (processRid) {
        if (visited.has(processRid) || steps.length === 32) throw Boom.badData('Pipeline chain contains a cycle or exceeds 32 steps');
        visited.add(processRid);
        const owned = await access.requireOwned(processRid, userRid, 'Process');
        const { node } = owned;
        projectRid ??= owned.projectRid;
        if (owned.projectRid !== projectRid || !['Process', 'SetProcess'].includes(node['@type'])) {
            throw Boom.badData('The pipeline chain must contain processing steps from one project');
        }
        const outputs: Array<{ rid: string }> = await db.rows('SELECT DISTINCT @out AS rid FROM DERIVED_FROM WHERE process_rid = :process', { process: processRid });
        const rids = outputs.map(({ rid }) => tryRid(rid)).filter((rid) => rid !== null);
        if (!rids.length) throw Boom.badData(`Process ${processRid} has no recorded outputs`);
        let task: Record<string, unknown>;
        try {
            task = await recordedTask(node);
        } catch (error) {
            if (error instanceof SyntaxError) throw Boom.badData(`Process ${processRid} has invalid recorded settings`);
            throw error;
        }
        const serviceId = node.service_id || node.topic;
        const taskId = task?.id;
        const model = task?.model;
        const modelId = typeof model === 'object' && model ? (model as Record<string, unknown>).id : model;
        if (typeof serviceId !== 'string' || typeof taskId !== 'string' || task.secret_ref) {
            throw Boom.badData(`Process ${processRid} does not have portable task settings`);
        }
        steps.push({ serviceId, taskId, params: portableParams(task.params ?? {}), ...(typeof modelId === 'string' ? { modelId } : {}) });
        const successors: Array<{ process_rid: string }> = await db.edgesOf('in', EDGE.DERIVED_FROM, rids, ['process_rid'], 'process_rid IS NOT NULL');
        const next = new Set<string>(successors.map(({ process_rid }) => tryRid(process_rid))
            .filter((rid) => rid !== null).filter((rid) => rid !== processRid));
        if (next.size > 1) throw Boom.badData(`Process ${processRid} has multiple downstream paths`);
        processRid = next.values().next().value ?? null;
    }
    return steps;
}
