// Results coming back from consumers (the /api/nomad/process/* callbacks).
//
// A result message is the job message with `file.type/label/extension` describing the output
// while `file['@rid']` still names the input. It is one of:
//   - an EXIF rotation result (task rotate + role/kind internal_versioning): replaces the original
//   - a thumbnail (role thumbnail, md-thumbnailer, task thumbnail): saved next to the file
//   - a normal output: a new File node (or a reference to an existing file), counted into its batch
// /done finishes jobs without output files, /error records failures.

import Boom from '@hapi/boom';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../../platform/logger.ts';
import type { SseHub } from '../../platform/sse/hub.ts';
import { tryRid } from '../../platform/ids.ts';
import { exists, moveFile, writeJson } from '../../platform/storage/fsutil.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { sourceFileOf, type GraphStore } from '../../shared/graph-store.ts';
import { FILE_TYPE, ROLE, SERVICE, isPdfType } from '../../shared/service-ids.ts';
import { BatchState } from '../batches/batch-state.ts';
import { imageMetadata, setTextSamples, textDescription } from '../files/metadata.ts';
import { isImportedPdf, splitPageLabel, type PdfIntake } from '../files/pdf-intake.ts';
import { usageTime } from '../usage/token-budget.ts';
import type { NodesService } from '../nodes/nodes.ts';
import type { ServiceRegistry } from '../services/registry.ts';
import type { NerService } from '../tags/ner.ts';
import type { TagsService } from '../tags/tags.ts';
import type { ThumbnailService } from '../thumbnails/thumbnails.ts';

const STOPPED = ['paused', 'cancelling', 'cancelled', 'done'];
const SPLITTERS = new Set<string>([SERVICE.PDF_SPLITTER_LEGACY, SERVICE.PDF_SPLITTER]);

function lower(value: unknown): string {
    return String(value || '').toLowerCase();
}

function toProcess(message: any): string {
    const rid = tryRid(message.process?.['@rid']);
    if (!rid) throw Boom.badData('Missing result process');
    return rid;
}

function isInternalVersioning(message: any): boolean {
    return lower(message?.role) === ROLE.INTERNAL_VERSIONING || lower(message?.process?.kind) === 'internal_versioning';
}

function isThumbnail(message: any): boolean {
    const role = lower(message?.role);
    if (role === ROLE.THUMBNAIL || role === ROLE.THUMBNAILS) return true;
    return lower(message?.topic?.id) === SERVICE.THUMBNAILER || lower(message?.service?.id) === SERVICE.THUMBNAILER
        || lower(message?.id) === SERVICE.THUMBNAILER || lower(message?.task?.id) === 'thumbnail';
}

const SET_PREVIEW_COUNT = 4;

/** Whether the thumbnail of the nth file in a batch should refresh the set in the UI. */
export function shouldNotifySetThumbnail(current: number, visible = SET_PREVIEW_COUNT): boolean {
    if (!Number.isFinite(current) || current < 1) return false;
    return current <= visible;
}

function thumbnailFilename(message: any): string {
    const explicit = String(message?.thumb_name || '').trim();
    if (explicit) return path.basename(explicit);
    const label = lower(String(message?.file?.label || '').trim());
    const extension = lower(String(message?.file?.extension || '').trim());
    if ((label === 'preview' || label === 'thumbnail') && extension) return `${label}.${extension === 'jpeg' ? 'jpg' : extension}`;
    return 'preview.jpg';
}

/** An output of the PDF splitter; consumers report every PDF as type `pdf`. */
function isSplitPdfOutput(message: any): boolean {
    if (message?.file?.type !== FILE_TYPE.PDF) return false;
    const service = message?.service?.id || message?.process?.service_id || '';
    const task = message?.task?.id || message?.process?.task || '';
    return SPLITTERS.has(service) && task === 'split';
}

function referenceRid(message: any): string | null {
    const explicit = tryRid(message?.ref_file_rid || message?.ref || message?.reference_rid);
    if (explicit) return explicit;
    return message?.isReference === true ? tryRid(message?.file?.['@rid']) : null;
}

