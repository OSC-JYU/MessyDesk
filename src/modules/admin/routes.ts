import Boom from '@hapi/boom';
import type { ServerRoute } from '@hapi/hapi';
import { requireAdmin } from '../../platform/http/auth.ts';
import type { AdminOverview } from './overview.ts';

export function adminRoutes(overview: Pick<AdminOverview, 'snapshot'>): ServerRoute[] {
    return [{
        method: 'GET',
        path: '/api/admin/overview',
        options: { auth: 'mail' },
        handler: async (request, h) => {
            requireAdmin(request);
            const page = Number(request.query.page ?? 1);
            if (!Number.isSafeInteger(page) || page < 1) throw Boom.badRequest('Page must be a positive integer');
            return h.response(await overview.snapshot(page)).header('cache-control', 'no-store');
        },
    }];
}
