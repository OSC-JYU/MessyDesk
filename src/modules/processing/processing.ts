// Starting work: building job messages and dispatching single files, sets and sources to a
// service, plus resuming batches and re-indexing a desk for search.
//
// Behaviours (task, then service, default one-to-one):
//   one-to-one   one input file -> output file(s) next to it
//   one-to-many  one input file -> output files in a new output Set
//   many-to-one  all files of a set -> one output (per root source, see grouping.ts)
// A set run of a one-to-one/one-to-many task is a batch: one job per file under a SetProcess.

import Boom from '@hapi/boom';
import path from 'node:path';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { toRid } from '../../platform/ids.ts';
import type { SseHub } from '../../platform/sse/hub.ts';
import { ensureDir, exists, writeJson } from '../../platform/storage/fsutil.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import { EDGE, type GraphStore } from '../../shared/graph-store.ts';
import { SERVICE } from '../../shared/service-ids.ts';
import type { AccessService } from '../access/access.ts';
import { BatchState } from '../batches/batch-state.ts';
import type { FilesService } from '../files/files.ts';
import type { NodesService } from '../nodes/nodes.ts';
import type { Publisher } from '../queue/publisher.ts';
import type { PipelineDispatchJob } from '../queue/queue.ts';
import type { PipelineRun, PipelineStep } from '../pipelines/runs.ts';
import type { UserRecord } from '../../platform/http/auth.ts';
import { servicesForNode } from '../services/matching.ts';
import { resolveBehaviour, type ServiceRegistry } from '../services/registry.ts';
import type { SolrClient } from '../../platform/solr/solr.ts';
import type { TagFields } from '../tags/tags.ts';
import type { TokenBudget } from '../usage/token-budget.ts';
import type { SecretVault } from '../secrets/vault.ts';
import { manyToOneGroups, sortFiles } from './grouping.ts';
import { isRoiSet, planRoiRun, referencesLocally, roiMode, type RoiImage } from './roi-runs.ts';
import { pageInRange, parsePageRange } from '../../shared/page-range.ts';

const STOPPED_BATCH = ['paused', 'cancelling', 'cancelled'];
// How many references of a ROI run are made between two progress updates.
const REFERENCE_STEP = 100;

export function isSearchOutputTask(service: any, task: any): boolean {
    const def = task?.id ? service?.tasks?.[task.id] : null;
    const flag = task?.search_output ?? def?.search_output;
    if (flag === true) return true;
    const type = String(service?.type || '').toLowerCase();
    const id = String(service?.id || '').toLowerCase();
    return resolveBehaviour(service, task) === 'many-to-one'
        && (type === 'solr' || type === 'faiss' || id.includes('solr') || id.includes('faiss'));
}

/** Long-running tasks (`always_batch`) go to the batch queue even for one file. */
export function queueName(service: any, task: any, topic: string): string {
    const id = task?.task || task?.id;
    return id && service?.tasks?.[id]?.always_batch ? `${topic}_batch` : topic;
}

/**
 * Replaces the model id the UI sent (`task.model` as an id or `{ id }`) with the model's entry in
 * the descriptor, for every service that lists `models`. An unknown id is dropped, except for LLM
 * services (`external_tasks`), which keep what they were sent as before.
 */
export function resolveModel(service: any, task: any): void {
    if (!task?.model) return;
    const modelId = typeof task.model === 'string' ? task.model : task.model.id;
    if (service?.models && modelId && service.models[modelId]) {
        task.model = structuredClone(service.models[modelId]);
        task.model.id = modelId;
    } else if (!service?.external_tasks) {
        delete task.model;
    }
}

/** A prompt run on an LLM service: an `external_tasks` service, and not one of its own tasks. */
export function isPromptTask(service: any, task: any): boolean {
    return Boolean(service?.external_tasks) && !service?.tasks?.[task?.id];
}

/**
 * A prompt run's params: the user's values (temperature, max output tokens) with the prompt's
 * own `system_params` (prompt text, output type, JSON schema) on top. The old backend replaced the
 * user's values with `system_params`, so they never reached the adapter.
 */
export function promptParams(task: any): Record<string, unknown> {
    return { ...(task?.params || {}), ...(task?.system_params || {}) };
}

/** Params declared `format: "page_range"` (e.g. `pages`) are checked before anything is queued. */
export function checkPageRanges(def: any, task: any): void {
    for (const [name, help] of Object.entries<any>(def?.params_help || {})) {
        if (help?.format !== 'page_range') continue;
        try {
            parsePageRange(task.params?.[name]);
        } catch (error) {
            throw Boom.badRequest((error as Error).message);
        }
    }
}

/**
 * A page range declared `filter: "set_pages"` picks the pages of a set that take part, by their
 * page number in the original PDF. The crunchers work on single pages, so the param is not passed on.
 */
export function filterSetPages(def: any, task: any, files: any[]): any[] {
    let kept = files;
    for (const [name, help] of Object.entries<any>(def?.params_help || {})) {
        if (help?.filter !== 'set_pages') continue;
        const range = parsePageRange(task.params?.[name]);
        if (task.params) delete task.params[name];
        if (!range) continue;
        kept = kept.filter((f) => Number.isFinite(Number(f?.page_number)) && pageInRange(range, Number(f.page_number)));
        if (!kept.length) throw Boom.badRequest('No page of the set is in the page range');
    }
    return kept;
}

