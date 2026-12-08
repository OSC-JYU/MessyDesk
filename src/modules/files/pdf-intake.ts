import Boom from '@hapi/boom';
import path from 'node:path';
import fsp from 'node:fs/promises';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { isUuid, toRid, tryRid } from '../../platform/ids.ts';
import type { SseHub } from '../../platform/sse/hub.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import { exists } from '../../platform/storage/fsutil.ts';
import type { GraphStore } from '../../shared/graph-store.ts';
import { ROLE, SERVICE, isPdfType } from '../../shared/service-ids.ts';
import type { Publisher } from '../queue/publisher.ts';
import type { ServiceRegistry } from '../services/registry.ts';
import type { NodesService } from '../nodes/nodes.ts';

export function isImportedPdf(message: any): boolean {
    const service = message.service?.id || message.process?.service_id;
    const imported = message.import_files === true || message.file?.['@type'] === 'Source'
        || (service === SERVICE.ZIP && message.task?.id === 'unzip');
    return imported && (isPdfType(message.file?.type) || String(message.file?.extension).toLowerCase() === 'pdf');
}

export function splitPageLabel(original: string, page: number): string {
    return `${path.parse(original).name}..${String(page).padStart(3, '0')}.pdf`;
}

interface IntakeDeps {
    db: ArcadeClient; store: GraphStore; publisher: Publisher; registry: ServiceRegistry; sse: SseHub; nodes: NodesService;
    layout: DataLayout;
}

