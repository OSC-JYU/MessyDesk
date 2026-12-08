// Regions of interest drawn on an image, stored as one roi.json File node per (image, region set).
// Coordinates are percentages of the image size.

import Boom from '@hapi/boom';
import path from 'node:path';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { ridToPathPart, toRid, tryRid } from '../../platform/ids.ts';
import { readJson, writeJson } from '../../platform/storage/fsutil.ts';
import { sourceFileOf, type GraphStore } from '../../shared/graph-store.ts';
import type { TagsService } from '../tags/tags.ts';
import type { AccessService, OwnedNode } from '../access/access.ts';
import type { GraphService } from '../graph/graph.ts';
import type { FilesService } from '../files/files.ts';

/** URL segments may use "12_3" as well as "12:3". */
function rid(value: string): string {
    const r = tryRid(String(value).replace('_', ':'));
    if (!r) throw Boom.badRequest('Invalid RID format');
    return r;
}

export class RoisService {
    private readonly db: ArcadeClient;
    private readonly store: GraphStore;
    private readonly access: AccessService;
    private readonly graph: GraphService;
    private readonly tags: TagsService;
    private readonly files: Pick<FilesService, 'setFiles'>;
    private readonly writes = new Map<string, Promise<unknown>>();

    constructor(db: ArcadeClient, store: GraphStore, access: AccessService, graph: GraphService, tags: TagsService, files: Pick<FilesService, 'setFiles'>) {
        this.tags = tags;
        this.db = db;
        this.store = store;
        this.access = access;
        this.graph = graph;
        this.files = files;
    }

    private async roiOf(imageRid: string, setRid: string): Promise<any | null> {
        const row = await this.db.first(
            'MATCH {type:File, as:roi, where:(set = :set AND type = "roi.json")}-DERIVED_FROM->{type:File, where:(@rid = :image)} RETURN roi ORDER BY roi.created DESC LIMIT 1',
            { set: setRid, image: imageRid },
        );
        return row?.roi || null;
    }

    /** An image has the system tag "has ROI" while any of its region sets holds a region. */
    private async syncRoiTag(imageRid: string, userRid: string): Promise<void> {
        try {
            const rows = await this.db.rows('MATCH {type:File, as:roi, where:(type = "roi.json")}-DERIVED_FROM->{type:File, where:(@rid = :image)} RETURN roi', { image: imageRid });
            let regions = 0;
            for (const row of rows) {
                if (!row.roi?.path) continue;
                regions += RoisService.regionCount(await readJson(row.roi.path).catch(() => null));
            }
            await this.tags.setSystemTag(imageRid, 'has ROI', userRid, regions > 0);
        } catch {
            // The tag is a convenience: a failure must not fail saving the regions.
        }
    }

    /** Regions in a roi.json: `{ rois: [...] }` or `{ rois: { id: {...} } }`. */
    static regionCount(data: any): number {
        const rois = data?.rois ?? data;
        if (Array.isArray(rois)) return rois.length;
        return rois && typeof rois === 'object' ? Object.keys(rois).length : 0;
    }

    private async writeInOrder<T>(image: string, set: string, write: () => Promise<T>): Promise<T> {
        const key = `${image}/${set}`;
        const previous = this.writes.get(key);
        const next = previous ? previous.then(write, write) : write();
        this.writes.set(key, next);
        try {
            return await next;
        } finally {
            if (this.writes.get(key) === next) this.writes.delete(key);
        }
    }

    /** POST: creates the roi.json, or overwrites the existing one (upsert). */
    async save(imageParam: string, setParam: string, data: unknown, userRid: string): Promise<any> {
        const image = rid(imageParam);
        const set = rid(setParam);
        const owned = await this.access.findOwned(image, userRid);
        if (!owned) throw Boom.notFound('Image not found: ' + image);
        await this.access.requireEditableProject(owned.projectRid, userRid);
        return this.writeInOrder(image, set, async () =>
            this.saveRegions(image, set, owned, await this.roiOf(image, set), data, userRid),
        );
    }

    private async saveRegions(image: string, set: string, owned: OwnedNode, existing: any, data: unknown, userRid: string): Promise<any> {
        const imagePath = owned.node.path;
        if (!imagePath) throw Boom.badRequest('Image path not found for node: ' + image);
        if (existing) {
            if (!existing.path) throw Boom.internal('ROI path not found for node: ' + existing['@rid']);
            await writeJson(path.dirname(existing.path), path.basename(existing.path), data);
            await this.syncRoiTag(image, userRid);
            return existing;
        }
        const roi = await this.store.createVertex('File', {
            type: 'roi.json',
            extension: 'json',
            set,
            project_rid: owned.node.project_rid || owned.projectRid,
            label: `${path.basename(owned.node.label || image)}.roi.json`,
        });
        await this.store.connectDerivedFrom(roi['@rid'], image);
        const dir = path.dirname(imagePath);
        const file = `${ridToPathPart(roi['@rid'])}.roi.json`;
        await writeJson(dir, file, data);
        await this.store.setAttributes(roi['@rid'], { path: path.join(dir, file), set });
        await this.syncRoiTag(image, userRid);
        return roi;
    }