export class ProcessingService {
    private readonly db: ArcadeClient;
    private readonly store: GraphStore;
    private readonly layout: DataLayout;
    private readonly access: AccessService;
    private readonly nodes: NodesService;
    private readonly files: FilesService;
    private readonly registry: ServiceRegistry;
    private readonly publisher: Publisher;
    private readonly batches: BatchState;
    private readonly sse: SseHub;
    private readonly solr: SolrClient;
    private readonly budget: TokenBudget | null;
    private readonly secrets: SecretVault | null;
    private readonly apiUrl: string;
    private readonly log: (message: string) => void;
    private readonly dispatching = new Set<Promise<void>>();

    constructor(deps: {
        db: ArcadeClient; store: GraphStore; layout: DataLayout; access: AccessService; nodes: NodesService; files: FilesService;
        registry: ServiceRegistry; publisher: Publisher; batches: BatchState; sse: SseHub; solr: SolrClient; apiUrl: string;
        tokenBudget?: TokenBudget;
        secrets?: SecretVault;
        log?: (message: string) => void;
    }) {
        this.apiUrl = deps.apiUrl;
        this.log = deps.log || (() => {});
        this.db = deps.db;
        this.store = deps.store;
        this.layout = deps.layout;
        this.access = deps.access;
        this.nodes = deps.nodes;
        this.files = deps.files;
        this.registry = deps.registry;
        this.publisher = deps.publisher;
        this.batches = deps.batches;
        this.sse = deps.sse;
        this.solr = deps.solr;
        this.budget = deps.tokenBudget || null;
        this.secrets = deps.secrets || null;
    }

    /**
     * Publishes a batch's jobs after the request has answered. Publishing 10 000 jobs inside the
     * request took over 5 minutes while consumers were busy, past any proxy timeout
     * (perf/results/upload-and-batch.md); the UI follows the batch by SSE anyway. A failure is
     * logged and recorded on the batch node as `dispatch_error`.
     */
    private inBackground(batchRid: string, work: () => Promise<unknown>): void {
        const run: Promise<void> = (async () => {
            try {
                await work();
            } catch (error) {
                const message = (error as Error)?.message || String(error);
                this.log(`Dispatching batch ${batchRid} failed: ${message}`);
                await this.batches.update(batchRid, { dispatch_error: message.slice(0, 500), updated_at: new Date().toISOString() }).catch(() => null);
            }
        })().finally(() => this.dispatching.delete(run));
        this.dispatching.add(run);
    }

    /** Resolves when every background dispatch has finished (tests, shutdown). */
    async idle(): Promise<void> {
        while (this.dispatching.size) await Promise.all([...this.dispatching]);
    }

    private service(topic: string): any {
        const service = this.registry.get(topic);
        if (!service) throw Boom.badRequest(`Service adapter not found for service "${topic}"`);
        return service;
    }

    /**
     * Fills a task from the service descriptor: the name always comes from the descriptor, and
     * system params, description, info and the autotag flag are copied. Prompt runs on LLM
     * services take the task from the request; every task gets the chosen model resolved.
     */
    private prepareTask(service: any, requested: any, singleFile: boolean): any {
        const task = structuredClone(requested || {});
        resolveModel(service, task);
        if (isPromptTask(service, task)) {
            task.params = promptParams(task);
            return task;
        }
        const def = service.tasks?.[task.id];
        if (!def) throw Boom.badRequest('Task not found in service: ' + task.id);
        task.name = def.name;
        checkPageRanges(def, task);
        if (singleFile && def.system_params) task.params = def.system_params;
        if (def.description && !task.description) task.description = def.description;
        if (def.info && !task.info) task.info = def.info;
        // Autotag: a fixed flag (whole-document classification) or a per-run opt-in param.
        if (def.params_help?.autotag) task.autotag = Boolean(task.params?.autotag);
        else if (def.autotag) task.autotag = true;
        return task;
    }

    /** A service with `api_key_source: "user"` runs on the user's own key, which every run must bring. */
    private requireKey(service: any, apiKey: string | null | undefined): void {
        if (service?.api_key_source === 'user' && !apiKey) throw Boom.badRequest('This service needs your own API key');
    }

    /**
     * Puts the user's key in the in-memory vault and returns the ref that goes in the task. The key
     * itself is never part of a payload, a message, a node or a log line (modules/secrets/vault.ts).
     */
    private keepKey(service: any, topic: string, apiKey: string | null | undefined, userRid: string, scope: string): string | null {
        if (service?.api_key_source !== 'user' || !apiKey || !this.secrets) return null;
        const ref = this.secrets.put(apiKey, { userId: userRid, topic });
        this.secrets.bind(ref, scope);
        return ref;
    }

    private async sourceFileOf(fileRid: string, userRid: string): Promise<any | null> {
        const source = await this.store.sourceFileOf(toRid(fileRid), '@rid');
        if (!source?.['@rid']) return null;
        return this.files.metadata(source['@rid'], userRid);
    }

