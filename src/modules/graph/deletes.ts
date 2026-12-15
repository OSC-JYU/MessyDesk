// Deletes run after the request has answered (plan/decisions.md G5): a desk of 100 000 pages with
// its outputs took 217 s to delete, past any proxy timeout.
//
// The request checks ownership, marks the node `_deleting` (desk lists and the desk graph hide it
// from then on), records it in the queue database so a restart finishes the job, and answers. The
// cascade then runs in the background and ends with an SSE event to the user:
//   { command: 'delete_finished', target, deleted }   or   { command: 'delete_failed', target, error }

import Boom from '@hapi/boom';
import type { SseHub } from '../../platform/sse/hub.ts';
import { toRid } from '../../platform/ids.ts';
import type { GraphStore } from '../../shared/graph-store.ts';
import type { AccessService } from '../access/access.ts';
import type { JobQueue } from '../queue/queue.ts';
import type { UsersService } from '../users/users.ts';
import type { GraphService } from './graph.ts';

export class BackgroundDeletes {
    private readonly running = new Map<string, Promise<void>>();
    private readonly graph: GraphService;
    private readonly store: GraphStore;
    private readonly access: AccessService;
    private readonly users: UsersService;
    private readonly queue: JobQueue;
    private readonly sse: SseHub;
    private readonly log: (message: string) => void;

    constructor(graph: GraphService, store: GraphStore, access: AccessService, users: UsersService, queue: JobQueue, sse: SseHub, log: (message: string) => void) {
        this.graph = graph;
        this.store = store;
        this.access = access;
        this.users = users;
        this.queue = queue;
        this.sse = sse;
        this.log = log;
    }

    async startAccount(rid: string, actorRid: string): Promise<void> {
        const user = await this.users.requireDeactivated(rid, actorRid);
        if (this.running.has(user)) return;
        this.queue.addPendingDelete(user, actorRid, 'account');
        this.run(user, actorRid, 'account');
    }

    pendingAccounts(): Set<string> {
        return new Set(this.queue.pendingDeletes().filter((pending) => pending.kind === 'account').map((pending) => pending.rid));
    }

    /** Checks access, hides the node and starts deleting it. Throws 404 for nodes the user cannot see. */
    async start(rid: string, userRid: string): Promise<void> {
        const target = toRid(rid);
        // A node already being deleted is gone for the user too (access hides `_deleting`).
        const owned = await this.access.findOwned(target, userRid);
        if (!owned || (owned.node['@type'] === 'Project' ? owned.role !== 'owner' : !['owner', 'editor'].includes(owned.role))) {
            throw Boom.notFound('Node not found');
        }
        if (this.running.has(target)) return;
        await this.store.setAttribute(target, '_deleting', true);
        this.queue.addPendingDelete(target, userRid);
        this.run(target, userRid);
    }

    /** Deletes that a restart interrupted. */
    resumePending(): void {
        for (const pending of this.queue.pendingDeletes()) {
            this.log(`Resuming the delete of ${pending.rid}`);
            this.run(pending.rid, pending.user_rid, pending.kind);
        }
    }

    /** Resolves when every running delete has finished (shutdown, tests). */
    async idle(): Promise<void> {
        while (this.running.size) await Promise.all([...this.running.values()]);
    }

    private async deleteAccount(target: string): Promise<number> {
        if (!await this.users.find(target)) return 0;
        let deleted = 0;
        await this.access.removeAccountMemberships(target, async (project) => {
            await this.running.get(project);
            this.queue.cancelProjectJobs(project);
            deleted += (await this.graph.deleteNode(project, target, { checked: true, accountDesk: true })).deleted;
        });
        await this.users.deleteRecord(target);
        return deleted;
    }

    private run(target: string, userRid: string, kind: 'node' | 'account' = 'node'): void {
        const work = (async () => {
            try {
                const deleted = kind === 'account' ? await this.deleteAccount(target) : (await this.graph.deleteNode(target, userRid, { checked: true })).deleted;
                this.queue.removePendingDelete(target);
                this.sse.send(userRid, { command: 'delete_finished', target, deleted, ...(kind === 'account' && { kind }) });
            } catch (error) {
                const message = (error as Error)?.message || String(error);
                this.log(`Deleting ${target} failed: ${message}`);
                this.queue.removePendingDelete(target);
                if (kind === 'node') await this.store.removeAttribute(target, '_deleting').catch(() => null);
                this.sse.send(userRid, { command: 'delete_failed', target, error: message, ...(kind === 'account' && { kind }) });
            }
        })().finally(() => this.running.delete(target));
        this.running.set(target, work);
    }
}
