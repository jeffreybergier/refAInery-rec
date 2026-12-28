import {createHash} from 'node:crypto';

export const key = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
