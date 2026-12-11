import Boom from '@hapi/boom';
import path from 'node:path';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { tryRid } from '../../platform/ids.ts';
import { readJson } from '../../platform/storage/fsutil.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import type { AccessService } from '../access/access.ts';
import { recordOf, runSettings } from '../nodes/run-settings.ts';
import { SYSTEM_TYPE } from '../tags/tags.ts';

interface Item {
    rid: string;
    kind: string;
    label?: string;
    description?: string;
    original_filename?: string;
    project_rid?: string;
}

interface Process extends Item {
    info?: string;
    path?: string;
    service?: string;
    service_id?: string;
    task?: string;
    task_id?: string;
    model?: string;
    model_version?: string;
    run_settings_json?: string;
    task_payload_json?: string;
    params_summary?: string;
}

interface Link {
    target: string;
    source: string;
    process_rid?: string;
    process_id?: string;
    cruncher?: string;
    task?: string;
}

interface MachineTag {
    target_rid: string;
    process_rid?: string;
    service_id?: string;
    task?: string;
    model?: string;
}

const ITEM_FIELDS = '@rid AS rid, @type AS kind, label, description, original_filename, project_rid';
const PROCESS_FIELDS = `${ITEM_FIELDS}, info, path, service, service_id, task, task_id, model, model_version, run_settings_json, task_payload_json, params_summary`;