    async copy(imageParam: string, setParam: string, selection: unknown, userRid: string): Promise<{ copied: number; skipped: number }> {
        if (selection !== 'all' && selection !== 'odd' && selection !== 'even') throw Boom.badRequest('Choose all, odd or even images');
        const image = rid(imageParam);
        const set = rid(setParam);
        const source = await this.access.requireOwned(image, userRid, 'Image');
        const roiSet = await this.access.requireOwned(set, userRid, 'Region set');
        await this.access.requireEditableProject(source.projectRid, userRid);
        const input = tryRid(source.node.set);
        if (source.node.type !== 'image' || roiSet.node.type !== 'roi-set' || source.projectRid !== roiSet.projectRid ||
            !input || !(await this.db.edgesOf('out', 'DERIVED_FROM', [set])).some((edge) => String(edge.source) === input)) {
            throw Boom.badRequest('The image must belong to the image set these regions were drawn on');
        }
        const data = await this.writeInOrder(image, set, () => this.read(image, set, userRid));
        if (!RoisService.regionCount(data)) throw Boom.badRequest('Save at least one region before copying');

        const positions = new Map<string, number>();
        let copied = 0;
        let skipped = 0;
        let offset = 0;
        const limit = 100;
        while (true) {
            const page = await this.files.setFiles(input, userRid, { skip: offset, limit, group: 'origin', order: 'flat' });
            for (const file of page.files) {
                if (file.type !== 'image') continue;
                const group = String(file.origin_rid || '');
                const position = (positions.get(group) ?? 0) + 1;
                positions.set(group, position);
                const originalPage = Number(file.page_number);
                const pageNumber = group && Number.isInteger(originalPage) && originalPage > 0 ? originalPage : position;
                const target = file['@rid'];
                if (target === image || (selection !== 'all' && pageNumber % 2 !== (selection === 'odd' ? 1 : 0))) continue;
                try {
                    const owned = await this.access.requireOwned(target, userRid, 'Target image');
                    if (owned.projectRid !== source.projectRid || tryRid(owned.node.set) !== input) throw Boom.conflict('Target image is no longer in the source set');
                    const saved = await this.writeInOrder(target, set, async () => {
                        const existing = await this.roiOf(target, set);
                        if (existing && RoisService.regionCount(await readJson(existing.path))) return false;
                        await this.saveRegions(target, set, owned, existing, data, userRid);
                        return true;
                    });
                    if (saved) copied++;
                    else skipped++;
                } catch (error) {
                    throw Boom.internal(`Copy stopped at ${file.label || target} after copying to ${copied} images and skipping ${skipped}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            offset += page.files.length;
            if (!page.files.length || offset >= page.file_count) return { copied, skipped };
        }
    }

    async read(imageParam: string, setParam: string, userRid: string): Promise<any> {
        const image = rid(imageParam);
        if (!(await this.access.canRead(image, userRid))) throw Boom.notFound('ROI not found for file: ' + image);
        const roi = await this.roiOf(image, rid(setParam));
        if (!roi) throw Boom.notFound('ROI not found for file: ' + image);
        try {
            return await readJson(roi.path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Boom.notFound('ROI JSON file not found: ' + roi.path);
            throw Boom.internal('Error reading ROI JSON: ' + (error as Error).message);
        }
    }

    async update(roiParam: string, data: unknown, userRid: string): Promise<any> {
        const owned = await this.access.findOwned(rid(roiParam), userRid);
        if (!owned) throw Boom.notFound('ROI not found: ' + roiParam);
        await this.access.requireEditableProject(owned.projectRid, userRid);
        if (!owned.node.path) throw Boom.internal('ROI path not found for node: ' + roiParam);
        const image = await sourceFileOf(this.db, owned.node['@rid'], '@rid AS rid');
        const write = async () => {
            await writeJson(path.dirname(owned.node.path), path.basename(owned.node.path), data);
            if (image?.rid) await this.syncRoiTag(image.rid, userRid);
        };
        if (image?.rid && owned.node.set) await this.writeInOrder(image.rid, owned.node.set, write);
        else await write();
        return { message: 'ROI updated successfully' };
    }

    async remove(imageParam: string, setParam: string, roiParam: string, userRid: string): Promise<any> {
        const image = rid(imageParam);
        const set = rid(setParam);
        const roi = rid(roiParam);
        if (!(await this.access.canEdit(image, userRid))) throw Boom.notFound('Image not found');
        const row = await this.db.first(
            'MATCH {type:File, as:roi, where:(@rid = :roi AND set = :set AND type = "roi.json")}-DERIVED_FROM->{type:File, as:image, where:(@rid = :image)} RETURN roi.@rid AS rid',
            { roi, set, image },
        );
        if (!row) throw Boom.notFound('ROI not found for delete');
        await this.writeInOrder(image, set, async () => {
            await this.graph.deleteNode(toRid(roi), userRid);
            await this.syncRoiTag(image, userRid);
        });
        return { message: 'ROI deleted successfully', deleted: true };
    }
}
