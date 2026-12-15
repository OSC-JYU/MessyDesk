// The one place that decides whether a user may see or change a node.
//
// A node belongs to a desk when following its outgoing DERIVED_FROM and BELONGS_TO edges reaches
// a Project. The user's HAS_MEMBER role on that Project controls access.

import Boom from '@hapi/boom';
import type { ArcadeClient } from '../../platform/arcade/client.ts';
import { toRid, tryRid } from '../../platform/ids.ts';

export const PROJECT_ROLES = ['owner', 'editor', 'viewer', 'coder'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];
const EDIT_ROLES: ProjectRole[] = ['owner', 'editor'];

export interface OwnedNode {
    node: any;
    projectRid: string;
    role: ProjectRole;
}

interface MembershipEdge {
    rid: string;
    target: string;
    source: string;
    role?: string;
}

export class AccessService {
    private readonly db: ArcadeClient;
    private readonly membershipLocks = new Map<string, Promise<void>>();

    constructor(db: ArcadeClient) {
        this.db = db;
    }

    private async membershipEdges(projectRid: string, userRid: string): Promise<MembershipEdge[]> {
        return this.db.edgesOf<MembershipEdge>('out', 'HAS_MEMBER', [toRid(projectRid)], ['role'], '@in = :user', {
            user: toRid(userRid),
        });
    }

    async projectRole(projectRid: unknown, userRid: string): Promise<ProjectRole | null> {
        const project = tryRid(projectRid);
        if (!project || !userRid) return null;
        if (!await this.db.firstByRid('@rid', project, "@type = 'Project' AND _deleting IS NULL")) return null;
        const edges = await this.membershipEdges(project, userRid);
        const role = edges[0]?.role;
        return PROJECT_ROLES.includes(role as ProjectRole) ? role as ProjectRole : null;
    }

    async requireProjectRole(projectRid: unknown, userRid: string, roles: readonly ProjectRole[]): Promise<ProjectRole> {
        const role = await this.projectRole(projectRid, userRid);
        if (!role || !roles.includes(role)) throw Boom.notFound('Project not found');
        return role;
    }

    async requireEditableProject(projectRid: unknown, userRid: string): Promise<ProjectRole> {
        return this.requireProjectRole(projectRid, userRid, EDIT_ROLES);
    }

    /** The node and its project when the user has membership, otherwise null. Invalid rids give null. */
    async findOwned(rid: unknown, userRid: string): Promise<OwnedNode | null> {
        const clean = tryRid(rid);
        if (!clean || !userRid) return null;
        let projects: Array<{ rid: string }>;
        try {
            projects = await this.db.rows(`SELECT @rid AS rid FROM (TRAVERSE out() FROM ${clean} MAXDEPTH 40) WHERE @type = 'Project' AND _deleting IS NULL`);
        } catch (error) {
            if (/not found/i.test(`${(error as Error)?.message} ${(error as any)?.detail}`)) return null;
            throw error;
        }
        const membershipEdges = await this.db.edgesOf<MembershipEdge>(
            'out',
            'HAS_MEMBER',
            projects.map((project) => project.rid),
            ['role'],
            '@in = :user',
            { user: toRid(userRid) },
        );
        const membershipByProject = new Map(membershipEdges.map((edge) => [String(edge.target), edge.role]));
        const project = projects.find((candidate) => {
            const role = membershipByProject.get(String(candidate.rid));
            return PROJECT_ROLES.includes(role as ProjectRole);
        });
        if (!project) return null;
        const node = await this.db.first(`SELECT FROM ${clean}`);
        if (!node || node._deleting) return null;
        return { node, projectRid: project.rid, role: membershipByProject.get(String(project.rid)) as ProjectRole };
    }

    async canRead(rid: unknown, userRid: string): Promise<boolean> {
        return (await this.findOwned(rid, userRid)) !== null;
    }

    async canEdit(rid: unknown, userRid: string): Promise<boolean> {
        const owned = await this.findOwned(rid, userRid);
        return Boolean(owned && EDIT_ROLES.includes(owned.role));
    }

