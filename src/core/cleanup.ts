import type { IndexData, SessionRecord } from '../types';
import { vaultRelativePath } from './vault-path';

/** Host supplies a recoverable trash operation, never permanent deletion. */
export interface RemovableAdapter {
	exists(path: string): Promise<boolean>;
	trash(path: string): Promise<void>;
}

export interface CleanupResult {
	removedNotes: number;
	removedSessions: number;
	failures: Array<{ sessionId: string; path: string; reason: string }>;
}

/** Explicit cleanup only. Failed notes keep their complete index entry for retry. */
export async function removeOrphanSessions(
	adapter: RemovableAdapter,
	index: IndexData,
	orphans: SessionRecord[],
): Promise<CleanupResult> {
	const result: CleanupResult = { removedNotes: 0, removedSessions: 0, failures: [] };
	const removed = new Set<string>();
	for (const requested of orphans) {
		const session = index.sessions[requested.id];
		if (!session?.orphaned || removed.has(session.id)) continue;
		const paths = [...new Set([index.mirror[session.id], session.mirrorPath].filter((p): p is string => !!p))];
		try {
			for (const path of paths) {
				vaultRelativePath(path);
				if (await adapter.exists(path)) {
					await adapter.trash(path);
					result.removedNotes++;
				}
			}
		} catch (err) {
			result.failures.push({ sessionId: session.id, path: paths.join(', '), reason: (err as Error).message });
			continue;
		}
		removed.add(session.id);
		delete index.mirror[session.id];
		if (index.pendingMirrors) delete index.pendingMirrors[session.id];
		delete index.sessions[session.id];
		result.removedSessions++;
	}
	index.prompts = index.prompts.filter((p) => !removed.has(`${p.platform}:${p.sessionId}`));
	for (const [file, keys] of Object.entries(index.sourceSessions ?? {})) {
		index.sourceSessions![file] = keys.filter((key) => !removed.has(key));
	}
	return result;
}
