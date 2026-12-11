import { createHash } from 'node:crypto';

export function sha256(input: string): string {
	return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function promptId(platform: string, sessionId: string, text: string): string {
	return sha256(`${platform}\u0000${sessionId}\u0000${text}`).slice(0, 20);
}

export function shortHash(input: string, len = 8): string {
	return sha256(input).slice(0, len);
}
