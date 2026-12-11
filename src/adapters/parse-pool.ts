import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as timers from 'node:timers';
import { bundledWorkerSource } from './worker-source';

import type { ParsedSession } from './types';
import type { WorkerRequest, WorkerResponse } from './parse-worker';
import type { CleanOptions } from '../core/clean';
import type { PlatformId } from '../types';

/**
 * Parsing pool.
 *
 * Decompression is the whole cost of a cold sync and it is CPU-bound: the real
 * profile here is ~3 GB of uncompressed rollout text at ~440 MB/s, which is
 * ~10 s on one core and cannot overlap with anything on the main thread.
 * Spreading files across workers is therefore the only lever that scales -
 * measured 10.1 s on one thread, 4.6 s on four, 3.5 s on eight.
 *
 * Workers are created lazily and kept for the life of the plugin: spawning is
 * cheap but not free, and a sync runs every few minutes. When the pool cannot
 * be used (no `Worker` support, or the bundle is being run outside Electron)
 * the caller falls back to in-thread parsing, so this is never a hard failure.
 *
 * The invariant this class exists to hold is: **a worker is either in `idle`
 * or has in-flight jobs, never both, and a dead worker is never handed a job.**
 * Breaking either one used to hang a cold sync forever - see `onSlotFailure`.
 */

export interface PoolJob {
	file: string;
	platform: PlatformId;
}

export interface PoolOptions {
	clean: CleanOptions;
	maxFileMb: number;
}

/** Leave two cores for Obsidian itself - it renders while the sync runs. */
function defaultSize(): number {
	const cores = os.cpus()?.length ?? 2;
	return Math.max(1, Math.min(cores - 2, 8));
}

interface Pending {
	resolve: (parsed: ParsedSession | null) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof timers.setTimeout> | null;
}

/**
 * A worker plus the number of jobs it currently holds.
 *
 * The counter is what makes "busy" a fact rather than a guess. Without it the
 * pool cannot tell a genuinely idle worker from one that merely happens to be
 * in the idle array, and it will happily stack a second multi-hundred-megabyte
 * decompression onto a worker that is already saturated.
 */
interface Slot {
	worker: Worker;
	inflight: number;
	alive: boolean;
}

/**
 * How long a single file may stay in flight before the pool declares the
 * worker lost.
 *
 * This is a deadlock detector, not a performance knob: the largest real rollout
 * (~560 MB compressed) parses in ~12 s, so anything past this is a worker that
 * died without emitting `error` or `exit`. `postMessage` to a terminated
 * worker is silently discarded, so without a deadline that job's promise would
 * never settle and the sync would wait on it forever.
 */
const JOB_TIMEOUT_MS = 180_000;

export class ParsePool {
	private slots: Slot[] = [];
	private idle: Slot[] = [];
	private queue: Array<{ job: PoolJob; options: PoolOptions; pending: Pending }> = [];
	/** Job id -> pending, tagged with the slot that owns it. */
	private inflight = new Map<number, { pending: Pending; slot: Slot }>();
	private nextId = 1;
	private broken = false;
	/** Why the pool gave up, for the console. Empty while it is healthy. */
	private brokenCause = '';
	private disposed = false;

	constructor(private readonly scriptPath: string = ParsePool.defaultScriptPath(), private readonly size = defaultSize()) {}

	/**
	 * Resolve the worker bundle next to the plugin's own bundle.
	 *
	 * `__dirname` is the plugin folder at runtime; the build emits
	 * `parse-worker.js` beside `main.js` for exactly this reason.
	 */
	static defaultScriptPath(): string {
		return path.join(__dirname, 'parse-worker.js');
	}

	get enabled(): boolean {
		return !this.broken && !this.disposed;
	}

	/**
	 * Why the pool is unusable, or '' when it is fine.
	 *
	 * The reason used to be swallowed by a bare `catch`, which left "every file
	 * fell back to the main thread" with no explanation anywhere. It is only
	 * reported, never acted on: recovery is still a plugin reload, because
	 * retrying inside the scheduling loop is how the v0.9.0 deadlock happened.
	 */
	get brokenReason(): string {
		return this.broken ? (this.brokenCause || 'worker unavailable') : '';
	}

	/** How many files may be in flight at once. The sync loop sizes its window to this. */
	get concurrency(): number {
		return this.size;
	}

	/**
	 * Parse one file. Resolves to null when the file is unreadable or too large,
	 * which the caller records as a skipped file rather than a failure.
	 */
	parse(job: PoolJob, options: PoolOptions): Promise<ParsedSession | null> {
		if (!this.enabled) return Promise.reject(new Error('pool-disabled'));
		return new Promise<ParsedSession | null>((resolve, reject) => {
			this.queue.push({ job, options, pending: { resolve, reject, timer: null } });
			this.pump();
		});
	}

	private pump(): void {
		while (this.queue.length > 0) {
			let slot: Slot | null | undefined = this.idle.pop();
			if (!slot) {
				if (this.slots.length >= this.size) return;
				slot = this.spawn();
				if (!slot) {
					this.failQueue(new Error('worker-unavailable'));
					return;
				}
			}

			const item = this.queue.shift();
			if (!item) {
				// Nothing left to hand out after all - the slot stays idle.
				this.idle.push(slot);
				return;
			}

			const id = this.nextId++;
			slot.inflight += 1;
			this.inflight.set(id, { pending: item.pending, slot });
			item.pending.timer = timers.setTimeout(() => this.onJobTimeout(id, slot), JOB_TIMEOUT_MS);

			const request: WorkerRequest = {
				id,
				file: item.job.file,
				platform: item.job.platform,
				clean: item.options.clean,
				maxFileMb: item.options.maxFileMb,
			};
			try {
				slot.worker.postMessage(request);
			} catch (err) {
				// A worker that refuses a message is gone; retire it rather than
				// leaving an unanswerable promise in `inflight`.
				this.onSlotFailure(slot, err as Error);
				return;
			}
		}
	}