function groupedLabel(message: any): string | null {
    const root = String(message?.root_source_label || message?.root_source?.label || '').trim();
    const ext = lower(String(message?.file?.extension || '').trim());
    if (!root || !ext) return null;
    return root.toLowerCase().endsWith(`.${ext}`) ? root : `${root}.${ext}`;
}

export interface ResultDeps {
    db: ArcadeClient;
    store: GraphStore;
    layout: DataLayout;
    nodes: NodesService;
    batches: BatchState;
    tags: TagsService;
    ner: NerService;
    thumbnails: ThumbnailService;
    registry: ServiceRegistry;
    pdfIntake: PdfIntake;
    sse: SseHub;
    logger: Logger;
    apiUrl: string;
}

export class ResultsService {
    private readonly d: ResultDeps;

    constructor(deps: ResultDeps) {
        this.d = deps;
    }

    private thumbUrl(dir: string): string {
        return this.d.apiUrl + 'api/thumbnails/' + dir;
    }

    /** Resolves `tmp_path` of a disk-mode callback to a file in <data root>/<db>/tmp. */
    resolveTmpFile(payload: any, message: any): string {
        const dataRoot = path.resolve(this.d.layout.dataDir, '..');
        let tmpRoot = path.resolve(dataRoot, 'tmp');
        const source = message?.file?.path;
        if (typeof source === 'string' && source) {
            const parts = source.replace(/\\/g, '/').split('/').filter(Boolean);
            for (let i = 0; i < parts.length - 1; i += 1) {
                if (parts[i] === 'data' && parts[i + 1]) {
                    tmpRoot = path.resolve(dataRoot, parts[i + 1], 'tmp');
                    break;
                }
            }
        }
        const fromPayload = payload?.tmp_file || payload?.tmp_path || payload?.content_file || payload?.content_path || payload?.file_path || payload?.path;
        const fromMessage = message?.tmp_file || message?.tmp_path || message?.content_file || message?.content_path || message?.file_path;
        const candidate = fromPayload || fromMessage;
        if (!candidate) {
            // A reference output shares the bytes of an existing file, so there is nothing in tmp.
            if (referenceRid(message)) return '';
            throw Boom.badData('Missing tmp file reference');
        }
        const name = path.basename(String(typeof candidate === 'object' && candidate?.path ? candidate.path : candidate));
        if (!name || name === '.' || name === '..') throw Boom.badData('Invalid tmp file name');
        const resolved = path.resolve(tmpRoot, name);
        if (resolved !== tmpRoot && !resolved.startsWith(tmpRoot + path.sep)) throw Boom.badData('Invalid tmp file path');
        if (!fs.existsSync(resolved)) throw Boom.notFound('Tmp file not found');
        return resolved;
    }

    /** One result file (multipart /files or disk-mode /tmp). */
    async handleFile(message: any, contentPath: string): Promise<void> {
        if (!contentPath) return this.handleOutput(message, contentPath);
        const isRotate = lower(message?.task?.id) === 'rotate';
        const internalRotate = message?.role === ROLE.EXIF_ROTATE || isInternalVersioning(message);
        if (isRotate && internalRotate) return this.handleRotation(message, contentPath);
        if (isThumbnail(message)) return this.handleThumbnail(message, contentPath);
        if (message.role === ROLE.PDF_INTAKE) return this.handleIntakePage(message, contentPath);
        if (isImportedPdf(message)) return this.handleImportedPdf(message, contentPath);
        return this.handleOutput(message, contentPath);
    }

    async startIntake(message: any): Promise<boolean> {
        return message.role !== ROLE.PDF_INTAKE || this.d.pdfIntake.start(message);
    }

    private async handleImportedPdf(message: any, contentPath: string): Promise<void> {
        const { nodes, store, sse, pdfIntake } = this.d;
        const importProcess = toProcess(message);
        const project = message.file.project_rid || message.project_rid || await store.projectRidOf(importProcess);
        const existingSet = tryRid(message.output_set);
        const set = existingSet ? null : await nodes.createSet(project, { label: message.file.label });
        const destination = existingSet || set['@rid'];
        if (set) sse.send(message.userId, { command: 'add', type: 'set', node: set });
        const key = JSON.stringify([importProcess, message.file['@rid'], message.file_count || message.current_file || 1, message.file.label]);
        const file = await pdfIntake.acceptImported(destination, message.userId, key, contentPath, async () => {
            const staged = await nodes.createProcessFile(importProcess, {
                ...message, set: null, output_set: null,
                file: { ...message.file, project_rid: project, type: FILE_TYPE.PDF, extension: 'pdf' },
            }, '', '', true);
            await moveFile(contentPath, staged.path);
            return staged;
        });
        if (existingSet && file) await this.notifyOutput(message, file, importProcess);
    }