    private pipelineTask(step: PipelineStep, user: Pick<UserRecord, 'service_groups'>) {
        const service = this.service(step.serviceId);
        const def = service.tasks?.[step.taskId];
        const requested = { id: step.taskId, params: step.params, ...(step.modelId ? { model: step.modelId } : {}) };
        this.requireKey(service, null);
        if (!def || service.external_tasks || isSearchOutputTask(service, requested)) {
            throw Boom.badData(`Task ${step.taskId} is not a supported file-producing pipeline step`);
        }
        if (!(service.consumers || []).length || service.category === 'system') throw Boom.badData(`Cruncher ${step.serviceId} is unavailable`);
        for (const groups of [service.service_groups, def.service_groups]) {
            if (groups && !groups.some((group: string) => user.service_groups?.includes(group))) {
                throw Boom.forbidden(`Task ${step.taskId} is not available to this user`);
            }
        }
        const task = this.prepareTask(service, requested, false);
        if (step.modelId && !task.model) throw Boom.badData(`Saved model ${step.modelId} is unavailable`);
        if ([SERVICE.PDF_SPLITTER, SERVICE.PDF_SPLITTER_LEGACY].includes(service.id) && task.id === 'split'
            && ![false, 'false'].includes(task.params?.delete_original)) {
            throw Boom.badData('A pipeline PDF split must keep its source file');
        }
        return { service, def, task, requested, behaviour: resolveBehaviour(service, task) };
    }

    private async pipelineFiles(rids: string[], projectRid: string, userRid: string) {
        const files = [];
        for (const rid of rids) {
            const file = await this.files.metadata(rid, userRid);
            if (file?.['@type'] !== 'File' || file.project_rid !== projectRid || !file.path || file._file_removed || !(await exists(file.path))) {
                throw Boom.badData(`Pipeline input ${rid} is missing or not accessible in this project`);
            }
            files.push(file);
        }
        return files;
    }

    validatePipelineSteps(steps: PipelineStep[], user: Pick<UserRecord, 'service_groups'>): void {
        for (const step of steps) this.pipelineTask(step, user);
    }

    async validatePipelineInputs(step: PipelineStep, rids: string[], projectRid: string, user: Pick<UserRecord, 'rid' | 'service_groups'>, separate = false): Promise<void> {
        const selected = this.pipelineTask(step, user);
        const files = await this.pipelineFiles(rids, projectRid, user.rid);
        if (separate) for (const file of files) this.checkPipelineCompatibility(selected, [file], user);
        else this.checkPipelineCompatibility(selected, files, user);
    }

    private checkPipelineCompatibility({ service, def, task, behaviour }: ReturnType<ProcessingService['pipelineTask']>, files: any[], user: Pick<UserRecord, 'service_groups'>): void {
        const asSet = files.length > 1 || def.set_only || behaviour === 'many-to-one' || behaviour === 'whole-set';
        for (const file of files) {
            const target = asSet ? { '@type': 'Set', extensions: [file.extension], types: [file.type] } : file;
            if (!servicesForNode({ [service.id]: service }, target, undefined, user, []).for_format[0]?.tasks?.[task.id]) {
                throw Boom.badData(`Task ${task.id} is unavailable for pipeline input ${file['@rid']}`);
            }
        }
    }

    async preparePipelineStep(run: PipelineRun): Promise<PipelineDispatchJob[]> {
        const step = run.steps[run.stepIndex];
        if (!step || !run.inputRids.length) throw Boom.badData('Pipeline step or its inputs are missing');
        const user = await this.db.firstByRid('active, service_groups', run.userRid, "@type = 'User'");
        if (!user || user.active === false) throw Boom.forbidden('Pipeline user is no longer active');
        const selected = this.pipelineTask(step, user);
        const { service, def, task, requested, behaviour } = selected;
        const files = await this.pipelineFiles(run.inputRids, run.projectRid, run.userRid);
        this.checkPipelineCompatibility(selected, files, user);
        const asSet = files.length > 1 || def.set_only || behaviour === 'many-to-one' || behaviour === 'whole-set';
        const inputs = filterSetPages(def, task, files);
        if (def.source === 'source_file') {
            for (const file of inputs) {
                const source = await this.sourceFileOf(file['@rid'], run.userRid);
                if (source) file.source = source;
            }
        }
        const grouped = behaviour === 'many-to-one';
        const aggregate = grouped || behaviour === 'whole-set';
        const root = aggregate ? await this.files.metadata(run.sourceRids[run.inputIndex], run.userRid) : null;
        if (aggregate && root?.project_rid !== run.projectRid) throw Boom.badData('Pipeline root input is no longer accessible');
        const process = await this.nodes.createProcess({ service, task, file: inputs[0] }, { runId: run.id, attemptId: run.attemptId });
        await ensureDir(process.path);
        await writeJson(path.dirname(process.path), 'params.json', requested);
        const base = { service, task, process, project_rid: run.projectRid, userId: run.userRid, behaviour };
        if (behaviour === 'whole-set') {
            return [{
                queue: `${service.id}_batch`,
                message: { ...base, file: inputs[0], files: sortFiles(inputs), whole_set: true, root_source: root },
            }];
        }
        const ordered = grouped ? sortFiles(inputs) : inputs;
        return ordered.map((file, index) => ({
            queue: grouped || asSet ? `${service.id}_batch` : queueName(service, task, service.id),
            message: {
                ...base, file,
                ...(grouped ? {
                    set_process: process['@rid'],
                    root_source: root, root_source_rid: root['@rid'], root_source_label: root.label,
                    group_size: ordered.length, total_files: ordered.length, current_file: index + 1,
                    batch_total_files: ordered.length, batch_current_file: index + 1,
                } : {}),
            },
        }));
    }

    // ---- single file ---------------------------------------------------------------------

