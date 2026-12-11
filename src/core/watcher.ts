import { watch, existsSync, type FSWatcher } from 'node:fs';
import * as timers from 'node:timers';

/**
 * Watches the agent data directories so a prompt sent in Codex or Claude Code
 * shows up in the sidebar within a couple of seconds.
 *
 * Two things matter here:
 *
 * 1. Debounce. An agent appends to its transcript on every tool call, so a
 *    single turn can fire dozens of events. Waiting for a quiet window collapses
 *    them into one sync. `maxWaitMs` caps the wait so a long turn still updates
 *    while it is running.
 *
 * 2. Never drop a flush. If a sync is already running, the flush is queued
 *    rather than discarded - otherwise the prompt that arrived during the
 *    previous sync would be lost until the next unrelated change.
 *
 * Recursive watching needs Node >= 19.1 on Linux. Where it is unavailable the
 * watcher degrades to polling, which is cheap here: a no-op sync is ~11 ms.
 */
export class SourceWatcher {
	private watchers: FSWatcher[] = [];
	private timer: ReturnType<typeof timers.setTimeout> | null = null;
	private poller: ReturnType<typeof timers.setInterval> | null = null;
	private firstPendingAt = 0;
	private busy = false;
	private rerun = false;
	private closed = false;
	private mode: 'watch' | 'poll' = 'watch';
	private discovery: ReturnType<typeof timers.setInterval> | null = null;

	constructor(
		private readonly roots: string[],
		private readonly onFlush: () => Promise<void> | void,
		private readonly debounceMs = 2000,
		private readonly maxWaitMs = 8000,
		private readonly pollMs = 15000,
	) {}

	start(): void {
		if (this.closed || this.mode === 'poll') return;
		this.closeWatchers();
		const missing = this.roots.filter((dir) => !existsSync(dir));
		if (this.discovery) timers.clearInterval(this.discovery);
		this.discovery = missing.length ? timers.setInterval(() => {
			if (missing.some((dir) => existsSync(dir))) { this.start(); this.schedule(true); }
		}, this.pollMs) : null;
		for (const dir of this.roots.filter((dir) => !missing.includes(dir))) {
			try {
				const watcher = watch(dir, { recursive: true }, (_event, filename) => {
					if (this.closed) return;
					if (filename) this.pendingCount += 1;
					this.schedule();
				});
				watcher.on('error', () => this.degrade());
				this.watchers.push(watcher);
			} catch {
				this.degrade();
				break;
			}
		}
	}

	private pendingCount = 0;

	/** Recursive watch unavailable (older Linux) - fall back to polling. */
	private degrade(): void {
		if (this.mode === 'poll' || this.closed) return;
		this.mode = 'poll';
		if (this.discovery) timers.clearInterval(this.discovery);
		this.discovery = null;
		this.closeWatchers();
		if (this.poller) timers.clearInterval(this.poller);
		this.poller = timers.setInterval(() => this.schedule(true), this.pollMs);
	}

	get watching(): boolean {
		return this.mode === 'watch' && this.watchers.length > 0;
	}

	private schedule(immediate = false): void {
		if (this.closed) return;
		if (this.busy) {
			this.rerun = true;
			return;
		}
		const now = Date.now();
		if (this.firstPendingAt === 0) this.firstPendingAt = now;

		if (this.timer) timers.clearTimeout(this.timer);

		const waited = now - this.firstPendingAt;
		const delay = immediate || waited >= this.maxWaitMs ? 0 : this.debounceMs;
		this.timer = timers.setTimeout(() => void this.flush(), delay);
	}

	private async flush(): Promise<void> {
		if (this.closed) return;
		this.timer = null;
		this.firstPendingAt = 0;
		this.pendingCount = 0;

		if (this.busy) {
			// A sync is in flight; make sure another one follows it.
			this.rerun = true;
			return;
		}

		this.busy = true;
		try {
			await this.onFlush();
		} catch (err) {
			console.error('[PromptHub] live sync failed', err);
		} finally {
			this.busy = false;
			if (this.rerun && !this.closed) {
				this.rerun = false;
				this.schedule(true);
			}
		}
	}

	close(): void {
		this.closed = true;
		if (this.discovery) timers.clearInterval(this.discovery);
		this.discovery = null;
		this.rerun = false;
		if (this.timer) timers.clearTimeout(this.timer);
		this.timer = null;
		if (this.poller) timers.clearInterval(this.poller);
		this.poller = null;
		this.closeWatchers();
	}

	private closeWatchers(): void {
		for (const watcher of this.watchers) {
			try {
				watcher.close();
			} catch {
				/* already gone */
			}
		}
		this.watchers = [];
	}
}