    private async handleIntakePage(message: any, contentPath: string): Promise<void> {
        const { db, store, nodes, registry, thumbnails, pdfIntake } = this.d;
        const sourceRid = tryRid(message.file?.['@rid']);
        const set = tryRid(message.output_set);
        const page = Number(message.file?.page_number);
        const total = Number(message.response?.page_count);
        const invalid = (field: string) => Boom.badData(`Invalid PDF intake page result: ${field}`);
        if (!sourceRid) throw invalid('file.@rid must identify the source PDF');
        if (!set) throw invalid('output_set must identify the destination set');
        if (!Number.isSafeInteger(page) || page < 1) throw invalid('file.page_number must be a positive integer');
        if (!Number.isSafeInteger(total) || total < 1) throw invalid('response.page_count must be a positive integer');
        if (page > total) throw invalid('file.page_number exceeds response.page_count');
        await pdfIntake.inSet(set, async () => {
            const source = await store.getNode(sourceRid);
            if (!source?.pdf_source || source.pdf_split_set !== set) throw Boom.badData('PDF intake source not found in destination set');
            if (source.pdf_split_status === 'done') {
                await fsp.rm(contentPath, { force: true });
                return;
            }
            const previous = await db.first('SELECT FROM File WHERE set = :set AND origin_rid = :source AND page_number = :page AND type = :type', {
                set, source: sourceRid, page, type: FILE_TYPE.PDF,
            });
            const label = splitPageLabel(source.original_filename || source.label, page);
            const file = previous || await nodes.createProcessFile(toProcess(message), {
                ...message, file: { ...message.file, type: FILE_TYPE.PDF, extension: 'pdf', label, page_number: page },
            }, '', '');
            if (file.metadata && await exists(file.path)) {
                await fsp.rm(contentPath, { force: true });
            } else {
                await moveFile(contentPath, file.path);
                const stats = await fsp.stat(file.path);
                file.metadata = { size: Math.round(stats.size / 1024 / 1024 * 100) / 100 };
                await store.setAttribute(file['@rid'], 'metadata', file.metadata);
                if (registry.hasActiveConsumer(SERVICE.POPPLER)) await thumbnails.forSplitPage(file, message);
            }
            const saved = Number((await db.first('SELECT count(*) AS n FROM File WHERE set = :set AND origin_rid = :source AND page_number BETWEEN 1 AND :total AND type = :type AND metadata IS NOT NULL', {
                set, source: sourceRid, total, type: FILE_TYPE.PDF,
            }))?.n || 0);
            if (saved === total) {
                await nodes.updateFileCount(set, 'later');
                await nodes.flushSetManifest(set);
                await pdfIntake.removeBytes(source);
                await store.setAttributes(sourceRid, { pdf_split_status: 'done', pdf_split_pages: total, pdf_split_saved: saved, _file_removed: true });
            } else {
                await store.setAttributes(sourceRid, { pdf_split_status: 'running', pdf_split_pages: total, pdf_split_saved: saved });
            }
            await pdfIntake.refresh(set, message.userId);
            if (saved < total && Number(message.file_count) === Number(message.file_total)) {
                const missing = message.response?.failed_pages?.map((failure: { page: number }) => failure.page).slice(0, 20);
                throw Boom.badData(`Saved ${saved} of ${total} pages${missing?.length ? `; failed pages: ${missing.join(', ')}` : ''}`);
            }
        });
    }