    /** POST /api/queue/{topic}/files/{rid}/{roi?}. Returns the rid as given. */
    async queueFile(topic: string, fileRid: string, payload: any, userRid: string, apiKey: string | null = null): Promise<string> {
        const service = this.service(topic);
        this.requireKey(service, apiKey);
        const file = await this.files.metadata(fileRid, userRid);
        if (!file) throw Boom.badRequest('Target file not found: ' + fileRid);

        const task = this.prepareTask(service, payload, true);
        await this.budget?.apply(service, task, userRid);
        const msg: any = { service, task, file, process: null, output_set: null, userId: userRid };
        if (service.external_tasks) msg.external = 'yes';
        msg.process = await this.nodes.createProcess(msg);
        await ensureDir(msg.process.path);
        await writeJson(path.dirname(msg.process.path), 'message.json', msg);
        if (service.tasks?.[task.id]?.source === 'source_file') {
            const source = await this.sourceFileOf(file['@rid'], userRid);
            if (source) msg.file.source = source;
        }
        if (resolveBehaviour(service, task) === 'one-to-many') {
            const label = service.tasks?.[task.id]?.output_set || task.output_set || task.name || task.id || 'Output set';
            const set = await this.nodes.createOutputSet(label, msg.process);
            msg.output_set = set['@rid'];
            msg.set_node = set;
        }
        if (isSearchOutputTask(service, payload)) {
            const projectRid = await this.store.projectRidOf(file['@rid']);
            const set = await this.nodes.createProcessSet(msg.process['@rid'], { input_set: file['@rid'], search_output: true, label: 'Search index', project_rid: projectRid });
            msg.output_set = set['@rid'];
            msg.search_output = true;
            msg.set_node = set;
        }
        const event: any = { command: 'add', type: 'process', input: msg.file['@rid'], node: msg.process };
        if (msg.set_node) {
            event.output = msg.set_node;
            event.set_process = msg.process['@rid'];
        }
        this.sse.send(userRid, event);
        // After message.json was written: the ref is for the queued job only.
        const ref = this.keepKey(service, topic, apiKey, userRid, msg.process['@rid']);
        if (ref) msg.task.secret_ref = ref;
        await this.publisher.publish(queueName(service, payload, topic), msg);
        return fileRid;
    }

    // ---- sets ----------------------------------------------------------------------------

    /**
     * Publishes one batch job per file. Each job uses the SetProcess as its process. Stops quietly
     * when the batch was paused or cancelled meanwhile.
     */
    async dispatchBatchFiles(args: { service: any; task: any; files: any[]; batchRid: string; inputSet: string | null; outputSet: string | null; userRid: string; total: number; startIndex?: number; searchOutput?: boolean; resolveSource?: boolean }): Promise<number> {
        let index = args.startIndex ?? 1;
        let count = 0;
        for (const f of args.files) {
            const file = await this.files.metadata(f['@rid'], args.userRid);
            if (!file) { index += 1; continue; }
            const msg: any = {
                service: args.service,
                task: args.task,
                file,
                set_rid: args.inputSet,
                set_process: args.batchRid,
                process: { '@rid': args.batchRid },
                output_set: args.outputSet,
                total_files: args.total,
                current_file: index,
                userId: args.userRid,
            };
            if (args.searchOutput) {
                msg.search_output = true;
                msg.search_source_set = args.inputSet;
            }
            // A placeholder of a ROI run is the image itself, it has no source file to add.
            if (args.service.tasks?.[args.task.id]?.source === 'source_file' && !f.roi_placeholder) {
                const source = await this.sourceFileOf(file['@rid'], args.userRid);
                if (source) msg.file.source = source;
            }
            const status = BatchState.status(await this.batches.get(args.batchRid)) || 'running';
            if (['paused', 'cancelling', 'cancelled', 'done'].includes(status)) break;
            await this.publisher.publish(`${args.service.id}_batch`, msg);
            index += 1;
            count += 1;
        }
        return count;
    }

