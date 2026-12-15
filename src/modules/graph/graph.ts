// Generic node operations: attribute edits, lineage traversal, edge edits and cascade delete.

import Boom from '@hapi/boom';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cypherString, type ArcadeClient } from '../../platform/arcade/client.ts';
import { toRid, tryRid } from '../../platform/ids.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import { removeNodePath } from '../../platform/storage/fsutil.ts';
import type { SolrClient } from '../../platform/solr/solr.ts';
import { assertIdentifier, sourceFileOf, type GraphStore } from '../../shared/graph-store.ts';
import type { AccessService } from '../access/access.ts';
import type { TagsService } from '../tags/tags.ts';

/** Attributes a user may edit through POST /api/graph/vertices/{rid}. */
export const EDITABLE_ATTRIBUTES = ['description', 'label', 'info', 'expand', 'metadata', 'response', 'node_error', 'path', 'edited'];

// ner.json outputs are machine-tag provenance: deleting one removes the tags it created.
const AUTOTAG_SOURCE_FILE_TYPES = ['ner.json'];

export class GraphService {
    private readonly db: ArcadeClient;
    private readonly store: GraphStore;
    private readonly access: AccessService;
    private readonly tags: TagsService;
    private readonly solr: SolrClient;
    private readonly layout: DataLayout;

    constructor(db: ArcadeClient, store: GraphStore, access: AccessService, tags: TagsService, solr: SolrClient, layout: DataLayout) {
        this.db = db;
        this.store = store;
        this.access = access;
        this.tags = tags;
        this.solr = solr;
        this.layout = layout;
    }

    /** Sets one editable attribute of an owned node; `null` removes it. */
    async setAttribute(rid: string, data: { key?: string; value?: unknown }, userRid: string): Promise<{ nodes: []; edges: [] }> {
        if (!(await this.access.canEdit(rid, userRid))) throw Boom.notFound('Node not found');
        if (!data?.key || !EDITABLE_ATTRIBUTES.includes(data.key)) throw Boom.badRequest('Invalid data');
        if (data.value === null) await this.store.removeAttribute(rid, data.key);
        else await this.store.setAttribute(rid, data.key, data.value);
        // The files made from a PDF carry its label (set browser cards).
        if (data.key === 'label' && typeof data.value === 'string') {
            await this.db.sql('UPDATE File SET origin_label = :label WHERE origin_rid = :rid', { label: data.value, rid: toRid(rid) });
        }
        // The old route answered with an empty Vue Flow conversion of the update.
        return { nodes: [], edges: [] };
    }

    /** Lineage from a node along DERIVED_FROM ('out' = towards the sources). */
    async traverse(rid: string, direction: string, userRid: string): Promise<any[] | null> {
        if (!['in', 'out', 'both'].includes(direction)) throw Boom.badRequest('direction must be in, out or both');
        if (!(await this.access.canRead(rid, userRid))) return null;
        return this.db.traverse(direction as 'in' | 'out' | 'both', ['DERIVED_FROM'], toRid(rid));
    }

    /** Source chain of a file, nearest first, up to `maxDepth` steps. */
    async ancestors(fileRid: string, userRid: string, maxDepth = 40): Promise<any[] | null> {
        if (!(await this.access.canRead(fileRid, userRid))) return null;
        const out = [];
        let current = toRid(fileRid);
        for (let depth = 0; depth < maxDepth; depth += 1) {
            const row = await sourceFileOf<any>(this.db, current, '@rid AS rid, label, type, extension, path, pdf_source, _file_removed, pdf_split_status, @type AS node_type');
            if (!row?.rid) break;
            out.push({ '@rid': row.rid, label: row.label, type: row.type, extension: row.extension, path: row.path, pdf_source: row.pdf_source, _file_removed: row._file_removed, pdf_split_status: row.pdf_split_status, '@type': row.node_type });
            current = row.rid;
        }
        return out;
    }

    private async edgeEnds(rid: string): Promise<{ out: string; in: string } | null> {
        const row = await this.db.first(`SELECT @out AS o, @in AS i FROM ${toRid(rid)}`).catch(() => null);
        return row ? { out: row.o, in: row.i } : null;
    }

    private async requireOwnedEdge(rid: string, userRid: string): Promise<void> {
        const ends = await this.edgeEnds(rid);
        if (!ends || !(await this.access.canEdit(ends.out, userRid)) || !(await this.access.canEdit(ends.in, userRid))) {
            throw Boom.notFound('Edge not found');
        }
    }

