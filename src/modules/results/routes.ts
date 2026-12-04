import Boom from '@hapi/boom';
import type { Request, ServerRoute } from '@hapi/hapi';
import fsp from 'node:fs/promises';
import type { Deps } from '../../app/deps.ts';
import { SEMANTIC_ROLE } from '../semantic/semantic.ts';
import type { JobQueue, PipelineOutputClaim } from '../queue/queue.ts';

const SERVICE_ONLY = { strategy: 'service' };

/** The `message` part: a temp file (multipart output 'file'), a JSON string or an object. */
async function parseMessage(part: any): Promise<any> {
    if (!part) return {};
    if (part.path) return JSON.parse(await fsp.readFile(part.path, 'utf8'));
    if (typeof part === 'string') return JSON.parse(part);
    return part;
}

function outputClaim(request: Request, processRid: string): PipelineOutputClaim | null {
    const { headers } = request;
    const job = headers['x-md-pipeline-job'];
    const adapterId = headers['x-md-pipeline-adapter'];
    const attempt = headers['x-md-pipeline-attempt'];
    const index = headers['x-md-pipeline-output'];
    if ([job, adapterId, attempt, index].every((part) => part === undefined)) return null;
    const [jobId, leaseAttempt, outputIndex] = [job, attempt, index].map((part) =>
        typeof part === 'string' && /^[1-9]\d*$/.test(part) ? Number(part) : NaN);
    if (!processRid || typeof adapterId !== 'string' || !adapterId || ![jobId, leaseAttempt, outputIndex].every(Number.isSafeInteger)) {
        throw Boom.badRequest('Incomplete pipeline result identity');
    }
    return { jobId, adapterId, leaseAttempt, processRid, outputIndex };
}

interface ResultRouteDeps {
    results: Pick<Deps['results'], 'handleFile' | 'resolveTmpFile' | 'handleDone' | 'handleError' | 'handleMetadata'>;
    semantic: Pick<Deps['semantic'], 'deliver' | 'fail'>;
    logger: Pick<Deps['logger'], 'error' | 'warn'>;
    queue: JobQueue;
}

export function resultRoutes({ results, semantic, logger, queue }: ResultRouteDeps): ServerRoute[] {
    const filePayload = (maxBytes: number) => ({ maxBytes, output: 'file' as const, parse: true, multipart: { output: 'file' as const } });
    const saveOutput = async (request: Request, message: any, resolvePath: () => string) => {
        const processRid = typeof message?.process?.['@rid'] === 'string' ? message.process['@rid'] : '';
        const claim = outputClaim(request, processRid);
        if (!claim) {
            if (processRid && queue.usesPipelineResults(processRid)) throw Boom.badRequest('Missing pipeline result identity');
            try {
                await results.handleFile(message, resolvePath());
            } catch (error) {
                throw Boom.badData((error as Error).message);
            }
            return;
        }
        const reservation = queue.reservePipelineOutput(claim);
        if (reservation === 'duplicate') return;
        if (reservation === 'pending') throw Boom.conflict('Pipeline output is already being saved');
        if (reservation === 'stale') throw Boom.notFound('Pipeline job lease does not own this output');
        const fileRid = await results.handleFile(message, resolvePath(), true);
        if (!fileRid || !queue.commitPipelineOutput(claim, fileRid)) throw Boom.conflict('Pipeline output did not commit under its job lease');
    };
    return [
        {
            method: 'POST',
            path: '/api/nomad/process/files',
            options: { auth: SERVICE_ONLY, payload: filePayload(500000000) },
            handler: async (request) => {
                const payload = (request.payload || {}) as any;
                try {
                    const message = await parseMessage(payload.message);
                    if (!payload.message || !payload.content?.path) throw Boom.badData('File processing failed');
                    await saveOutput(request, message, () => payload.content.path);
                } catch (error) {
                    logger.error('Result file failed', { error: (error as Error).message, stack: (error as Error).stack });
                    if (Boom.isBoom(error)) throw error;
                    throw Boom.badData((error as Error).message);
                }
                return { success: true, message: 'Files processed successfully' };
            },
        },
        {
            method: 'POST',
            path: '/api/nomad/process/files/tmp',
            options: { auth: SERVICE_ONLY, payload: { maxBytes: 10485760, output: 'data', parse: true } },
            handler: async (request) => {
                const payload = (request.payload || {}) as any;
                try {
                    const message = await parseMessage(payload.message);
                    await saveOutput(request, message, () => results.resolveTmpFile(payload, message));
                } catch (error) {
                    logger.error('Result tmp file failed', { error: (error as Error).message });
                    if (Boom.isBoom(error)) throw error;
                    throw Boom.badData((error as Error).message);
                }
                return { success: true, message: 'Files processed successfully' };
            },
        },
        {
            method: 'POST',
            path: '/api/nomad/process/files/done',
            options: { auth: SERVICE_ONLY },
            handler: async (request) => {
                const payload = request.payload as any;
                if (payload?.role === SEMANTIC_ROLE) await semantic.deliver(payload);
                else if (payload) await results.handleDone(payload);
                return [];
            },
        },
        {
            method: 'POST',
            path: '/api/nomad/process/files/error',
            options: { auth: SERVICE_ONLY },
            handler: async (request) => {
                const payload = (request.payload || {}) as any;
                if (payload.message?.role === SEMANTIC_ROLE) semantic.fail(payload.message, payload.error);
                else if (payload.error && payload.message) await results.handleError(payload.error, payload.message);
                else logger.error('Error processing files', { error: payload });
                return [];
            },
        },
        {
            method: 'POST',
            path: '/api/nomad/process/files/metadata',
            options: { auth: SERVICE_ONLY, payload: filePayload(209715200) },
            handler: async (request) => {
                const payload = (request.payload || {}) as any;
                try {
                    if (payload.message && payload.content?.path) await results.handleMetadata(await parseMessage(payload.message), payload.content.path);
                } catch (error) {
                    logger.warn('Metadata result failed', { error: (error as Error).message });
                }
                return { success: true, message: 'Files processed successfully' };
            },
        },
    ];
}