    /** Throws 404 (not 403, so other users' rids are not confirmed to exist). */
    async requireOwned(rid: unknown, userRid: string, what = 'Node'): Promise<OwnedNode> {
        const owned = await this.findOwned(rid, userRid);
        if (!owned) throw Boom.notFound(`${what} not found`);
        return owned;
    }

    async isProjectOwner(projectRid: unknown, userRid: string): Promise<boolean> {
        return (await this.projectRole(projectRid, userRid)) === 'owner';
    }

    async removeAccountMemberships(userRid: string, deleteDesk: (projectRid: string) => Promise<void>): Promise<void> {
        const user = toRid(userRid);
        const memberships = await this.db.edgesOf<MembershipEdge>('in', 'HAS_MEMBER', [user], ['role']);
        for (const project of new Set(memberships.map((edge) => edge.target))) {
            await this.withMembershipLock(project, async () => {
                if (!await this.db.firstByRid('@rid', project, "@type = 'Project'")) return;
                const edges = await this.membershipEdges(project, user);
                if (edges.some((edge) => edge.role === 'owner')) {
                    const owners = await this.db.edgesOf<MembershipEdge>('out', 'HAS_MEMBER', [project], [], "role = 'owner'");
                    if (!owners.some((owner) => owner.source !== user)) {
                        await deleteDesk(project);
                        return;
                    }
                }
                await this.syncLegacyOwner(project, user, false);
                for (const edge of edges) await this.db.sql(`DELETE FROM ${toRid(edge.rid)}`);
            });
        }
    }

    async initializeProjectOwner(projectRid: string, userRid: string): Promise<void> {
        const project = toRid(projectRid);
        const user = toRid(userRid);
        await this.db.sql(`CREATE EDGE HAS_MEMBER FROM ${project} TO ${user} IF NOT EXISTS`);
        const edges = await this.membershipEdges(project, user);
        if (!edges.length) throw Boom.internal('Could not create project membership');
        for (const edge of edges) await this.db.sql(`UPDATE ${toRid(edge.rid)} SET role = 'owner'`);
        await this.syncLegacyOwner(project, user, true);
    }

    async listProjectMembers(projectRid: unknown, actorRid: string): Promise<any[]> {
        const project = tryRid(projectRid);
        if (!project) throw Boom.notFound('Project not found');
        await this.requireProjectRole(project, actorRid, ['owner']);
        return this.readProjectMembers(project);
    }

    async addProjectMember(projectRid: unknown, email: unknown, role: unknown, actorRid: string): Promise<any[]> {
        const project = tryRid(projectRid);
        if (!project) throw Boom.notFound('Project not found');
        return this.withMembershipLock(project, async () => {
            await this.requireProjectRole(project, actorRid, ['owner']);
            const address = typeof email === 'string' ? email.trim() : '';
            if (!address || address.length > 254) throw Boom.badRequest('Enter a valid user email');
            const user = await this.db.first<{ rid: string }>('SELECT @rid AS rid FROM User WHERE id = :id AND (active IS NULL OR active = true)', { id: address });
            if (!user?.rid) throw Boom.notFound('MessyDesk user not found');
            if ((await this.membershipEdges(project, user.rid)).length) throw Boom.conflict('User is already a desk member');
            await this.assignProjectMemberRole(project, user.rid, role, true);
            return this.readProjectMembers(project);
        });
    }

    async setProjectMemberRole(projectRid: unknown, memberRid: unknown, role: unknown, actorRid: string): Promise<any[]> {
        const project = tryRid(projectRid);
        const member = tryRid(memberRid);
        if (!project) throw Boom.notFound('Project not found');
        if (!member) throw Boom.badRequest('Member must be a record ID');
        if (!PROJECT_ROLES.includes(role as ProjectRole)) throw Boom.badRequest('Invalid project role');
        return this.withMembershipLock(project, async () => {
            await this.requireProjectRole(project, actorRid, ['owner']);
            if (!await this.db.firstByRid('@rid', member, "@type = 'User' AND (active IS NULL OR active = true)")) throw Boom.notFound('Active user not found');
            await this.assignProjectMemberRole(project, member, role, false);
            return this.readProjectMembers(project);
        });
    }