    /** The EXIF-rotated image replaces the original (kept as original.<ext>). */
    private async handleRotation(message: any, contentPath: string): Promise<void> {
        const file = message.file;
        await fsp.rename(file.path, path.join(path.dirname(file.path), 'original.' + file.extension));
        await moveFile(contentPath, file.path);
        const stats = await fsp.stat(file.path);
        const metadata = { size: Math.round(stats.size / 1024 / 1024 * 100) / 100 };
        if (file.type === 'image') Object.assign(metadata, await imageMetadata(file.path, this.d.logger));
        await this.d.store.setAttribute(file['@rid'], 'metadata', metadata);
        await this.d.thumbnails.afterRotate(file, message.userId);
        this.d.sse.send(message.userId, { command: 'update', target: file['@rid'], node: { metadata } });
    }

    private async setPreviewPaths(setRid: string, version: number): Promise<string[]> {
        const rows = await this.d.db.rows('SELECT @rid AS rid, path, type, metadata, page_number FROM File WHERE set = :set ORDER BY label LIMIT 20', { set: setRid });
        const thumbs: string[] = [];
        for (const item of rows) {
            if (item.type !== 'image' && !isPdfType(item.type)) continue;
            if (isPdfType(item.type) && !(await this.pdfHasThumbnail(item))) {
                if (thumbs.length < 4) thumbs.push('__pdf_icon__');
                continue;
            }
            if (!item.path) continue;
            if (thumbs.length >= 4) break;
            thumbs.push(this.thumbUrl(item.path.split('/').slice(0, -1).join('/')) + '/thumbnail.jpg');
        }
        return thumbs.map((e) => (e === '__pdf_icon__' ? e : e.includes('?') ? `${e}&v=${version}` : `${e}?v=${version}`));
    }

    private async pdfHasThumbnail(file: any): Promise<boolean> {
        if (file?.type === FILE_TYPE.ORIGINAL_PDF) return false;
        if (!(Number(file.page_number) > 0)) return false;
        const pages = Number(file?.metadata?.page_count);
        if (Number.isFinite(pages) && pages > 1) return false;
        const rid = tryRid(file.rid || file['@rid']);
        const source = rid ? await sourceFileOf(this.d.db, rid, 'type') : null;
        return Boolean(source?.type) && lower(source.type) !== 'zip';
    }

    private async handleThumbnail(message: any, contentPath: string): Promise<void> {
        const base = path.dirname(message.file.path);
        const name = thumbnailFilename(message);
        const version = Date.now();
        const internal = isInternalVersioning(message);
        await moveFile(contentPath, path.join(base, name));
        const isMain = name.toLowerCase() === 'thumbnail.jpg';
        const isBatch = Boolean(message?.output_set);
        const isLast = isBatch && Number(message?.current_file) === Number(message?.total_files);
        // Single files notify on the final thumbnail. A set card shows four thumbnails (a split PDF
        // set only the first), so a batch notifies for those and at the end. A set the user has
        // open gets every thumbnail as it arrives.
        const visible = message?.file?.type === FILE_TYPE.PDF ? 1 : SET_PREVIEW_COUNT;
        const watched = isBatch && this.d.sse.isWatching(message.userId, tryRid(message.output_set) || '');
        const notifyBatch = isBatch && (isLast || (isMain && (watched || shouldNotifySetThumbnail(Number(message?.current_file), visible))));
        if (!(internal || (!isBatch && isMain) || notifyBatch)) return;
        if (message.output_set && notifyBatch) {
            this.d.sse.send(message.userId, { command: 'update', target: message.output_set, node: { paths: await this.setPreviewPaths(message.output_set, version), count: message.current_file, thumbnail_version: version } });
            return;
        }
        if (message.output_set) return;
        this.d.sse.send(message.userId, { command: 'update', target: message.file['@rid'], node: { image: this.thumbUrl(base), thumb: this.thumbUrl(base), thumbnail_version: version } });
        // Edits and reverts also refresh the preview grid of the file's set.
        if (internal && isMain) {
            const node = await this.d.store.getNode(message.file['@rid']);
            const setRid = tryRid(node?.set);
            if (setRid) this.d.sse.send(message.userId, { command: 'update', target: setRid, node: { paths: await this.setPreviewPaths(setRid, version), thumbnail_version: version } });
        }
    }

