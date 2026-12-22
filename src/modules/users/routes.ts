import Boom from '@hapi/boom';
import type { ServerRoute } from '@hapi/hapi';
import { currentUser, requireAdmin } from '../../platform/http/auth.ts';
import type { Deps } from '../../app/deps.ts';
import { UI_LANGUAGES, validatePatch, withDefaults } from './settings.ts';
import { readApprovalTemplate, validateApprovalTemplate, writeApprovalTemplate } from '../../platform/mail/approval-template.ts';

export const MAX_PURPOSE_CHARS = 2000;

/** The purpose text of an access request: optional, a string of at most MAX_PURPOSE_CHARS. */
function purposeOf(payload: unknown): string {
    const raw = (payload as { purpose?: unknown } | null)?.purpose;
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw Boom.badRequest('purpose must be text');
    const purpose = raw.trim();
    if (purpose.length > MAX_PURPOSE_CHARS) throw Boom.badRequest(`purpose is at most ${MAX_PURPOSE_CHARS} characters`);
    return purpose;
}

export function userRoutes({ users, tokenBudget, mailer, layout, logger, deletes, sse }: Deps, trackActivity = false): ServerRoute[] {
    return [
        {
            method: 'GET',
            path: '/api/sso',
            options: { auth: false },
            handler: (request) => ({ mail: request.headers.mail, name: request.headers.displayname }),
        },
        {
            method: 'GET',
            path: '/api/me/usage',
            handler: (request) => tokenBudget.forUser(currentUser(request).rid),
        },
        {
            method: 'GET',
            path: '/api/me',
            options: { auth: 'mail', cors: { additionalHeaders: ['X-MD-App-Visit'] } },
            handler: async (request, h) => {
                const user = currentUser(request);
                const me = await users.find(user.id);
                if (!me) throw Boom.unauthorized('User not found');
                if (trackActivity && request.headers['x-md-app-visit'] === '1' && !request.headers.authorization) {
                    await users.recordAppVisit(me).catch((error) => {
                        logger.warn(`Could not record user activity: ${error}`);
                    });
                }
                return h.response({
                    rid: me.rid,
                    group: me.group,
                    access: me.access,
                    id: user.id,
                    mode: process.env.MODE || 'production',
                    settings: withDefaults(me.settings),
                }).header('cache-control', 'no-store');
            },
        },
        {
            method: 'PUT',
            path: '/api/me/settings',
            handler: async (request) => {
                let patch;
                try {
                    patch = validatePatch(request.payload);
                } catch (error) {
                    throw Boom.badRequest((error as Error).message);
                }
                return withDefaults(await users.updateSettings(currentUser(request).rid, patch));
            },
        },
        {
            method: 'GET',
            path: '/api/users',
            handler: async (request) => {
                requireAdmin(request);
                const list = await users.list();
                const pending = deletes.pendingAccounts();
                return list.map((user) => ({ ...user, deletion_pending: pending.has(user['@rid']) }));
            },
        },
        {
            method: 'PUT',
            path: '/api/users/{rid}/deactivate',
            handler: async (request) => {
                const admin = requireAdmin(request);
                await users.deactivate(request.params.rid, admin.rid, (rid) => sse.closeUser(rid), async (user) => {
                    try {
                        await mailer.notifyAccountDeactivated(user.id, user.label || '');
                    } catch (error) {
                        logger.warn(`Could not send account deactivation email: ${(error as Error).message}`);
                        throw Boom.serverUnavailable('The account is inactive, but the deactivation email could not be sent. Retry before deleting.');
                    }
                });
                return { active: false, deactivation_notified: true };
            },
        },
        {
            method: 'DELETE',
            path: '/api/users/{rid}',
            handler: async (request, h) => {
                const admin = requireAdmin(request);
                await deletes.startAccount(request.params.rid, admin.rid);
                return h.response({ status: 'accepted' }).code(202);
            },
        },
        {
            method: 'POST',
            path: '/api/users',
            handler: async (request) => {
                requireAdmin(request);
                const user = await users.create((request.payload || {}) as Record<string, unknown>);
                try {
                    const template = await readApprovalTemplate(layout.dataDir);
                    await mailer.notifyAccountCreated(user.id, user.label || '', template);
                    return { ...user, email_notification: { sent: true } };
                } catch (error) {
                    logger.warn(`Could not send account creation email: ${(error as Error).message}`);
                    return { ...user, email_notification: { sent: false } };
                }
            },
        },
        {
            method: 'GET',
            path: '/api/admin/approval-email',
            handler: async (request) => {
                requireAdmin(request);
                return readApprovalTemplate(layout.dataDir);
            },
        },
        {
            method: 'PUT',
            path: '/api/admin/approval-email',
            handler: async (request) => {
                requireAdmin(request);
                let template;
                try {
                    template = validateApprovalTemplate(request.payload);
                } catch (error) {
                    throw Boom.badRequest((error as Error).message);
                }
                await writeApprovalTemplate(layout.dataDir, template);
                return template;
            },
        },
        {
            method: 'PUT',
            path: '/api/users/{rid}/service-groups',
            handler: async (request) => {
                requireAdmin(request);
                return users.setServiceGroups(request.params.rid, (request.payload as any)?.service_groups);
            },
        },
        {
            method: 'GET',
            path: '/api/permissions/request',
            handler: async (request) => {
                requireAdmin(request);
                return users.listRequests();
            },
        },
        {
            method: 'DELETE',
            path: '/api/permissions/request/{rid}',
            handler: async (request) => {
                requireAdmin(request);
                return users.deleteRequest(request.params.rid);
            },
        },
        {
            method: 'POST',
            path: '/api/permissions/request',
            options: { auth: false },
            handler: async (request) => {
                const mail = request.headers.mail;
                if (!mail) throw Boom.badRequest('Missing user identification');
                const purpose = purposeOf(request.payload);
                const language = (request.payload as { language?: unknown } | null)?.language;
                if (typeof language !== 'string' || !UI_LANGUAGES.includes(language)) {
                    throw Boom.badRequest(`language must be one of: ${UI_LANGUAGES.join(', ')}`);
                }
                const name = String(request.headers.displayname || mail);
                await users.addRequest(String(mail), name, purpose, language);
                void mailer.notifyAccessRequest({ mail: String(mail), name, purpose });
                return { status: 'ok' };
            },
        },
    ];
}