function markdown(value: string): string {
    return value.replace(/\s+/g, ' ').trim().replace(/[\\`*_{}\[\]()#+.!<>~|&:@-]/g, '\\$&');
}

function descriptionText(value: unknown, fallback?: unknown): string[] {
    const text = typeof value === 'string' && value.trim() ? value : fallback;
    if (typeof text !== 'string' || !text.trim()) return [];
    return text.trim().split(/\r?\n[ \t]*\r?\n+/).flatMap((paragraph) => [markdown(paragraph), '']);
}

function itemName(item: Item): string {
    const name = markdown(item.label || item.original_filename || `${item.kind} ${item.rid}`);
    return item.kind === 'Set' ? `${name} (set)` : name;
}

function describeItems(rids: Iterable<string>, items: Map<string, Item>, sampleSize: number): string {
    const records = [...rids].map((rid) => items.get(rid)!);
    const named = records.filter((item) => item.kind !== 'File').map(itemName);
    const files = records.filter((item) => item.kind === 'File');
    if (files.length === 1 && sampleSize > 0) named.push(itemName(files[0]));
    else if (files.length) {
        const examples = files.slice(0, sampleSize).map(itemName).join(', ');
        named.push(`${files.length} files${examples ? ` (including ${examples})` : ''}`);
    }
    return named.join(', ');
}

function fence(value: string, language = ''): string {
    const marker = '`'.repeat((value.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 3));
    return `${marker}${language}\n${value}\n${marker}`;
}

function inlineCode(value: string): string {
    const marker = '`'.repeat((value.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length + 1), 1));
    return `${marker} ${value} ${marker}`;
}

function parseRecord(json?: string): Record<string, unknown> | undefined {
    if (!json) return undefined;
    try {
        return recordOf(JSON.parse(json));
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return undefined;
    }
}

async function savedTask(layout: DataLayout, process: Process, project: string) {
    const folder = process.path ? path.dirname(path.resolve(process.path)) : '';
    const root = path.resolve(layout.projectDir(project), 'processes');
    if (folder.startsWith(root + path.sep)) {
        try {
            const message = recordOf(await readJson(path.join(folder, 'message.json')));
            if (recordOf(message?.task)) return { settings: runSettings(message?.task), exact: true };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
    }
    const payload = parseRecord(process.task_payload_json);
    if (payload) return { settings: runSettings(payload, true), exact: false };
    if (folder.startsWith(root + path.sep)) {
        try {
            const params = recordOf(await readJson(path.join(folder, 'params.json')));
            if (params) return { settings: runSettings(params, true), exact: false };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
    }
    return undefined;
}

async function describeSettings(layout: DataLayout, process: Process, project: string): Promise<string[]> {
    const snapshot = parseRecord(process.run_settings_json);
    const saved = snapshot
        ? { settings: runSettings(snapshot), exact: true }
        : await savedTask(layout, process, project);
    const summary = saved ? undefined : parseRecord(process.params_summary);
    const { model, modelName, modelVersion, params } = saved?.settings ?? { params: {} };
    const modelId = model || process.model;
    const version = modelVersion || process.model_version;
    const out: string[] = [];
    if (modelId || typeof modelName === 'string') {
        const label = typeof modelName === 'string' && modelName !== modelId
            ? `${modelName}${modelId ? ` (${modelId})` : ''}` : modelId ?? '';
        out.push(`**Model:** ${markdown(label)}${typeof version === 'string' ? `, version ${markdown(version)}` : ''}`, '');
    }
    const { prompts, prompt, ...parameters } = params;
    const promptEntries = Object.entries(recordOf(prompts) ?? (prompts == null ? {} : { prompts }));
    if (prompt != null) promptEntries.push(['prompt', prompt]);
    if (!promptEntries.length && typeof summary?.prompt === 'string') promptEntries.push(['recorded excerpt', summary.prompt]);
    for (const [name, value] of promptEntries) {
        out.push(`**Prompt (${markdown(name)}):**`, '', typeof value === 'string'
            ? fence(value) : fence(JSON.stringify(value, null, 2), 'json'), '');
    }
    const entries = Object.entries(parameters);
    if (entries.length) {
        out.push('**Parameters:**', '');
        for (const [name, value] of entries) {
            out.push(`- ${markdown(name)}: ${inlineCode(JSON.stringify(value))}`);
        }
        out.push('');
    } else if (Array.isArray(summary?.params) && summary.params.length) {
        const values = summary.params.flatMap((row: unknown) => {
            const entry = recordOf(row);
            return typeof entry?.name === 'string' && typeof entry.value === 'string' ? [[entry.name, entry.value]] : [];
        });
        const safe = Object.entries(runSettings({ params: Object.fromEntries(values) }).params);
        if (safe.length) {
            out.push('**Recorded parameter summary (values may be shortened):**', '',
                ...safe.map(([name, value]) => `- ${markdown(name)}: ${inlineCode(JSON.stringify(value))}`), '');
        }
    } else if (saved?.exact && !promptEntries.length) {
        out.push('No parameters were recorded for this run.', '');
    }
    if (!saved?.exact) {
        out.push(saved ? 'Recovered from the original request; effective settings may have differed.'
            : 'Full settings were not retained for this run.', '');
    }
    return out;
}

export class ZipLineage {
    private readonly db: ArcadeClient;
    private readonly access: AccessService;
    private readonly layout: DataLayout;

    constructor(db: ArcadeClient, access: AccessService, layout: DataLayout) {
        this.db = db;
        this.access = access;
        this.layout = layout;
    }

    async describe(setRid: string, fileRids: string[], user: string): Promise<string> {
        const owned = await this.access.requireOwned(setRid, user, 'Set');
        if (owned.node['@type'] !== 'Set') throw Boom.notFound('Set not found');
        const set: Item = { rid: setRid, kind: 'Set', label: owned.node.label, description: owned.node.description };
        const roles = new Map<string, Promise<unknown>>([[owned.projectRid, Promise.resolve(owned.role)]]);
        const readableProject = async (item: Item): Promise<string | undefined> => {
            const project = tryRid(item.project_rid);
            if (!project) return (await this.access.findOwned(item.rid, user))?.projectRid;
            if (!roles.has(project)) roles.set(project, this.access.projectRole(project, user));
            return await roles.get(project) ? project : undefined;
        };
        const items = new Map<string, Item>([[setRid, set]]);
        const links = new Map<string, Link[]>();
        const members = new Map<string, string[]>([[setRid, fileRids]]);
        const visited = new Set<string>();
        let frontier = [setRid, ...fileRids];
        let incomplete = false;
        while (frontier.length) {
            const rows = await this.db.rowsByRids<Item>(ITEM_FIELDS, frontier.filter((rid) => !items.has(rid)),
                "@type IN ['File', 'Set', 'Source'] AND _deleting IS NULL");
            for (const row of rows) {
                if (await readableProject(row)) items.set(row.rid, row);
            }
            const current = frontier.filter((rid) => items.has(rid));
            if (current.length !== frontier.length) incomplete = true;
            current.forEach((rid) => links.set(rid, []));
            const edges = await this.db.edgesOf<Link>('out', 'DERIVED_FROM', current, ['process_rid', 'process_id', 'cruncher', 'task']);
            for (const edge of edges) links.get(edge.target)?.push(edge);
            const sets = rows.filter((row) => row.kind === 'Set' && items.has(row.rid)).map((row) => row.rid);
            for (let i = 0; i < sets.length; i += 500) {
                const files = await this.db.rows<{ rid: string; set: string }>(
                    'SELECT @rid AS rid, set FROM File WHERE set IN :sets AND _deleting IS NULL ORDER BY label',
                    { sets: sets.slice(i, i + 500) },
                );
                for (const file of files) {
                    if (!members.has(file.set)) members.set(file.set, []);
                    members.get(file.set)?.push(file.rid);
                }
            }
            frontier.forEach((rid) => visited.add(rid));
            frontier = [...new Set([...edges.map((edge) => edge.source), ...sets.flatMap((rid) => members.get(rid) ?? [])])]
                .filter((rid) => !visited.has(rid));
        }

        const ordered = new Set<string>();
        const seen = new Set<string>();
        const stack = [{ rid: setRid, done: false }];
        while (stack.length) {
            const { rid, done } = stack.pop()!;
            if (done) {
                ordered.add(rid);
                continue;
            }
            if (!items.has(rid) || seen.has(rid)) continue;
            seen.add(rid);
            stack.push({ rid, done: true });
            for (const parent of [...(links.get(rid) ?? []).map((link) => link.source), ...(members.get(rid) ?? [])].reverse()) {
                stack.push({ rid: parent, done: false });
            }
        }
        const steps = new Map<string, Link[]>();
        const otherLinks: Link[] = [];
        for (const rid of ordered) {
            for (const edge of links.get(rid) ?? []) {
                if (!items.has(edge.source)) continue;
                const key = tryRid(edge.process_rid) ?? edge.process_id ?? (edge.cruncher && `${edge.cruncher}:${edge.task ?? ''}`);
                if (!key) otherLinks.push(edge);
                else {
                    if (!steps.has(key)) steps.set(key, []);
                    steps.get(key)?.push(edge);
                }
            }
        }
        const taggedFiles = [...new Set(fileRids)].filter((rid) => items.get(rid)?.kind === 'File');
        const tagging = await this.machineTagRuns([setRid, ...taggedFiles], owned.projectRid);
        const processRids = [...steps.keys(), ...tagging.map(({ tag }) => tag.process_rid)];
        const processes = new Map((await this.db.rowsByRids<Process>(
            PROCESS_FIELDS, processRids, "@type IN ['Process', 'SetProcess'] AND _deleting IS NULL",
        )).map((process) => [process.rid, process]));

        const out = [`# ${markdown(set.label || `Set ${setRid}`)}`, '', ...descriptionText(set.description),
            "This MessyDesk export includes the set's files and the history recorded for them.", '', '## Where the files came from', ''];
        const originals = [...ordered].filter((rid) => !(links.get(rid)?.length) && !(members.get(rid)?.length));
        out.push(originals.length ? `The earliest recorded inputs were ${describeItems(originals, items, 3)}.` : 'No original inputs were identified.');
        out.push('');
        const describedSets = [...ordered].map((rid) => items.get(rid)!)
            .filter((item) => item.rid !== setRid && item.kind === 'Set' && typeof item.description === 'string' && item.description.trim());
        if (describedSets.length) {
            out.push('### Earlier sets', '');
            for (const item of describedSets) out.push(`#### ${itemName(item)}`, '', ...descriptionText(item.description));
        }
        out.push('## How the set was made', '');
        if (!steps.size) out.push('No cruncher runs were recorded for this lineage.', '');
        if (members.size > 1) out.push('For earlier input sets, lineage includes their currently recorded members.', '');
        const described = new Map<string, number>();
        let number = 0;
        for (const [key, edges] of steps) {
            const process = processes.get(key);
            const project = process && await readableProject(process);
            const edge = edges[0];
            const title = project ? process.label || process.task || process.task_id || process.service || 'Processing run'
                : !tryRid(edge.process_rid) ? edge.task || edge.cruncher || 'Processing run' : 'Processing run (details unavailable)';
            out.push(`### ${++number}. ${markdown(title)}`, '');
            if (project) {
                described.set(key, number);
                out.push(...descriptionText(process.description, process.info));
                const service = process.service || process.service_id;
                const task = process.task || process.task_id || edge.task;
                if (service) out.push(`**Cruncher:** ${markdown(service)}`, '');
                if (task && task !== title) out.push(`**Task:** ${markdown(task)}`, '');
                out.push(...await describeSettings(this.layout, process, project));
            }
            out.push(...this.connections(edges, items));
        }
        if (otherLinks.length) out.push('### Other recorded connections', '', ...this.connections(otherLinks, items));
        if (incomplete) out.push('Some earlier inputs are no longer available or are not accessible.', '');
        if (tagging.length) {
            out.push('## AI tagging applied to this set', '', 'These runs added tags to the set or its files. They did not necessarily produce the files themselves.', '');
            for (const { tag, targets } of tagging) {
                const rid = tryRid(tag.process_rid);
                const process = rid ? processes.get(rid) : undefined;
                const project = process && await readableProject(process);
                const title = (project && process?.label) || tag.task || 'AI tagging';
                const onSet = targets.has(setRid);
                const count = targets.size - Number(onSet);
                const coverage = [onSet ? 'the set itself' : '', count ? `${count} ${count === 1 ? 'file' : 'files'}` : ''].filter(Boolean).join(' and ');
                out.push(`### ${markdown(title)}`, '',
                    `Tags from ${rid ? 'this run' : 'this configuration'} are recorded on ${coverage}.`, '');
                const service = (project && (process?.service || process?.service_id)) || tag.service_id;
                if (service) out.push(`**Cruncher:** ${markdown(service)}`, '');
                const step = rid && described.get(rid);
                if (step) {
                    out.push(`See processing step ${step} above for the recorded settings.`, '');
                } else if (process && project) {
                    out.push(...descriptionText(process.description, process.info));
                    out.push(...await describeSettings(this.layout, { ...process, model: process.model || tag.model }, project));
                } else {
                    if (tag.model) out.push(`**Model:** ${markdown(tag.model)}`, '');
                    out.push('Settings and prompts could not be linked to a recorded run.', '');
                }
            }
        }
        return out.join('\n');
    }

    private async machineTagRuns(targets: string[], project: string) {
        const groups = new Map<string, { tag: MachineTag; targets: Set<string> }>();
        for (let i = 0; i < targets.length; i += 500) {
            const rows = await this.db.rows<MachineTag>(
                `SELECT DISTINCT target_rid, process_rid, service_id, task, model FROM TagLink
                 WHERE target_rid IN :targets AND created_by = 'machine'
                 AND (service_id IS NULL OR service_id <> :system)
                 AND (project_rid IS NULL OR project_rid = :project)`,
                { targets: targets.slice(i, i + 500), project, system: SYSTEM_TYPE.toLowerCase() },
            );
            for (const tag of rows) {
                const key = tryRid(tag.process_rid) ?? JSON.stringify([tag.service_id ?? null, tag.task ?? null, tag.model ?? null]);
                let group = groups.get(key);
                if (!group) {
                    group = { tag, targets: new Set<string>() };
                    groups.set(key, group);
                }
                group.targets.add(tag.target_rid);
            }
        }
        return [...groups.values()];
    }

    private connections(edges: Link[], items: Map<string, Item>): string[] {
        const sources = new Set(edges.map((edge) => edge.source));
        const outputs = new Set(edges.map((edge) => edge.target));
        return [
            `**Inputs:** ${describeItems(sources, items, 1)}`,
            '',
            `**Produced:** ${describeItems(outputs, items, 0)}`,
            '',
        ];
    }
}