    private async handleOutput(message: any, contentPath: string): Promise<void> {
        const { store, nodes, batches, sse } = this.d;
        if (message.output_set) {
            const batchRid = message.set_process || message.process?.['@rid'];
            if (batchRid && STOPPED.includes(lower(BatchState.status(await batches.get(batchRid)) || 'running'))) {
                // A paused or cancelled batch drops results that still arrive.
                return;
            }
        }
        const grouped = String(message?.behaviour || '').toLowerCase() === 'many-to-one' && Boolean(message?.root_source_rid || message?.root_source?.['@rid']);
        if (grouped) {
            const label = groupedLabel(message);
            if (label) message.file.label = label;
        }
        const rootSource = tryRid(message?.root_source_rid || message?.root_source?.['@rid']);
        if (message.output_set && rootSource && Number(message?.current_file || 0) >= Number(message?.total_files || 0)) {
            if (await batches.outputFor(message.process['@rid'], rootSource, message.output_set)) return; // a retry of a finished group
        }
        const splitOutput = isSplitPdfOutput(message);
        const refRid = referenceRid(message);
        const refNode = refRid ? await store.getNode(refRid) : null;
        if (refRid && !refNode) throw Boom.badData(`Reference source file not found: ${refRid}`);
        let info = '';
        if (refRid && typeof refNode?.info === 'string') info = refNode.info;
        else if (contentPath && (message.file.type === 'text' || String(message.file.type).includes('json') || message.file.type === 'csv' || message.file.type === 'page.xml')) info = (await textDescription(contentPath, message.file.type)) || '';
        const processRid = message.process['@rid'];

        let fileNode: any;
        if (message.output_rid && message.output_path) fileNode = await store.getNode(message.output_rid);
        else if (refRid) fileNode = await nodes.createReferenceFile(processRid, message, refRid, '', info);
        else fileNode = await nodes.createProcessFile(processRid, message, '', info);

        if (refRid) {
            fileNode.metadata = refNode?.metadata || null;
        } else {
            await moveFile(contentPath, fileNode.path);
            const stats = await fsp.stat(fileNode.path);
            fileNode.metadata = { size: Math.round(stats.size / 1024 / 1024 * 100) / 100 };
            if (fileNode.type === 'image') Object.assign(fileNode.metadata, await imageMetadata(fileNode.path, this.d.logger));
        }
        if (fileNode.metadata) await store.setAttribute(fileNode['@rid'], 'metadata', fileNode.metadata);
        // The notes of the "Add note" task: editing one tags the file it is about (see FilesService).
        if (!refRid && message.service?.id === SERVICE.TEXT_BASE && message.task?.id === 'create_note') await store.setAttribute(fileNode['@rid'], 'note', true);
        if (!refRid && fileNode.type === 'ner.json') {
            // Needed to browse NER label groups whether or not the task autotags.
            await store.setAttributes(fileNode['@rid'], { service_id: message.service?.id || null, task: message.task?.id || null, model: message.task?.model?.id || null });
            // The labels go to the search index for the Tag Filter (non-fatal; "Reindex desk" restores them).
            await this.d.ner.indexRun({
                nerRid: fileNode['@rid'],
                sourceRid: message.file['@rid'],
                owner: message.userId,
                project: fileNode.project_rid || message.project_rid || message.file?.project_rid || null,
                serviceId: message.service?.id || null,
                task: message.task?.id || null,
                model: message.task?.model?.id || null,
                path: fileNode.path,
            });
        }
        if (!refRid && message.task?.autotag) {
            try {
                await this.d.tags.autotag(fileNode.path, message.file['@rid'], message);
            } catch (error) {
                this.d.logger.warn('autotag failed (non-fatal)', { error: (error as Error).message });
            }
        }
        if (rootSource) {
            const patch: Record<string, unknown> = { root_source_rid: rootSource };
            const rootLabel = message?.root_source_label || message?.root_source?.label;
            if (rootLabel) patch.root_source_label = rootLabel;
            if (Number.isFinite(Number(message?.group_size))) patch.group_size = Number(message.group_size);
            await store.setAttributes(fileNode['@rid'], patch);
        }
        if (Number.isFinite(Number(message?.file?.page_number))) await store.setAttribute(fileNode['@rid'], 'page_number', Number(message.file.page_number));
        if (message.file.forward) await store.setAttribute(fileNode['@rid'], 'forward', message.file.forward);
        if (message.response) {
            if (message.response.time) await store.setAttribute(processRid, 'time', message.response.time);
            if (message.response.url) await store.setAttribute(processRid, 'url', message.response.url);
        }
        if (!refRid && message.file.type === 'image' && this.d.registry.hasActiveConsumer(SERVICE.THUMBNAILER)) {
            // Images extracted from a ZIP get the same EXIF fix as uploads (rotation, then thumbnail).
            const exifRotate = message.service?.id === SERVICE.ZIP ? fileNode.metadata?.rotate : undefined;
            if (exifRotate) await this.d.thumbnails.forUpload(fileNode, message.userId, exifRotate);
            else await this.d.thumbnails.forOutputImage(fileNode, message);
        }
        if (!refRid && splitOutput) {
            await this.reportFailedPages(message, processRid);
            if (this.d.registry.hasActiveConsumer(SERVICE.POPPLER)) await this.d.thumbnails.forSplitPage(fileNode, message);
            if (Number(message?.file_count || 0) >= Number(message?.file_total || 0)) await this.finishSplit(message);
        }
        if (message.userId) await this.notifyOutput(message, fileNode, processRid);
    }

