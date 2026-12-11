import { parentPort, workerData } from 'node:worker_threads';

import { getAdapter } from './registry';
import type { CleanOptions } from '../core/clean';
import type { PlatformId } from '../types';

/**
 * Parsing worker.
 *
 * Decompression is CPU-bound: a real Codex install holds ~3 GB of uncompressed
 * rollout text, and one core spends ~10 s on it. The main thread cannot overlap
 * that with anything else, so the work is spread across cores here.
 *
 * Workers receive file paths, not file contents - reading happens inside the
 * worker, which keeps the message channel small and lets the OS page cache
 * serve the bytes.
 */

export interface WorkerRequest {
	id: number;
	file: string;
	platform: PlatformId;
	clean: CleanOptions;
	maxFileMb: number;
}

export type WorkerResponse =
	| { type: 'ready' }
	| { type: 'result'; id: number; ok: true; parsed: unknown }
	| { type: 'result'; id: number; ok: false; reason: string };

const port = parentPort;
if (!port) throw new Error('parse-worker must be started as a worker');

const ready = (): void => port.postMessage({ type: 'ready' } satisfies WorkerResponse);

port.on('message', (request: WorkerRequest) => {
	void (async () => {
		const adapter = getAdapter(request.platform);
		if (!adapter) {
			port.postMessage({ type: 'result', id: request.id, ok: false, reason: 'no-adapter' } satisfies WorkerResponse);
			return;
		}
		try {
			const parsed = await adapter.parse(request.file, {
				clean: request.clean,
				maxFileMb: request.maxFileMb,
			});
			if (!parsed) {
				port.postMessage({
					type: 'result',
					id: request.id,
					ok: false,
					reason: 'unreadable-or-too-large',
				} satisfies WorkerResponse);
				return;
			}
			port.postMessage({ type: 'result', id: request.id, ok: true, parsed } satisfies WorkerResponse);
		} catch (err) {
			port.postMessage({
				type: 'result',
				id: request.id,
				ok: false,
				reason: (err as Error).message,
			} satisfies WorkerResponse);
		}
	})();
});

ready();

// Keep the type import used so the bundle does not drop the module.
export type { workerData };