    /** POST /api/queue/{topic}/sets/{rid}. Returns the set rid. */
    async queueSet(topic: string, setRid: string, payload: any, userRid: string, apiKey: string | null = null): Promise<string> {
        const service = this.service(topic);
        this.requireKey(service, apiKey);
        const rid = toRid(setRid);
        const task = this.prepareTask(service, payload, false);
        const prompt = isPromptTask(service, task);
        await this.budget?.apply(service, task, userRid);
        const set = await this.files.metadata(rid, userRid);
        if (!set || set['@type'] !== 'Set') throw Boom.notFound('Set not found');
        const listing = await this.files.setFiles(rid, userRid, { limit: 10000 });
        const files = filterSetPages(service.tasks?.[task.id], task, listing.files);
        const behaviour = resolveBehaviour(service, task);
        const taskName = task?.name || task?.id || topic;

        if (!prompt && behaviour === 'whole-set') {
            if (listing.files.length < listing.file_count) {
                throw Boom.badRequest(`The set has ${listing.file_count} files; a whole-set task can process at most ${listing.limit}`);
            }
            return this.dispatchWholeSet({ topic, service, task, set, files, payload, userRid });
        }

        if (!prompt && behaviour === 'many-to-one') {
            if (!files.length) throw Boom.badRequest('Set has no files to process');
            const searchOutput = isSearchOutputTask(service, task);
            const groups = await manyToOneGroups(this.db, service, task, files, searchOutput);
            const processNode = await this.nodes.createManyToOneProcess(taskName, service, task, set);
            const outputSet = await this.nodes.createProcessSet(processNode['@rid'], { input_set: rid, label: `${task.name || task.id} output`, project_rid: set.project_rid, search_output: searchOutput });
            await this.batches.init(processNode['@rid'], { topic, task_id: task.id, input_set: rid, output_set: outputSet?.['@rid'] || null, task_payload_json: JSON.stringify(payload), total_files: files.length, search_output: searchOutput });
            this.sse.send(userRid, { command: 'add', type: 'process', input: rid, node: processNode, output: outputSet });
            await writeJson(path.dirname(processNode.path), 'params.json', payload);
            const dispatchGroups = async () => {
                let batchIndex = 1;
                for (const group of groups) {
                    let groupIndex = 1;
                    for (const f of group.files) {
                        // Published after the request: stop when the batch is paused or cancelled meanwhile.
                        const status = BatchState.status(await this.batches.get(processNode['@rid'])) || 'running';
                        if (['paused', 'cancelling', 'cancelled', 'done'].includes(status)) return;
                        const msg: any = {
                            task,
                            process: processNode,
                            project_rid: set.project_rid,
                            set_rid: rid,
                            input_set: rid,
                            output_set: outputSet['@rid'],
                            behaviour,
                            set_process: processNode['@rid'],
                            total_files: group.files.length,
                            current_file: groupIndex,
                            batch_total_files: files.length,
                            batch_current_file: batchIndex,
                            userId: userRid,
                            file: await this.files.metadata(f['@rid'], userRid),
                        };
                        if (group.source_rid) {
                            msg.root_source = { '@rid': group.source_rid, label: group.label || null, type: group.type || null, path: group.path || null };
                            msg.root_source_rid = group.source_rid;
                            msg.root_source_label = group.label || null;
                            msg.group_size = group.files.length;
                        }
                        if (searchOutput) {
                            msg.search_output = true;
                            msg.search_source_set = rid;
                        }
                        if (service.tasks?.[task.id]?.source === 'source_file') {
                            const source = await this.sourceFileOf(f['@rid'], userRid);
                            if (source) msg.source = source;
                        }
                        await this.publisher.publish(`${topic}_batch`, msg);
                        groupIndex += 1;
                        batchIndex += 1;
                    }
                }
            };
            this.inBackground(processNode['@rid'], dispatchGroups);
            return rid;
        }

        let jobs = files;
        let references: RoiImage[] = [];
        if (!prompt && isRoiSet(set)) {
            ({ jobs, references } = await planRoiRun(this.db, rid, files, roiMode(task), referencesLocally(service, task)));
            if (!jobs.length && !references.length) throw Boom.badRequest('None of the images has regions');
        }
        const total = jobs.length + references.length;
        const nodes = await this.nodes.createSetProcessWithOutput(service, task, set, prompt || behaviour !== 'many-to-one');
        const outputSet = nodes.set?.['@rid'] ?? null;
        await this.batches.init(nodes.process['@rid'], {
            topic,
            task_id: task.id,
            input_set: rid,
            output_set: outputSet,
            task_payload_json: JSON.stringify(payload),
            total_files: total,
        });
        this.sse.send(userRid, { command: 'add', type: 'process', input: rid, node: nodes.process, output: nodes.set });
        // Starts the progress bar at once; later updates come with the results.
        this.sse.send(userRid, {
            command: 'process_update',
            process: { '@rid': nodes.process['@rid'], status: 'running' },
            batch: { status: 'running', state: 'running', processed_files: 0, failed_files: 0, total_files: total, avg_sec_per_file: 0, eta_sec: null },
            total_files: total,
        });
        const ref = this.keepKey(service, topic, apiKey, userRid, nodes.process['@rid']);
        const runTask = ref ? { ...task, secret_ref: ref } : task;
        const batchRid = nodes.process['@rid'];
        this.inBackground(batchRid, async () => {
            // Images without regions are passed on first, in MessyDesk; then the jobs go out.
            if (references.length && outputSet && !(await this.referenceImages(batchRid, outputSet, references, total, userRid))) return;
            if (jobs.length) await this.dispatchBatchFiles({ service, task: runTask, files: jobs, batchRid, inputSet: rid, outputSet, userRid, total, startIndex: references.length + 1 });
        });
        return rid;
    }

    /**
     * References in the output set to images that had no regions (see roi-runs.ts). Each one counts
     * as a processed file of the batch. They are made REFERENCE_STEP at a time, in one database
     * request each, and the progress bar moves after each step.
     * Returns false when the batch was paused or cancelled meanwhile.
     */
    private async referenceImages(batchRid: string, outputSet: string, images: RoiImage[], total: number, userRid: string): Promise<boolean> {
        let pending = 0;
        const flush = async (): Promise<boolean> => {
            if (!pending) return true;
            const batch = await this.batches.incrementProcessed(batchRid, 0, total, pending);
            pending = 0;
            const count = await this.nodes.updateFileCount(outputSet, 'later');
            const finished = BatchState.status(batch) === 'done';
            if (finished) await this.nodes.flushSetManifest(outputSet);
            this.sse.send(userRid, {
                command: finished ? 'process_finished' : 'process_update',
                process: { '@rid': batchRid, status: finished ? 'done' : 'running' },
                set: { '@rid': outputSet, status: finished ? 'finished' : 'running', count },
                batch: {
                    status: BatchState.status(batch), state: BatchState.status(batch), processed_files: batch?.processed_files ?? 0,
                    failed_files: batch?.failed_files ?? 0, total_files: total, avg_sec_per_file: 0, eta_sec: finished ? 0 : null,
                },
                current_file: batch?.processed_files ?? 0,
                total_files: total,
            });
            return !STOPPED_BATCH.includes(BatchState.status(batch) || 'running') || finished;
        };
        for (let i = 0; i < images.length; i += REFERENCE_STEP) {
            pending = await this.nodes.createReferenceFiles(batchRid, outputSet, images.slice(i, i + REFERENCE_STEP));
            if (!(await flush())) return false;
        }
        return true;
    }