    /**
     * Pages the splitter could not write come with every page of the split (response.failed_pages,
     * [{page, error}]); they are recorded once on the import process and shown in its info.
     */
    private async reportFailedPages(message: any, processRid: string): Promise<void> {
        const failed = Array.isArray(message?.response?.failed_pages) ? message.response.failed_pages : [];
        if (!failed.length || !processRid) return;
        const node = await this.d.store.getNode(processRid);
        if (Array.isArray(node?.failed_pages) && node.failed_pages.length) return;
        const total = Number(message.response.page_count || 0);
        const pages = failed.map((f: any) => Number(f?.page)).filter(Number.isFinite);
        const shown = pages.slice(0, 20).join(', ') + (pages.length > 20 ? ', …' : '');
        const reason = String(failed[0]?.error || '').slice(0, 200);
        const info = `${pages.length}${total ? ` of ${total}` : ''} pages could not be split and are missing: ${shown}${reason ? ` (${reason})` : ''}`;
        await this.d.store.setAttributes(processRid, { failed_pages: failed.slice(0, 1000), info });
        if (message.userId) this.d.sse.send(message.userId, { command: 'update', target: processRid, node: { info, failed_pages: failed.length } });
    }

    private batchSummary(batch: any, fallbackProcessed: number, fallbackTotal: number, grouped: boolean, finished: boolean): any {
        if (!batch) return undefined;
        const status = batch.status || batch.state || (finished ? 'done' : 'running');
        return {
            status,
            state: status,
            processed_files: batch.processed_files || fallbackProcessed,
            failed_files: batch.failed_files || 0,
            total_files: batch.total_files || fallbackTotal,
            avg_sec_per_file: batch.avg_sec_per_file || 0,
            eta_sec: grouped ? null : (batch.eta_sec ?? (finished ? 0 : null)),
        };
    }

    private async notifyOutput(message: any, fileNode: any, processRid: string): Promise<void> {
        const { store, nodes, batches, sse } = this.d;
        if (!message.output_set) {
            await store.setAttribute(processRid, 'status', 'finished');
            sse.send(message.userId, { command: 'add', type: message.file.type, input: processRid, node: fileNode, process: { '@rid': processRid, status: 'finished' } });
            return;
        }
        const count = await nodes.updateFileCount(message.output_set, 'later');
        const total = message.batch_total_files || message.total_files;
        const batchRid = message.set_process || message.process['@rid'];
        const outputTotal = Number(message.file_total || 0);
        const outputIndex = Number(message.file_count || 0);
        // In a batch, a job with several outputs advances it once, on its last output. A single-file
        // run counts its outputs (total_files is their number), so every output advances it.
        const advance = !message.set_process || !(outputTotal > 1) || outputIndex >= outputTotal;
        let batch = await batches.get(batchRid);
        if (STOPPED.includes(BatchState.status(batch) || 'running')) return;
        if (advance) batch = await batches.incrementProcessed(batchRid, message?.response?.time, total);
        const processed = batch?.processed_files ?? message.current_file;
        const batchTotal = batch?.total_files ?? total;
        const finished = BatchState.status(batch) === 'done' || (batchTotal && processed >= batchTotal);
        const grouped = message.behaviour === 'many-to-one' || Number(message.batch_total_files || 0) > Number(message.total_files || 0);
        if (finished) {
            await nodes.flushSetManifest(message.output_set);
            const textSamples = await setTextSamples(this.d.db, message.output_set);
            sse.send(message.userId, {
                command: 'process_finished',
                process: { '@rid': batchRid, status: 'done' },
                set: { '@rid': message.output_set, status: 'finished', count, text_samples: textSamples },
                batch: this.batchSummary(batch, processed, batchTotal, grouped, true),
                current_file: processed,
            });
        } else if (advance && (processed % 10 === 0 || processed === 1 || Number(batchTotal) <= 50)) {
            sse.send(message.userId, {
                command: 'process_update',
                process: { '@rid': batchRid, status: 'running' },
                set: { '@rid': message.output_set, status: 'running', count },
                batch: this.batchSummary(batch, processed, batchTotal, grouped, false),
                current_file: processed,
                total_files: batchTotal,
            });
        }
    }