    async deleteEdge(rid: string, userRid: string): Promise<any> {
        await this.requireOwnedEdge(rid, userRid);
        if (this.db.legacy) return this.db.cypher(`MATCH (from)-[r]->(to) WHERE id(r) = ${cypherString(toRid(rid))} DELETE r`);
        return this.db.sql(`DELETE FROM ${toRid(rid)}`);
    }

    async setEdgeAttribute(rid: string, data: { name?: string; value?: unknown }, userRid: string): Promise<any> {
        await this.requireOwnedEdge(rid, userRid);
        const name = assertIdentifier(String(data?.name || ''));
        const value = Array.isArray(data.value) ? data.value.map((v) => String(v)) : data.value;
        if (this.db.legacy) {
            const literal = Array.isArray(value) ? `[${value.map(cypherString).join(',')}]`
                : typeof value === 'number' || typeof value === 'boolean' ? String(value) : cypherString(value ?? '');
            return this.db.cypher(`MATCH (from)-[r]->(to) WHERE id(r) = ${cypherString(toRid(rid))} SET r.${name} = ${literal}`);
        }
        return this.db.sql(`UPDATE ${toRid(rid)} SET ${name} = :value`, { value });
    }

    /** A File's own directory is named after its uuid (or legacy rid); shared directories are not. */
    private ownsDirectory(node: any): boolean {
        const dir = path.basename(path.dirname(String(node.path)));
        if (node.uuid && dir === String(node.uuid).toLowerCase().replace(/-/g, '')) return true;
        const pos = String(node['@rid']).split(':')[1];
        return dir === pos;
    }

