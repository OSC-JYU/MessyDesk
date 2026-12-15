import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface ApprovalTemplate {
    subject: string;
    body: string;
}

export const DEFAULT_APPROVAL_TEMPLATE: Readonly<ApprovalTemplate> = Object.freeze({
    subject: 'Your MessyDesk account is ready',
    body: 'Hello {{name}},\n\nYour MessyDesk account has been created. You can now sign in.\n\nMessyDesk team',
});

export function validateApprovalTemplate(value: unknown): ApprovalTemplate {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Template must be an object');
    const { subject, body } = value as Record<string, unknown>;
    if (typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\r\n]/.test(subject)) {
        throw new Error('Subject must be a single line of at most 200 characters');
    }
    if (typeof body !== 'string' || !body.trim() || body.length > 10000) {
        throw new Error('Message must be at most 10000 characters and cannot be empty');
    }
    return { subject: subject.trim(), body };
}

export async function readApprovalTemplate(dataDir: string): Promise<ApprovalTemplate> {
    try {
        return validateApprovalTemplate(JSON.parse(await fsp.readFile(path.join(dataDir, 'approval-email.json'), 'utf8')));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_APPROVAL_TEMPLATE };
        throw error;
    }
}

export async function writeApprovalTemplate(dataDir: string, template: ApprovalTemplate): Promise<void> {
    await fsp.mkdir(dataDir, { recursive: true });
    const target = path.join(dataDir, 'approval-email.json');
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
        await fsp.writeFile(temporary, JSON.stringify(template, null, 2), { encoding: 'utf8', flag: 'wx' });
        await fsp.rename(temporary, target);
    } catch (error) {
        await fsp.rm(temporary, { force: true });
        throw error;
    }
}