const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export class PdfIntake {
    private readonly pending = new Map<string, Promise<unknown>>();
    private readonly d: IntakeDeps;

    constructor(deps: IntakeDeps) {
        this.d = deps;
    }

    /** Serializes mutations of split state for a set, including callbacks for concurrent imports. */
    async inSet<T>(set: string, work: () => Promise<T>): Promise<T> {
        const previous = this.pending.get(set);
        const current = previous ? previous.then(work, work) : work();
        this.pending.set(set, current);
        try {
            return await current;
        } finally {
            if (this.pending.get(set) === current) this.pending.delete(set);
        }
    }

    async enqueue(file: any, set: string, user: string): Promise<void> {
        await this.inSet(set, () => this.enqueueLocked(file, set, user));
    }

    async acceptImported(set: string, user: string, key: string, contentPath: string, createSource: () => Promise<any>): Promise<any | null> {
        return this.inSet(set, async () => {
            const previous = await this.d.db.first('SELECT FROM File WHERE pdf_split_set = :set AND pdf_import_key = :key', { set, key });
            if (previous) {
                await fsp.rm(contentPath, { force: true });
                return null;
            }
            const file = await createSource();
            await this.d.store.setAttribute(file['@rid'], 'pdf_import_key', key);
            await this.enqueueLocked(file, set, user);
            return file;
        });
    }

    private async enqueueLocked(file: any, set: string, user: string): Promise<void> {
        const service = this.d.registry.get(SERVICE.PDF_SPLITTER) || { id: SERVICE.PDF_SPLITTER, name: 'PyPDF' };
        const task = { id: 'split', name: 'Split PDFs' };
        await this.d.store.setAttributes(file['@rid'], { pdf_split_status: 'waiting', pdf_split_set: set, pdf_split_user: user, pdf_split_error: null });
        try {
            const processRid = file.pdf_split_process || (await this.d.nodes.createProcess({ service, task, file }))['@rid'];
            const process = { '@rid': processRid, service_id: SERVICE.PDF_SPLITTER, task: 'split' };
            await this.d.store.setAttribute(file['@rid'], 'pdf_split_process', processRid);
            await this.d.publisher.publish(service.id, {
                service, task, process, file: { ...file, path: this.stagedPath(file) }, userId: user,
                output_set: set, role: ROLE.PDF_INTAKE,
            }, { strict: true });
        } catch (error) {
            await this.fail(file, set, user, (error as Error).message);
            throw error;
        }
        await this.refresh(set, user);
    }

    async start(message: any): Promise<boolean> {
        const set = toRid(message.output_set);
        return this.inSet(set, async () => {
            const source = await this.d.store.getNode(toRid(message.file['@rid']));
            if (!source?.pdf_source || source._deleting || source.pdf_split_set !== set || source.pdf_split_status === 'done') return false;
            if (source.pdf_split_status !== 'running') {
                await this.d.store.setAttribute(source['@rid'], 'pdf_split_status', 'running');
                await this.refresh(set, message.userId);
            }
            return true;
        });
    }

    async retry(set: string, user: string): Promise<{ queued: number }> {
        return this.inSet(set, async () => {
            const sources = await this.d.db.rows(
                "SELECT FROM File WHERE pdf_split_set = :set AND pdf_source = true AND pdf_split_status = 'failed' AND _file_removed IS NULL AND pdf_split_failed_at > :cutoff",
                { set, cutoff: new Date(Date.now() - RETRY_WINDOW_MS).toISOString() },
            );
            let queued = 0;
            for (const source of sources) {
                if (!(await exists(this.stagedPath(source)))) continue;
                await this.enqueueLocked(source, set, user);
                queued += 1;
            }
            if (!queued) throw Boom.conflict('No staged PDFs remain to retry. Upload the original again.');
            return { queued };
        });
    }

    async expireFailed(log: (message: string) => void): Promise<void> {
        const cutoff = new Date(Date.now() - RETRY_WINDOW_MS).toISOString();
        const sources = await this.d.db.rows(
            "SELECT FROM File WHERE pdf_source = true AND pdf_split_status = 'failed' AND _file_removed IS NULL AND pdf_split_failed_at <= :cutoff",
            { cutoff },
        );
        for (const source of sources) {
            try {
                const set = toRid(source.pdf_split_set);
                await this.inSet(set, async () => {
                    const current = await this.d.store.getNode(source['@rid']);
                    if (current?.pdf_split_status !== 'failed' || current._file_removed || current.pdf_split_failed_at > cutoff) return;
                    await this.removeBytes(current);
                    await this.d.store.setAttributes(current['@rid'], {
                        _file_removed: true, pdf_split_status: 'expired', pdf_split_error: 'Original expired after a failed split. Upload it again.',
                    });
                    if (await this.d.store.getNode(set)) await this.refresh(set, current.pdf_split_user);
                });
            } catch (error) {
                log(`Could not expire staged PDF ${source['@rid']}: ${(error as Error).message}`);
            }
        }
    }

    async fail(file: any, set: string, user: string, reason: string): Promise<void> {
        await this.d.store.setAttributes(toRid(file['@rid']), {
            pdf_split_status: 'failed', pdf_split_error: reason.slice(0, 500), pdf_split_failed_at: new Date().toISOString(),
        });
        await this.refresh(set, user);
    }

    async refresh(set: string, user: string): Promise<void> {
        const sources = await this.d.db.rows(
            'SELECT label, pdf_split_status, pdf_split_error, pdf_split_pages, pdf_split_saved FROM File WHERE pdf_split_set = :set AND pdf_source = true',
            { set },
        );
        if (!sources.length) return;
        const running = sources.some((source) => source.pdf_split_status === 'running');
        const waiting = sources.some((source) => source.pdf_split_status === 'waiting');
        const errors = sources.filter((source) => ['failed', 'expired'].includes(source.pdf_split_status));
        const total = sources.every((source) => Number(source.pdf_split_pages) > 0)
            ? sources.reduce((sum, source) => sum + Number(source.pdf_split_pages), 0) : 0;
        const saved = sources.reduce((sum, source) => sum + Number(source.pdf_split_saved || 0), 0);
        const pdf_split = {
            status: running ? 'running' : waiting ? 'waiting' : errors.length ? 'failed' : 'done',
            total, saved,
            errors: errors.map((source) => `${source.label}: ${source.pdf_split_error}`),
            retryable: errors.some((source) => source.pdf_split_status === 'failed'),
        };
        const count = Number((await this.d.db.first('SELECT count(*) AS n FROM File WHERE set = :set', { set }))?.n || 0);
        await this.d.store.setAttributes(set, { pdf_split, count });
        this.d.sse.send(user, {
            command: running || waiting ? 'process_update' : 'process_finished',
            set: { '@rid': set, pdf_split, count },
        });
    }

    private stagedPath(source: any): string {
        const project = tryRid(source.project_rid);
        if (!project || !isUuid(source.uuid)) throw new Error(`PDF source ${source['@rid']} has no staging identity`);
        return this.d.layout.pdfIntakePath(project, source.uuid);
    }

    async removeBytes(source: any): Promise<void> {
        await fsp.rm(this.stagedPath(source), { force: true });
    }
}