    async removeProjectMember(projectRid: unknown, memberRid: unknown, actorRid: string): Promise<any[]> {
        const project = tryRid(projectRid);
        const member = tryRid(memberRid);
        if (!project) throw Boom.notFound('Project not found');
        if (!member) throw Boom.badRequest('Member must be a record ID');
        return this.withMembershipLock(project, async () => {
            await this.requireProjectRole(project, actorRid, ['owner']);
            const edges = await this.membershipEdges(project, member);
            if (!edges.length) throw Boom.notFound('Project member not found');
            if (edges.some((edge) => edge.role === 'owner')) await this.requireAnotherOwner(project, member);
            for (const edge of edges) await this.db.sql(`DELETE FROM ${toRid(edge.rid)}`);
            await this.syncLegacyOwner(project, member, false);
            return this.readProjectMembers(project);
        });
    }

    private async assignProjectMemberRole(project: string, member: string, role: unknown, allowAdd: boolean): Promise<void> {
        if (!PROJECT_ROLES.includes(role as ProjectRole)) throw Boom.badRequest('Invalid project role');
        const currentEdges = await this.membershipEdges(project, member);
        if (!currentEdges.length && !allowAdd) throw Boom.notFound('Project member not found');
        if (currentEdges.some((edge) => edge.role === 'owner') && role !== 'owner') await this.requireAnotherOwner(project, member);
        if (!currentEdges.length) await this.db.sql(`CREATE EDGE HAS_MEMBER FROM ${project} TO ${member} IF NOT EXISTS`);
        const edges = await this.membershipEdges(project, member);
        if (!edges.length) throw Boom.internal('Could not create project membership');
        for (const edge of edges) await this.db.sql(`UPDATE ${toRid(edge.rid)} SET role = :role`, { role });
        await this.syncLegacyOwner(project, member, role === 'owner');
    }

    private async withMembershipLock<T>(project: string, operation: () => Promise<T>): Promise<T> {
        const key = toRid(project);
        const previous = this.membershipLocks.get(key) || Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => { release = resolve; });
        this.membershipLocks.set(key, current);
        await previous;
        try {
            return await operation();
        } finally {
            release();
            if (this.membershipLocks.get(key) === current) this.membershipLocks.delete(key);
        }
    }

    private async readProjectMembers(project: string): Promise<any[]> {
        const edges = await this.db.edgesOf<MembershipEdge>('out', 'HAS_MEMBER', [project], ['role']);
        const roleByUser = new Map<string, string>();
        for (const edge of edges) {
            if (PROJECT_ROLES.includes(edge.role as ProjectRole)) roleByUser.set(String(edge.source), edge.role!);
        }
        const userRids = [...roleByUser.keys()];
        const users = await this.db.rowsByRids<any>('@rid AS rid, id, label', userRids, "@type = 'User'");
        const usersByRid = new Map(users.map((user) => [String(user.rid), user]));
        return userRids.flatMap((userRid) => {
            const user = usersByRid.get(userRid);
            if (!user) return [];
            return [{ rid: String(user.rid), id: user.id, label: user.label, role: roleByUser.get(userRid) }];
        }).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    }

    private async requireAnotherOwner(projectRid: string, excludedUser: string): Promise<void> {
        const owners = await this.db.edgesOf<MembershipEdge>('out', 'HAS_MEMBER', [projectRid], ['role'], "role = 'owner'");
        if (owners.filter((edge) => String(edge.source) !== String(excludedUser)).length === 0) {
            throw Boom.conflict('A desk must have at least one owner');
        }
    }

    private async syncLegacyOwner(projectRid: string, userRid: string, isOwner: boolean): Promise<void> {
        const edges = await this.db.edgesOf<MembershipEdge>('out', 'HAS_OWNER', [projectRid], [], '@in = :user', {
            user: toRid(userRid),
        });
        if (isOwner) {
            if (!edges.length) await this.db.sql(`CREATE EDGE HAS_OWNER FROM ${toRid(projectRid)} TO ${toRid(userRid)} IF NOT EXISTS`);
        } else {
            for (const edge of edges) await this.db.sql(`DELETE FROM ${toRid(edge.rid)}`);
        }
    }
}