    /** /done: a job finished without (more) output files. */
    async handleDone(message: any): Promise<void> {
        if (message.role === ROLE.PDF_INTAKE) throw Boom.badData('PDF splitter returned no pages');
        const { batches, store, sse } = this.d;
        const target = message?.process?.['@rid'] || message?.file?.['@rid'];
        if (!target) {
            this.d.logger.error('Target not found', { message });
            return;
        }
        if (message?.file?.metadata) sse.send(message.userId, { command: 'update', target, node: { metadata: message.file.metadata } });
        if (message?.output_set) {
            sse.send(message.userId, { command: 'process_finished', process: { ...message.process, status: 'done' }, metadata: message.file?.metadata, paths: message.paths });
        }
        if (!message?.set_process) return;
        const batchRid = tryRid(message.set_process);
        if (!batchRid) return;
        // A grouped many-to-one run has total_files/current_file per group; the batch counts all files.
        const total = Number(message?.batch_total_files || message?.total_files || 0);
        const current = Number(message?.batch_current_file || message?.current_file || 0);
        let batch = null;
        if (total > 0 && current > 0) batch = await batches.incrementProcessed(batchRid, Number(message?.response?.time || 0), total);
        if (message?.summary) {
            const node = await batches.get(batchRid);
            if (node) await store.setAttribute(node['@rid'], 'summary', message.summary);
        }
        if (BatchState.status(batch) === 'done' || (total > 0 && current >= total)) {
            if (message.output_set) await this.d.nodes.flushSetManifest(message.output_set);
            sse.send(message.userId, { command: 'process_finished', process: { ...(message.process || {}), '@rid': batchRid, status: 'done' }, summary: message.summary || null });
        }
    }