    /**
     * Adds `source` ({@rid, label, path, type}) to whole-set entries whose file was derived from
     * another file, e.g. the text an embeddings file was computed from (topic models need it).
     */
    private async attachSources(entries: any[]): Promise<void> {
        const rids = entries.map((e) => e['@rid']).filter(Boolean);
        for (let i = 0; i < rids.length; i += 500) {
            const chunk = rids.slice(i, i + 500);
            const edges = await this.db.edgesOf('out', 'DERIVED_FROM', chunk);
            const sources = [...new Set(edges.map((e: any) => String(e.source)).filter(Boolean))];
            if (!sources.length) continue;
            const files = await this.db.rowsByRids('@rid AS rid, label, path, type', sources, "@type = 'File'");
            const byRid = new Map(files.map((f: any) => [String(f.rid), f]));
            const sourceOf = new Map(edges.map((e: any) => [String(e.target), byRid.get(String(e.source))]));
            for (const entry of entries) {
                const source = sourceOf.get(String(entry['@rid']));
                if (source?.path) entry.source = { '@rid': source.rid, label: source.label, path: source.path, type: source.type };
            }
        }
    }

    /**
     * whole-set: one job carries every file of the set (`files`), for services that must see the
     * whole corpus at once (vector indexes, clustering, topics). The run is a many-to-one run with a
     * single job, so results, batch progress and lineage work unchanged. A task with
     * `output: "file"` instead gets a plain Process and one result file derived from the set.
     */
    private async dispatchWholeSet(args: { topic: string; service: any; task: any; set: any; files: any[]; payload: any; userRid: string }): Promise<string> {
        const { topic, service, task, set, files, payload, userRid } = args;
        const rid = set['@rid'];
        if (!files.length) throw Boom.badRequest('Set has no files to process');
        const entries: any[] = [];
        for (const f of files) {
            const meta = await this.files.metadata(f['@rid'], userRid);
            if (!meta?.path) throw Boom.badRequest(`Cannot process the whole set: missing file path for ${f['@rid']}`);
            entries.push({
                '@rid': meta['@rid'], label: meta.label, path: meta.path, type: meta.type, extension: meta.extension,
                page_number: meta.page_number, original_filename: meta.original_filename,
            });
        }
        await this.attachSources(entries);
        const taskName = task?.name || task?.id || topic;
        if (service.tasks?.[task.id]?.output === 'file') {
            // One result file derived from the set (e.g. a vector index), no output set.
            const msg: any = { service, task, file: set, files: entries, process: null, output_set: null, set_rid: rid, input_set: rid, whole_set: true, userId: userRid };
            msg.process = await this.nodes.createProcess(msg);
            await ensureDir(msg.process.path);
            await writeJson(path.dirname(msg.process.path), 'params.json', payload);
            this.sse.send(userRid, { command: 'add', type: 'process', input: rid, node: msg.process });
            await this.publisher.publish(`${topic}_batch`, msg);
            return rid;
        }
        const processNode = await this.nodes.createManyToOneProcess(taskName, service, task, set);
        const outputSet = await this.nodes.createProcessSet(processNode['@rid'], { input_set: rid, label: `${taskName} output`, project_rid: set.project_rid });
        await this.batches.init(processNode['@rid'], { topic, task_id: task.id, input_set: rid, output_set: outputSet?.['@rid'] || null, total_files: 1 });
        this.sse.send(userRid, { command: 'add', type: 'process', input: rid, node: processNode, output: outputSet });
        await writeJson(path.dirname(processNode.path), 'params.json', payload);
        await this.publisher.publish(`${topic}_batch`, {
            task,
            process: processNode,
            project_rid: set.project_rid,
            set_rid: rid,
            input_set: rid,
            output_set: outputSet['@rid'],
            behaviour: 'many-to-one',
            whole_set: true,
            set_process: processNode['@rid'],
            total_files: 1,
            current_file: 1,
            batch_total_files: 1,
            batch_current_file: 1,
            userId: userRid,
            // The set stands in for `file`: adapters echo it back, so the output derives from the set.
            file: set,
            files: entries,
        });
        return rid;
    }

    // ---- sources -------------------------------------------------------------------------

    /** POST /api/queue/{topic}/sources/{rid}: a request to an external source (DSpace, Nextcloud). */
    async queueSource(topic: string, sourceRid: string, payload: any, userRid: string): Promise<string> {
        const service = this.service(topic);
        const rid = toRid(sourceRid);
        const task = structuredClone(payload || {});
        if (!service.tasks?.[task.id]) throw Boom.badRequest('Task not found in service: ' + task.id);
        const source = await this.files.metadata(rid, userRid);
        if (!source || source['@type'] !== 'Source') throw Boom.notFound('Source not found');
        task.params = { ...(task.params || {}), url: source.url };
        const attrs: Record<string, unknown> = { label: topic, path: '', service: service.name, project_rid: source.project_rid };
        if (payload?.info) attrs.info = payload.info;
        const processNode = await this.store.createVertex('Process', attrs);
        await this.store.connect(source.project_rid, EDGE.HAS_PROCESS, processNode['@rid']);
        const processPath = this.layout.processFilesDir(source.project_rid, processNode.uuid || processNode['@rid']);
        await ensureDir(processPath);
        await this.store.setAttribute(processNode['@rid'], 'path', processPath);
        await writeJson(path.dirname(processPath), 'params.json', payload);
        const set = await this.store.createVertex('Set', { project_rid: source.project_rid });
        const setPath = this.layout.setDir(source.project_rid, set.uuid || set['@rid']);
        await ensureDir(setPath);
        await this.store.setAttribute(set['@rid'], 'path', setPath);
        set.path = setPath;
        await this.store.connectDerivedFrom(set['@rid'], rid, processNode['@rid']);
        await this.nodes.syncSetManifest(set['@rid']);
        this.sse.send(userRid, { command: 'add', type: 'process', target: rid, node: processNode, set_node: set, image: this.iconUrl('wait.gif') });
        await this.publisher.publish(`${topic}_batch`, { process: processNode, task, file: source, target: source['@rid'], userId: userRid, output_set: set['@rid'] });
        return rid;
    }