    /**
     * Deletes a node and everything derived from it: outputs (DERIVED_FROM in-edges), outputs of a
     * deleted process (process_rid on edges), members of a deleted set and processes of a deleted
     * set process. Sources upstream are kept. Search docs, TagLinks and directories go too.
     */
    /** `checked`: the caller already checked access (background deletes hide the node first). */
    async deleteNode(rid: string, userRid: string, { checked = false, accountDesk = false } = {}): Promise<{ path: string | null; deleted: number }> {
        const root = toRid(rid);
        if (!checked && !(await this.access.canEdit(root, userRid))) throw Boom.notFound('Node not found');
        if (accountDesk) {
            if (!await this.db.firstByRid('@rid', root, "@type = 'Project'")) return { path: null, deleted: 0 };
            await this.store.setAttribute(root, '_deleting', true);
        }
        const queue: string[] = [root];
        const visited = new Set<string>();
        const toDelete = new Set<string>();
        const solrProcesses = new Set<string>();
        const paths = new Set<string>();
        const nerRuns = new Set<string>();
        const deletedProjects = new Set<string>();
        const files = new Set<string>();
        const singleFiles = new Set<string>();
        const enqueue = (value: unknown) => {
            const clean = tryRid(value);
            if (clean && !visited.has(clean)) queue.push(clean);
        };
        // Breadth-first, a level at a time: the nodes, their edges and their members are read
        // for the whole level at once (one query per node took 40 s for a 10 000-file set).
        while (queue.length) {
            const level = [...new Set(queue.splice(0))].filter((r) => !visited.has(r));
            if (!level.length) continue;
            level.forEach((r) => visited.add(r));
            const nodes = (await this.db.rowsByRids<any>('@rid, @type, path, uuid, service, ref, type AS file_type, service_id, task, project_rid', level))
                .filter((node) => !accountDesk || (node['@type'] === 'Project' ? node['@rid'] === root : !node.project_rid || node.project_rid === root));
            const found = nodes.map((n) => n['@rid']).filter(Boolean);
            const sets: string[] = [];
            const setProcesses: string[] = [];
            const projects: string[] = [];
            for (const node of nodes) {
                if (!node?.['@rid']) continue;
                toDelete.add(node['@rid']);
                if (node.service === 'Solr') solrProcesses.add(node['@rid']);
                if (node['@type'] === 'File') {
                    files.add(node['@rid']);
                    if (AUTOTAG_SOURCE_FILE_TYPES.includes(node.file_type)) nerRuns.add(node['@rid']);
                }
                if (node['@type'] === 'Set') sets.push(node['@rid']);
                if (node['@type'] === 'SetProcess') setProcesses.push(node['@rid']);
                if (node['@type'] === 'Project') {
                    projects.push(node['@rid']);
                    deletedProjects.add(node['@rid']);
                    paths.add(this.layout.projectDir(node['@rid']));
                }
                const isReference = node['@type'] === 'File' && Boolean(node.ref);
                if (!accountDesk && node.path && node['@type'] !== 'Filter' && !isReference) {
                    if (node['@type'] === 'File' && !this.ownsDirectory(node)) {
                        // e.g. roi.json, stored next to its image: remove only the file, never the
                        // image's directory (the old backend removed the whole directory).
                        singleFiles.add(node.path);
                    } else {
                        paths.add(node['@type'] === 'Process' && path.basename(node.path) === 'files' ? path.dirname(node.path) : node.path);
                    }
                }
            }
            if (!found.length) continue;
            const inLevel = new Set(found);
            // Edges are read from the nodes themselves (and by the indexed process_rid), not by
            // scanning DERIVED_FROM.
            for (const edge of await this.db.edgesOf('both', 'DERIVED_FROM', found, ['process_rid'])) {
                if (inLevel.has(edge.source)) enqueue(edge.target); // an output of a node in this level
                enqueue(edge.process_rid);
            }
            for (let i = 0; i < found.length; i += 500) {
                const chunk = found.slice(i, i + 500);
                for (const rel of await this.db.rows('SELECT @out AS rid FROM DERIVED_FROM WHERE process_rid IN :rids', { rids: chunk })) enqueue(rel.rid);
            }
            if (sets.length) for (const f of await this.db.rows('SELECT @rid AS rid FROM File WHERE set IN :sets', { sets })) enqueue(f.rid);
            if (setProcesses.length) for (const p of await this.db.rows('SELECT @rid AS rid FROM Process WHERE set_process IN :rids', { rids: setProcesses })) enqueue(p.rid);
            // A desk takes everything on it. Deleting a desk used to remove only the Project
            // node, leaving its files, sets, processes, tag links and directories behind.
            for (const project of projects) {
                for (const edge of await this.db.edgesOf('in', 'BELONGS_TO', [project])) enqueue(edge.target);
                for (const type of ['File', 'Set', 'Process', 'SetProcess', 'Source']) {
                    for (const row of await this.db.rows(`SELECT @rid AS rid FROM ${type} WHERE project_rid = :p`, { p: project })) enqueue(row.rid);
                }
            }
        }

        for (const processRid of solrProcesses) await this.solr.dropProcessIndex(processRid);
        for (const nerRid of nerRuns) {
            await this.solr.dropRoiRun(nerRid);
            const source = { rid: (await this.db.edgesOf('out', 'DERIVED_FROM', [nerRid]))[0]?.source };
            if (!source.rid) continue;
            const run = await this.db.first(`SELECT service_id, task, model FROM ${nerRid}`);
            await this.tags.removeMachineLinksOfRun(source.rid, run?.service_id || null, run?.task || null, run?.model || null);
            if (!toDelete.has(source.rid)) await this.tags.reindexFileTags(source.rid, userRid);
        }
        await this.tags.removeLinksOf([...toDelete]);
        await this.tags.removeDeskTags([...deletedProjects]);
        await this.solr.dropFilesIndex([...files]);
        const sorted = [...paths].sort((a, b) => b.length - a.length);
        // Account erasure uses the desk's canonical directory, not paths stored on editable nodes.
        // Keep the desk record until cleanup succeeds so the account delete can be retried.
        if (accountDesk) for (const p of sorted) await removeNodePath(p, this.layout.dataDir);
        // In chunks: one statement per node made a 20 000-node delete take minutes.
        const targets = [...toDelete].filter((target) => !accountDesk || target !== root);
        for (let i = 0; i < targets.length; i += 500) {
            const chunk = targets.slice(i, i + 500);
            try {
                await this.db.sql(`DELETE FROM [${chunk.join(', ')}]`);
            } catch (error) {
                if (accountDesk) throw error;
                // A node that went away meanwhile fails the whole chunk: delete one by one.
                for (const target of chunk) await this.db.sql(`DELETE FROM ${target}`).catch(() => null);
            }
        }
        if (accountDesk) {
            if (toDelete.has(root)) await this.db.sql(`DELETE FROM ${root}`);
            return { path: sorted[0] || null, deleted: toDelete.size };
        }
        for (const p of singleFiles) await fsp.rm(p, { force: true }).catch(() => {});
        for (const p of sorted) await removeNodePath(p, this.layout.dataDir).catch(() => {});
        return { path: sorted[0] || null, deleted: toDelete.size };
    }
}