    /** /error: a job failed. Thumbnails and internal re-versioning fail silently. */
    async handleError(error: any, message: any): Promise<void> {
        const { logger, batches, nodes, sse, db } = this.d;
        const role = lower(message?.role);
        if (role === ROLE.PDF_INTAKE) {
            const set = tryRid(message.output_set);
            const source = tryRid(message.file?.['@rid']);
            if (!set || !source) throw Boom.badData('Missing PDF intake error context');
            let detail = error?.details;
            if (typeof error?.details === 'string') {
                try { detail = JSON.parse(error.details); } catch { detail = { message: error.details }; }
            }
            const reason = [detail?.detail, detail?.message, error?.message, error?.error?.message, error?.error, error]
                .find((value): value is string => typeof value === 'string' && value.trim().length > 0) || 'Split failed';
            logger.error('PDF intake failed', { source, set, reason });
            await this.d.pdfIntake.inSet(set, async () => {
                const file = await this.d.store.getNode(source);
                if (file && file.pdf_split_status !== 'done') await this.d.pdfIntake.fail(file, set, message.userId, reason);
            });
            return;
        }
        const thumbnailFailure = role === ROLE.THUMBNAIL || role === ROLE.THUMBNAILS || message?.task?.id === 'thumbnail'
            || message?.topic?.id === SERVICE.THUMBNAILER || message?.service?.id === SERVICE.THUMBNAILER;
        const marker = lower(message?.process?.kind || (typeof message?.process === 'string' ? message.process : ''));
        const internalFailure = role === ROLE.INTERNAL_VERSIONING || role === ROLE.EXIF_ROTATE || marker === 'internal_versioning';
        if (thumbnailFailure || internalFailure) {
            logger.warn(`${thumbnailFailure ? 'Thumbnail' : 'Internal versioning'} processing failed (non-fatal)`, { error, file: message?.file?.['@rid'], service: message?.service?.id, task: message?.task?.id });
            return;
        }
        logger.error('Error processing files', { error, message });
        let target = tryRid(message?.process?.['@rid']) || tryRid(message?.target);
        if (message.output_set) {
            const setProcess = await batches.processOfSet(message.output_set);
            if (setProcess) {
                target = setProcess['@rid'];
                await batches.incrementFailed(setProcess['@rid']);
            }
        } else if (message.set_process) {
            await batches.incrementFailed(message.set_process);
        }
        if (!target) return;
        const current = await db.first(`SELECT error_count FROM ${target}`).catch(() => null);
        const errorCount = Number(current?.error_count || 0) + 1;
        await db.sql(`UPDATE ${target} SET node_error = 'error', timestamp = :timestamp, error_count = :count`, { timestamp: new Date().toISOString(), count: errorCount });
        sse.send(message.userId, { command: 'update', target, error: 'errors: ' + errorCount });
        if (!message.process?.['@rid'] || !message.file) return;
        const node = await nodes.createErrorNode(error, message);
        await writeJson(path.dirname(node.path), 'error.json', {
            info: 'Something went wrong with the file processing.',
            timestamp: new Date().toISOString(),
            file: message.file,
            task: message.task,
            message,
            error,
        });
        if (!message.output_set) {
            sse.send(message.userId, { command: 'add', input: message.process['@rid'], type: 'error', process: { '@rid': message.process['@rid'], status: 'finished' }, node });
        }
    }

    /**
     * The split of one original PDF is complete: unless the user kept it (task param
     * `delete_original`, on by default), the file is removed from disk. The node stays as
     * provenance, marked `_file_removed`.
     */
    private async finishSplit(message: any): Promise<void> {
        const keep = [false, 'false'].includes(message?.task?.params?.delete_original);
        const sourceRid = tryRid(message?.file?.['@rid']);
        const failedPages = message?.response?.failed_pages;
        if (keep || !sourceRid || (Array.isArray(failedPages) && failedPages.length)) return;
        const original = await this.d.store.getNode(sourceRid);
        if (!original?.path) throw new Error(`Split source ${sourceRid} has no file path`);
        await fsp.rm(original.path, { force: true });
        await this.d.store.setAttribute(sourceRid, '_file_removed', true);
        if (message.userId) this.d.sse.send(message.userId, { command: 'update', target: sourceRid, node: { _file_removed: true } });
    }

    /**
     * /metadata: AI usage figures. Always stored as a Usage row (token limits sum them); the
     * `response` file is kept next to the process's files when it has a directory (single-file
     * runs; batch jobs carry only the SetProcess rid, and before this every batch job's usage was
     * lost on the missing path).
     */
    async handleMetadata(message: any, contentPath: string): Promise<void> {
        const usage = JSON.parse(await fsp.readFile(contentPath, 'utf8'));
        if (message?.file?.type !== 'response') return;
        if (message.process?.path && message.file.label) {
            const target = path.join(message.process.path, message.file.label);
            if (!(await exists(target))) await moveFile(contentPath, target);
        }
        const meta = usage?.metadata || {};
        const tokens = meta.tokens || {};
        await this.d.db.sql('INSERT INTO Usage CONTENT :content', {
            content: {
                user: message.userId || 'unknown',
                process: message.process?.['@rid'] || 'unknown',
                in: tokens.in?.count || 0,
                out: tokens.out?.count || 0,
                model: meta.model || 'unknown',
                service: message.service?.id || 'unknown',
                in_modality: tokens.in?.modality || 'UNKNOWN',
                out_modality: tokens.out?.modality || 'UNKNOWN',
                total: tokens.total || 0,
                service_group: message.task?.token_budget?.service_group || null,
                time: usageTime(),
            },
        });
    }
}