    private iconUrl(name: string): string {
        return this.apiUrl + 'icons/' + name;
    }

    /** POST /api/projects/{rid}/sources: creates the Source and asks its service to initialise it. */
    async createSource(projectRid: string, data: any, userRid: string): Promise<any> {
        if (!(await this.access.isProjectOwner(projectRid, userRid))) throw Boom.badRequest('Source creation failed! Project not found!');
        const project = toRid(projectRid);
        const source = await this.store.createVertex('Source', { ...data, status: 'initing...', project_rid: project });
        source.path = this.layout.sourceDir(project, source.uuid || source['@rid']);
        await this.store.connect(source['@rid'], EDGE.BELONGS_TO, project);
        await ensureDir(source.path);
        await this.store.setAttribute(source['@rid'], 'path', source.path);
        const serviceId = 'md-' + String(data?.type || '').toLowerCase();
        await this.publisher.publish(serviceId, {
            service: { id: serviceId },
            task: { id: 'init', params: { url: `${source.url}` } },
            file: source,
            process: source,
            userId: userRid,
        });
        return source;
    }

    // ---- resume / reindex / tag sync ----------------------------------------------------

    /** POST /api/batches/{rid}/resume: re-dispatches the files that have no output yet. */
    async resume(processRid: string, userRid: string, apiKey: string | null = null): Promise<any> {
        const rid = toRid(processRid);
        const batch = await this.batches.get(rid);
        if (!batch) throw Boom.notFound('Batch not found');
        if (!batch.input_set || !batch.topic || !batch.task_id || !batch.output_set) throw Boom.badRequest('Batch resume is currently supported for set-to-set batches only');
        const status = BatchState.status(batch);
        if (status !== 'paused') throw Boom.conflict(`Batch is not paused (status: ${status || 'unknown'})`);
        // Refuse here, before the batch changes state, when the token budget is still used up.
        await this.budget?.choose(this.service(batch.topic), userRid);
        // A resumed run needs the key again: the old one was dropped with the pause.
        this.requireKey(this.service(batch.topic), apiKey);
        return { batch, rid };
    }

    async redispatch(rid: string, batch: any, userRid: string, apiKey: string | null = null): Promise<{ pending: number }> {
        const service = this.service(batch.topic);
        let task: any = { id: batch.task_id };
        if (batch.task_payload_json) {
            try { task = JSON.parse(batch.task_payload_json); } catch { task = { id: batch.task_id }; }
        }
        if (!task.id) task.id = batch.task_id;
        task = structuredClone(task);
        if (isPromptTask(service, task)) {
            task.name = task.name || task.id;
            task.params = promptParams(task);
        } else {
            if (!service.tasks?.[task.id]) throw Boom.badRequest('Task not found in service');
            task.name = service.tasks[task.id].name;
        }
        resolveModel(service, task);
        await this.budget?.apply(service, task, userRid);
        const listing = await this.files.setFiles(batch.input_set, userRid, { limit: 10000 });
        const done = new Set(await this.batches.processedInputs(rid));
        let candidates = filterSetPages(service.tasks?.[task.id], task, listing.files);
        let missing: RoiImage[] = [];
        const inputSet = await this.files.metadata(batch.input_set, userRid);
        if (!isPromptTask(service, task) && isRoiSet(inputSet)) {
            const plan = await planRoiRun(this.db, toRid(batch.input_set), candidates, roiMode(task), referencesLocally(service, task));
            missing = plan.references.filter((image) => !done.has(image.rid));
            candidates = plan.jobs;
        }
        const pending = candidates.filter((f: any) => !done.has(f['@rid']));
        const current = BatchState.status(await this.batches.get(rid));
        if (current !== 'resuming' && current !== 'running') throw Boom.conflict(`Batch changed state before dispatch (status: ${current || 'unknown'})`);
        const ref = this.keepKey(service, batch.topic, apiKey, userRid, rid);
        if (ref) task.secret_ref = ref;
        const total = batch.total_files || listing.files.length;
        this.inBackground(rid, async () => {
            if (missing.length && !(await this.referenceImages(rid, batch.output_set, missing, total, userRid))) return;
            const processed = missing.length ? Number((await this.batches.get(rid))?.processed_files || 0) : Number(batch.processed_files || 0);
            await this.dispatchBatchFiles({
                service, task, files: pending, batchRid: rid, inputSet: batch.input_set, outputSet: batch.output_set, userRid,
                total, startIndex: processed + 1, searchOutput: batch.search_output === true,
            });
        });
        return { pending: pending.length + missing.length };
    }

