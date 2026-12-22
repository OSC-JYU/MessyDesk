import { statfs } from 'node:fs/promises';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { tryRid } from '../../platform/ids.ts';
import { directorySizeBytes } from '../../platform/storage/fsutil.ts';
import type { DataLayout } from '../../platform/storage/layout.ts';
import type { JobQueue } from '../queue/queue.ts';
import type { ServiceRegistry } from '../services/registry.ts';
import { ACTIVITY_WINDOW_MS } from '../users/activity.ts';

const INVENTORY_INTERVAL = 15 * 60_000;
const PAGE_SIZE = 10;

interface Desk {
    rid: string;
    label?: string;
}

interface Inventory {
    updatedAt: string;
    deskCount: number;
    bytes: number;
    desks: Array<Desk & { bytes: number }>;
}

export class AdminOverview {
    private readonly db: Pick<ArcadeClient, 'rows'>;
    private readonly layout: DataLayout;
    private readonly queue: Pick<JobQueue, 'overview'>;
    private readonly registry: Pick<ServiceRegistry, 'all'>;
    private readonly warn: (message: string) => void;
    private readonly activityStartedAt: number | null;
    private inventory: Inventory | null = null;
    private inventoryState: 'pending' | 'ready' | 'failed' = 'pending';
    private inventoryRun: Promise<void> | null = null;

    constructor(
        db: Pick<ArcadeClient, 'rows'>,
        layout: DataLayout,
        queue: Pick<JobQueue, 'overview'>,
        registry: Pick<ServiceRegistry, 'all'>,
        warn: (message: string) => void,
        activityStartedAt: number | null = null,
    ) {
        this.db = db;
        this.layout = layout;
        this.queue = queue;
        this.registry = registry;
        this.warn = warn;
        this.activityStartedAt = activityStartedAt;
    }

    startInventory(): NodeJS.Timeout {
        void this.refreshInventory();
        return setInterval(() => void this.refreshInventory(), INVENTORY_INTERVAL).unref();
    }

    private desks(): Promise<Desk[]> {
        return this.db.rows('SELECT @rid AS rid, label FROM Project WHERE _deleting IS NULL OR _deleting = false');
    }

    refreshInventory(): Promise<void> {
        if (!this.inventoryRun) {
            this.inventoryRun = this.readInventory().finally(() => { this.inventoryRun = null; });
        }
        return this.inventoryRun;
    }

    private async readInventory(): Promise<void> {
        const result = await this.readSection('storage inventory', async () => {
            const desks = await this.desks();
            const measured: Inventory['desks'] = [];
            let bytes = 0;
            for (const desk of desks) {
                const size = await this.readSection(`storage for desk ${desk.rid}`, () => directorySizeBytes(this.layout.projectDir(desk.rid), { strict: true }));
                if (size === null) continue;
                measured.push({ ...desk, bytes: size });
                bytes += size;
            }
            measured.sort((a, b) => b.bytes - a.bytes || a.rid.localeCompare(b.rid));
            return { updatedAt: new Date().toISOString(), deskCount: desks.length, bytes, desks: measured };
        });
        this.inventoryState = result ? 'ready' : 'failed';
        if (result) this.inventory = result;
    }

    private async readSection<T>(name: string, read: () => T | Promise<T>): Promise<T | null> {
        try {
            return await read();
        } catch (error) {
            this.warn(`Admin overview: could not read ${name}: ${error}`);
            return null;
        }
    }

    async snapshot(requestedPage: number) {
        const now = new Date();
        const [graph, queues, volume, activity] = await Promise.all([
            this.readSection('system counts', async () => {
                const [users, registered, desks, files] = await Promise.all([
                    this.db.rows<{ count: number }>('SELECT count(*) AS count FROM User WHERE active IS NULL OR active = true'),
                    this.db.rows<{ count: number }>('SELECT count(*) AS count FROM User'),
                    this.desks(),
                    this.db.rows<{ project_rid: string; count: number }>(
                        'SELECT project_rid, count(*) AS count FROM File WHERE project_rid IS NOT NULL AND (_deleting IS NULL OR _deleting = false) GROUP BY project_rid',
                    ),
                ]);
                const current = new Set(desks.map(({ rid }) => rid));
                const fileCounts = new Map<string, number>();
                for (const file of files) {
                    const rid = tryRid(file.project_rid);
                    if (rid && current.has(rid)) fileCounts.set(rid, (fileCounts.get(rid) ?? 0) + Number(file.count));
                }
                return {
                    current,
                    counts: {
                        enabledAccounts: Number(users[0]?.count ?? 0),
                        registeredUsers: Number(registered[0]?.count ?? 0),
                        desks: current.size,
                        files: [...fileCounts.values()].reduce((a, b) => a + b, 0),
                    },
                    fileCounts,
                };
            }),
            this.readSection('queues', () => {
                const rows = this.queue.overview(now);
                const busy = new Set(rows.map(({ queue }) => queue));
                const idle = Object.keys(this.registry.all()).filter((id) => !busy.has(id) && !busy.has(`${id}_batch`)).sort();
                return { rows, idle };
            }),
            this.readSection('data volume', async () => {
                const { bsize, blocks, bfree, bavail } = await statfs(this.layout.dataDir);
                return { capacity: blocks * bsize, used: (blocks - bfree) * bsize, available: bavail * bsize };
            }),
            this.readActivity(now),
        ]);
        const inventory = this.inventory;
        const pages = Math.max(1, Math.ceil((inventory?.desks.length ?? 0) / PAGE_SIZE));
        const page = Math.min(requestedPage, pages);
        const storage = inventory && {
            updatedAt: inventory.updatedAt,
            bytes: inventory.bytes,
            deskCount: inventory.deskCount,
            measured: inventory.desks.length,
            page,
            pages,
            desks: inventory.desks.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((desk) => ({
                ...desk,
                files: graph?.current.has(desk.rid) ? graph.fileCounts.get(desk.rid) ?? 0 : null,
            })),
        };
        return { updatedAt: now.toISOString(), counts: graph?.counts ?? null, activity, queues, volume, storage, inventoryState: this.inventoryState };
    }

    private async readActivity(now: Date) {
        const startedAt = this.activityStartedAt;
        if (startedAt === null) return null;
        const activityCutoff = now.getTime() - ACTIVITY_WINDOW_MS;
        return this.readSection('active users', async () => {
            const rows = await this.db.rows<{ count: number }>(
                'SELECT count(*) AS count FROM User WHERE last_app_visit >= :since', { since: Math.max(startedAt, activityCutoff) },
            );
            return {
                users: Number(rows[0]?.count ?? 0),
                startedAt: new Date(startedAt).toISOString(),
                partial: startedAt > activityCutoff,
            };
        });
    }
}
