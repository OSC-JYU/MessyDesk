import Boom from '@hapi/boom';
import type { Request, ServerRoute } from '@hapi/hapi';
import { currentUser, type UserRecord } from '../../platform/http/auth.ts';
import { tryRid } from '../../platform/ids.ts';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import type { AccessService } from '../access/access.ts';
import type { ProcessingService } from '../processing/processing.ts';
import { GROUP_ID } from '../service-groups/service-groups.ts';
import { convertPipeline, pipelineView, type PipelineDefinition, type PipelineDefinitions } from './definitions.ts';
import type { PipelineRun, PipelineRuns } from './runs.ts';

function body(request: Request): Record<string, unknown> {
    if (!request.payload || typeof request.payload !== 'object' || Array.isArray(request.payload)) throw Boom.badRequest('Expected an object');
    return request.payload as Record<string, unknown>;
}

function rid(value: unknown, label: string): string {
    const parsed = tryRid(value);
    if (!parsed) throw Boom.badRequest(`${label} must be a record ID`);
    return parsed;
}

function nameOf(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 120) throw Boom.badRequest('Pipeline name must be 1–120 characters');
    return value.trim();
}

function list(value: unknown, valid: (entry: string) => boolean): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 200 || !value.every((item) => typeof item === 'string' && valid(item))) {
        throw Boom.badRequest('Invalid pipeline assignment');
    }
    return [...new Set<string>(value)];
}

function audienceOf(value: unknown): PipelineDefinition['audience'] {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) throw Boom.badRequest('Audience must contain group and user lists');
    const { groups, users } = value as Record<string, unknown>;
    return { groups: list(groups, (id) => GROUP_ID.test(id)), users: list(users, (id) => Boolean(id.trim()) && id.length <= 254) };
}

function runView(run: PipelineRun) {
    const { steps, ...state } = run;
    return { ...state, steps: steps.map(({ serviceId, taskId }) => ({ serviceId, taskId })) };
}

interface RouteDeps {
    definitions: PipelineDefinitions;
    runs: PipelineRuns;
    access: Pick<AccessService, 'requireOwned' | 'isProjectOwner'>;
    db: Pick<ArcadeClient, 'rows' | 'edgesOf'>;
    processing: Pick<ProcessingService, 'validatePipelineSteps' | 'validatePipelineInputs'>;
}

export function pipelineRoutes({ definitions, runs, access, db, processing }: RouteDeps): ServerRoute[] {
    async function requireProject(project: string, user: UserRecord): Promise<void> {
        if (!await access.isProjectOwner(project, user.rid)) throw Boom.notFound('Project not found');
    }

    async function requireRun(id: string, user: UserRecord): Promise<PipelineRun> {
        const run = runs.get(id);
        if (!run || run.userRid !== user.rid) throw Boom.notFound('Pipeline run not found');
        await requireProject(run.projectRid, user);
        return run;
    }

    async function preview(first: unknown, user: UserRecord) {
        const steps = await convertPipeline(db, access, rid(first, 'Process'), user.rid);
        processing.validatePipelineSteps(steps, user);
        return steps;
    }

    return [
        {
            method: 'GET', path: '/api/pipelines',
            handler: (request) => {
                const user = currentUser(request);
                return definitions.list(user).map((definition) => pipelineView(definition, user));
            },
        },
        {
            method: 'POST', path: '/api/pipelines/preview',
            handler: async (request) => ({ steps: await preview(body(request).process, currentUser(request)) }),
        },
        {
            method: 'POST', path: '/api/pipelines',
            handler: async (request, h) => {
                const user = currentUser(request);
                const payload = body(request);
                const name = nameOf(payload.name);
                const audience = audienceOf(payload.audience);
                if (audience && user.access !== 'admin') throw Boom.forbidden('Only admins can assign shared pipelines');
                const steps = await preview(payload.process, user);
                return h.response(pipelineView(definitions.save(user, name, steps, audience), user)).code(201);
            },
        },
        {
            method: 'PUT', path: '/api/pipelines/{id}',
            handler: async (request) => {
                const user = currentUser(request);
                const current = definitions.require(request.params.id, user, true);
                const payload = body(request);
                const name = payload.name === undefined ? current.name : nameOf(payload.name);
                const audience = payload.audience === undefined ? current.audience : audienceOf(payload.audience);
                const steps = payload.process === undefined ? current.steps : await preview(payload.process, user);
                return pipelineView(definitions.save(user, name, steps, audience, current.id), user);
            },
        },
        {
            method: 'POST', path: '/api/pipelines/{id}/runs',
            handler: async (request, h) => {
                const user = currentUser(request);
                const definition = definitions.require(request.params.id, user);
                const payload = body(request);
                const projectRid = rid(payload.project, 'Project');
                await requireProject(projectRid, user);
                if (!Array.isArray(payload.inputs) || !payload.inputs.length || payload.inputs.length > 10000) {
                    throw Boom.badRequest('Provide between 1 and 10000 input file IDs');
                }
                const sourceRids = [...new Set(payload.inputs.map((input) => rid(input, 'Input')))];
                processing.validatePipelineSteps(definition.steps, user);
                await processing.validatePipelineInputs(definition.steps[0], sourceRids, projectRid, user, true);
                const run = runs.start({ definitionId: definition.id, projectRid, userRid: user.rid, sourceRids, steps: definition.steps });
                return h.response(runView(run)).code(201);
            },
        },
        {
            method: 'GET', path: '/api/projects/{project}/pipeline-runs',
            handler: async (request) => {
                const user = currentUser(request);
                const project = rid(request.params.project, 'Project');
                await requireProject(project, user);
                return runs.listFor(project, user.rid).map(runView);
            },
        },
        {
            method: 'GET', path: '/api/pipeline-runs/{id}',
            handler: async (request) => runView(await requireRun(request.params.id, currentUser(request))),
        },
        {
            method: 'POST', path: '/api/pipeline-runs/{id}/cancel',
            handler: async (request) => {
                const run = await requireRun(request.params.id, currentUser(request));
                if (!runs.cancel(run.id)) throw Boom.conflict('Pipeline run cannot be cancelled in its current state');
                return runView(runs.get(run.id) ?? run);
            },
        },
        {
            method: 'POST', path: '/api/pipeline-runs/{id}/resume',
            handler: async (request) => {
                const user = currentUser(request);
                const run = await requireRun(request.params.id, user);
                const resumed = await runs.resume(run.id, user.rid, async (current) => {
                    definitions.require(current.definitionId, user);
                    processing.validatePipelineSteps(current.steps, user);
                    await processing.validatePipelineInputs(current.steps[current.stepIndex], current.inputRids, current.projectRid, user);
                    const remaining = current.sourceRids.slice(current.inputIndex + 1);
                    if (remaining.length) await processing.validatePipelineInputs(current.steps[0], remaining, current.projectRid, user, true);
                });
                if (!resumed) throw Boom.conflict('Pipeline run cannot be resumed in its current state');
                return runView(runs.get(run.id) ?? run);
            },
        },
    ];
}