    /** Publishes a tag-field update for the search index (md-solr update_tags), or writes it directly. */
    async syncTags(fileRid: string, userRid: string, fields: TagFields): Promise<unknown> {
        const service = this.registry.get(SERVICE.SOLR);
        if (!service?.tasks?.update_tags) return this.solr.updateTagsForFile(fileRid, fields as any);
        const file = await this.files.metadata(fileRid, userRid);
        if (!file) return null;
        // No Process node (plan/schema-review.md P7): it was one node, one directory and one
        // message.json per tag change, shown nowhere. The md-solr adapter only echoes the message
        // to /done, which falls back to the file rid.
        const msg: any = { service, task: { id: 'update_tags', name: service.tasks.update_tags.name || 'Sync tags to search index' }, file, userId: userRid, tag_fields: fields, output_file: false, process: null };
        await this.publisher.publish(`${service.id}_batch`, msg);
        return null;
    }

    /** POST /api/projects/{rid}/reindex-search: drops the desk's search docs and re-queues indexing. */
    async reindexProject(projectRid: string, userRid: string, reindexTags: (fileRid: string) => Promise<unknown>, reindexRoi?: () => Promise<unknown>): Promise<any> {
        const project = toRid(projectRid);
        if (!(await this.access.isProjectOwner(project, userRid))) throw Boom.forbidden('Project not found or access denied');
        const service = this.registry.get(SERVICE.SOLR);
        if (!service?.tasks?.index) throw Boom.badRequest('md-solr index task is not available');
        await this.solr.dropProjectIndex(userRid, project);
        // The ROI label documents of the desk went with it: rebuilt from the ner.json files.
        if (reindexRoi) await reindexRoi();
        const variants = [project, project.replace(/^#/, '')];
        const where = 'project_rid IN :projects AND (service_id = "md-solr" OR service = "Solr" OR service = "md-solr" OR topic = "md-solr")';
        const fields = '@rid AS process_rid, input_set, task, task_id, task_payload_json, service, service_id, project_rid, topic';
        const rows = [
            ...await this.db.rows(`SELECT ${fields} FROM SetProcess WHERE ${where}`, { projects: variants }),
            ...await this.db.rows(`SELECT ${fields} FROM Process WHERE ${where}`, { projects: variants }),
        ];
        const seen = new Set<string>();
        const sources = [];
        for (const row of rows) {
            if (!row?.input_set) continue;
            let input: string;
            try { input = toRid(String(row.input_set)); } catch { continue; }
            if (seen.has(input)) continue;
            seen.add(input);
            // Keep the run's index options (full or light index, decision G6) when re-indexing.
            let params: Record<string, unknown> = {};
            try { params = JSON.parse(row.task_payload_json || '{}')?.params || {}; } catch { params = {}; }
            sources.push({ input_set: input, params });
        }
        let requeuedSets = 0;
        let requeuedFiles = 0;
        const warnings = [];
        for (const source of sources) {
            try {
                const set = await this.files.metadata(source.input_set, userRid);
                if (!set) { warnings.push({ set_rid: source.input_set, reason: 'set metadata not found' }); continue; }
                const files = (await this.files.setFiles(source.input_set, userRid, { limit: 10000 })).files;
                if (!files.length) { warnings.push({ set_rid: source.input_set, reason: 'set has no files' }); continue; }
                const task = { id: 'index', name: service.tasks.index.name || 'Search index', params: source.params };
                const searchOutput = isSearchOutputTask(service, task);
                const processNode = await this.nodes.createManyToOneProcess(task.name, service, task, set);
                const outputSet = await this.nodes.createProcessSet(processNode['@rid'], { input_set: source.input_set, label: `${task.name || task.id} output`, project_rid: set.project_rid, search_output: searchOutput });
                await this.batches.init(processNode['@rid'], { topic: SERVICE.SOLR, task_id: 'index', input_set: source.input_set, output_set: outputSet?.['@rid'] || null, task_payload_json: JSON.stringify(task), total_files: files.length, search_output: searchOutput });
                let index = 1;
                for (const f of files) {
                    const file = await this.files.metadata(f['@rid'], userRid);
                    if (!file) { index += 1; continue; }
                    const msg: any = { service, task, file, set_rid: source.input_set, set_process: processNode['@rid'], process: { '@rid': processNode['@rid'] }, output_set: outputSet?.['@rid'] || null, total_files: files.length, current_file: index, userId: userRid };
                    if (searchOutput) {
                        msg.search_output = true;
                        msg.search_source_set = source.input_set;
                    }
                    await this.publisher.publish(`${service.id}_batch`, msg);
                    // The project's docs were dropped, so their tag fields need re-applying too.
                    await reindexTags(file['@rid']);
                    index += 1;
                    requeuedFiles += 1;
                }
                requeuedSets += 1;
            } catch (error) {
                warnings.push({ set_rid: source.input_set, reason: (error as Error).message || 'requeue failed' });
            }
        }
        // Descriptions of files without text were dropped with the rest of the index.
        const described = await this.db.rows("SELECT @rid AS rid, label, type, description FROM File WHERE project_rid IN :projects AND description IS NOT NULL AND description <> '' AND type <> 'text'", { projects: [project, project.replace(/^#/, '')] });
        for (const f of described) await this.solr.syncDescription({ rid: f.rid, label: f.label, type: f.type, project, owner: userRid }, f.description);
        return { project_rid: project, deleted: true, source_sets_found: sources.length, requeued_sets: requeuedSets, requeued_files: requeuedFiles, warnings };
    }
}
