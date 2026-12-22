import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export async function startActivityTracking(dataDir: string): Promise<number> {
    const file = path.join(dataDir, 'user-activity-started-at');
    const startedAt = Date.now();
    try {
        await writeFile(file, String(startedAt), { flag: 'wx' });
        return startedAt;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const saved = Number(await readFile(file, 'utf8'));
    if (!Number.isSafeInteger(saved) || saved <= 0 || saved > startedAt) {
        throw new Error('Invalid user activity tracking start timestamp');
    }
    return saved;
}