	/**
	 * Note the worker is deliberately NOT pushed onto `idle` here.
	 *
	 * `pump` is about to hand it a job, and a slot that is both busy and listed
	 * as idle gets picked a second time on the next iteration - which is how a
	 * single worker ended up running several multi-hundred-megabyte
	 * decompressions at once and then ran out of memory.
	 */
	private spawn(): Slot | null {
		try {
			// Only our build-time source may be executed; session content stays in messages.
			const embedded = this.scriptPath === ParsePool.defaultScriptPath() && bundledWorkerSource;
			const worker = embedded ? new Worker(embedded, { eval: true }) : new Worker(this.scriptPath);
			const slot: Slot = { worker, inflight: 0, alive: true };
			worker.on('message', (message: WorkerResponse) => this.onMessage(slot, message));
			worker.on('error', (err) => this.onSlotFailure(slot, err));
			// Exit code 0 is handled too: a worker that stops cleanly while jobs
			// are still in flight has still lost those jobs.
			worker.on('exit', (code) => this.onSlotFailure(slot, new Error(`worker exited with ${code}`)));
			// Deliberately not unref'd: a pending parse must keep the process
			// alive. Obsidian's Electron main process would otherwise exit
			// mid-sync, and the await would never resolve.
			this.slots.push(slot);
			return slot;
		} catch (err) {
			this.broken = true;
			this.brokenCause = (err as Error).message || String(err);
			return null;
		}
	}

	private onMessage(slot: Slot, message: WorkerResponse): void {
		if (message.type === 'ready') return;
		if (!slot.alive) return;

		const entry = this.inflight.get(message.id);
		if (!entry) return; // already timed out or failed - nothing left to settle
		this.inflight.delete(message.id);
		this.clearTimer(entry.pending);
		slot.inflight = Math.max(0, slot.inflight - 1);

		if (message.ok) entry.pending.resolve(message.parsed as ParsedSession);
		else if (message.reason === 'unreadable-or-too-large') entry.pending.resolve(null);
		else entry.pending.reject(new Error(message.reason));

		// Only a worker with nothing left in flight may be reused.
		if (slot.inflight === 0) this.idle.push(slot);
		this.pump();
	}

	private clearTimer(pending: Pending): void {
		if (pending.timer) {
			timers.clearTimeout(pending.timer);
			pending.timer = null;
		}
	}

	/** A job that never came back. The worker is presumed lost and retired. */
	private onJobTimeout(id: number, slot: Slot): void {
		const entry = this.inflight.get(id);
		if (!entry || entry.slot !== slot) return;
		// Keep the entry until onSlotFailure rejects it and clears its timer.
		// Deleting it first strands the very promise this watchdog must settle.
		this.onSlotFailure(slot, new Error(`parse timed out after ${JOB_TIMEOUT_MS} ms`));
	}

	/**
	 * Retire one worker.
	 *
	 * Idempotent by design: `error` and `exit` both fire for a crashed worker,
	 * and the timeout can fire on top of either. Only the failing slot's jobs are
	 * rejected - rejecting every in-flight job would turn one dead worker into a
	 * stampede of main-thread parses, which is far worse than losing one file to
	 * the caller's fallback.
	 */
	private onSlotFailure(slot: Slot, err: Error): void {
		if (!slot.alive) return;
		slot.alive = false;

		const slotIndex = this.slots.indexOf(slot);
		if (slotIndex !== -1) this.slots.splice(slotIndex, 1);

		// Remove every copy: the idle array used to accumulate duplicates of the
		// same worker, and leaving one behind means the next pump posts a job to
		// a terminated worker - which is silently dropped, so that job's promise
		// never settles and the sync waits on it forever.
		for (let i = this.idle.length - 1; i >= 0; i -= 1) {
			if (this.idle[i] === slot) this.idle.splice(i, 1);
		}

		for (const [id, entry] of [...this.inflight]) {
			if (entry.slot !== slot) continue;
			this.inflight.delete(id);
			this.clearTimer(entry.pending);
			entry.pending.reject(err);
		}

		try {
			void slot.worker.terminate();
		} catch {
			/* already gone */
		}

		if (this.disposed) return;

		if (this.slots.length === 0) {
			// Nothing left to parse with. Everything queued falls back to the
			// caller's in-thread path rather than waiting for a worker that will
			// never be spawned.
			this.broken = true;
			this.brokenCause = err.message || String(err);
			this.failQueue(err);
			return;
		}
		this.pump();
	}

	private failQueue(err: Error): void {
		const queued = this.queue;
		this.queue = [];
		for (const item of queued) {
			this.clearTimer(item.pending);
			item.pending.reject(err);
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.failQueue(new Error('pool-disposed'));

		for (const [id, entry] of [...this.inflight]) {
			this.inflight.delete(id);
			this.clearTimer(entry.pending);
			entry.pending.reject(new Error('pool-disposed'));
		}

		const slots = this.slots;
		this.slots = [];
		this.idle = [];
		for (const slot of slots) slot.alive = false;
		await Promise.all(slots.map((s) => s.worker.terminate().catch(() => undefined)));
	}
}
