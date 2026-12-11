import { existsSync } from 'node:fs';
import * as path from 'node:path';

import type { Adapter } from '../adapters/types';
import { PLATFORM_LABEL, isPlatformEnabled, platformRootOverride } from '../types';
import { t } from '../i18n';
import type { FileCursor, IndexData, PlatformId, PromptHubSettings, PromptRecord } from '../types';
import type { PlatformSummary, ProgressFn, SyncReport, SyncTask } from './sync';

/**
 * The phases around the parse loop.
 *
 * Each of these is a step with a definite input and output that does not need
 * the parse loop's state, so keeping them out of `runSync` leaves that function
 * reading as what it is: plan, parse, merge, report.
 */

/** Prompts grouped by session key; flattened into `index.prompts` on demand. */
export function groupPromptsBySession(index: IndexData): Map<string, PromptRecord[]> {
	const bySession = new Map<string, PromptRecord[]>();
	for (const prompt of index.prompts) {
		const key = `${prompt.platform}:${prompt.sessionId}`;
		const bucket = bySession.get(key);
		if (bucket) bucket.push(prompt);
		else bySession.set(key, [prompt]);
	}
	return bySession;
}

/**
 * Repair a torn index, or the damage is permanent.
 *
 * A session record and its prompts are written in two different places. If a
 * run was interrupted between them - an older build merged sessions from
 * concurrent tasks while the first batch was being written - the index ends up
 * with sessions that claim more prompts than they actually hold. Their cursors
 * are intact, so every later sync sees "unchanged" and skips the file forever.
 *
 * Dropping the cursor is the only way back: the file is re-parsed once and the
 * session is rebuilt from its source. Verified against a real damaged index:
 * 62 sessions / 380 prompts recovered this way.
 *
 * A shortfall is the signal, not emptiness - a half-written session is just as
 * stuck as an empty one, and both are repaired the same way.
 *
 * Must run before planning, or the dropped cursors are read as "unchanged".
 */
export function repairTornIndex(index: IndexData, promptsBySession: Map<string, PromptRecord[]>): number {
	let repaired = 0;
	for (const [key, session] of Object.entries(index.sessions)) {
		const claimed = session.promptCount ?? 0;
		if (claimed <= 0) continue;
		const stored = promptsBySession.get(key)?.length ?? 0;
		if (stored >= claimed) continue;
		if (!session.sourceFile) continue;
		if (index.cursors[session.sourceFile]) {
			delete index.cursors[session.sourceFile];
			repaired += 1;
		}
	}
	if (repaired > 0) {
		console.warn(`[PromptHub] 索引不一致：${repaired} 个会话缺少指令，已安排重新解析`);
	}
	return repaired;
}

export interface Plan {
	tasks: SyncTask[];
	summaries: Map<PlatformId, PlatformSummary>;
	/** Platforms whose directory existed and listed cleanly. Only these may be touched. */
	scannedPlatforms: Set<PlatformId>;
	scannedRoots: string[];
	seenFiles: Set<string>;
}

/**
 * List every enabled platform and stat every source file.
 *
 * Nothing is parsed here. Resolving the whole task list first is what gives
 * the progress bar an honest denominator - a bar that discovers its total
 * halfway through is worse than no bar at all.
 */
export async function planTasks(
	index: IndexData,
	settings: PromptHubSettings,
	adapters: Adapter[],
	report: SyncReport,
	onProgress?: ProgressFn,
): Promise<Plan> {
	const tasks: SyncTask[] = [];
	const summaries = new Map<PlatformId, PlatformSummary>();
	const scannedPlatforms = new Set<PlatformId>();
	const scannedRoots: string[] = [];
	const seenFiles = new Set<string>();

	for (const adapter of adapters) {
		if (!isPlatformEnabled(adapter.id, settings)) continue;

		const root = platformRootOverride(adapter.id, settings) || adapter.defaultRoot();
		const summary: PlatformSummary = {
			label: PLATFORM_LABEL[adapter.id] ?? adapter.label,
			available: false,
			root,
			files: 0,
			changed: 0,
			prompts: 0,
		};
		summaries.set(adapter.id, summary);

		let available = false;
		try {
			available = await adapter.available(root);
		} catch (err) {
			report.failures.push({ file: root, reason: (err as Error).message });
		}
		summary.available = available;
		if (!available) {
			onProgress?.({ done: 0, total: 0, message: t(`${summary.label}：未检测到数据目录`, `${summary.label}: no data directory`) });
			continue;
		}

		let files: string[] = [];
		let listed = true;
		try {
			files = await adapter.listSources(root, { clean: { redact: settings.redactSecrets }, maxFileMb: settings.maxFileMb });
		} catch (err) {
			listed = false;
			report.failures.push({ file: root, reason: (err as Error).message });
		}
		// A platform is only "scanned" when its directory existed and listing
		// succeeded. A disabled toggle, an unmounted drive or a thrown error all
		// leave the platform unscanned, which protects its sessions below.
		if (listed) {
			scannedPlatforms.add(adapter.id);
			scannedRoots.push(root);
		}
		summary.files = files.length;

		// Best-effort metadata warm-up (Antigravity reads its SQLite index here).
		// A failure only costs the project grouping, never the prompts, so it
		// must not abort the platform.
		if (adapter.prepare) {
			try {
				await adapter.prepare(root, { clean: { redact: settings.redactSecrets }, maxFileMb: settings.maxFileMb });
			} catch (err) {
				console.warn(`[PromptHub] ${adapter.label} metadata unavailable`, err);
			}
		}

		for (const file of files) {
			seenFiles.add(file);
			let cursor: FileCursor;
			try {
				cursor = await adapter.cursorOf(file);
			} catch (err) {
				scannedPlatforms.delete(adapter.id);
				report.failures.push({ file, reason: `stat failed: ${(err as Error).message}` });
				continue;
			}
			const previous = index.cursors[file];
			const changed = !previous || previous.size !== cursor.size || previous.mtimeMs !== cursor.mtimeMs ||
				previous.revision !== cursor.revision;
			tasks.push({ adapter, root, file, cursor, changed, summary });
		}
	}

	return { tasks, summaries, scannedPlatforms, scannedRoots, seenFiles };
}

/**
 * Keep `promptCount` honest.
 *
 * The count is what `repairTornIndex` compares against, so a record that
 * claims more prompts than the index holds would be re-queued for parsing on
 * every single sync - a file that genuinely yields nothing would be re-read
 * forever. Reconciling here means the next run only repairs damage that is
 * actually new.
 */
export function reconcilePromptCounts(index: IndexData, promptsBySession: Map<string, PromptRecord[]>): void {
	for (const [key, session] of Object.entries(index.sessions)) {
		const stored = promptsBySession.get(key)?.length ?? 0;
		if (session.promptCount !== stored) session.promptCount = stored;
	}
}

/**
 * Asset-library semantics.
 *
 * A conversation disappearing from the agent must never delete what we have
 * already collected. It is marked orphaned and kept; only the user can remove
 * it, through the "清理已失效会话" command.
 *
 * The platform guard matters as much as the marking: if a platform was not
 * scanned this run (toggle off, drive unmounted, listing threw), its sessions
 * are left completely untouched. Without that guard, flipping a toggle would
 * orphan the entire platform in one sync.
 */
export function markOrphans(
	index: IndexData,
	seenSessions: Set<string>,
	scannedPlatforms: Set<PlatformId>,
): void {
	for (const [key, session] of Object.entries(index.sessions)) {
		if (seenSessions.has(key)) continue;
		if (!scannedPlatforms.has(session.platform)) continue;
		if (!session.orphaned) {
			session.orphaned = true;
			session.orphanedAt = Date.now();
		}
	}
}

/**
 * Drop cursors for files that no longer exist.
 *
 * Codex replaces `.jsonl` with `.jsonl.zst` when a session closes, which would
 * otherwise leave a dead cursor behind forever. Only roots that were scanned
 * this run are eligible, so an unmounted drive never loses its cursors.
 */
export function pruneCursors(index: IndexData, seenFiles: Set<string>, scannedRoots: string[]): void {
	for (const file of new Set([...Object.keys(index.cursors), ...Object.keys(index.sourceSessions ?? {})])) {
		if (seenFiles.has(file)) continue;
		if (!scannedRoots.some((root) => {
			const paths = /^[A-Za-z]:|^\\\\/.test(root) ? path.win32 : path.posix;
			const relative = paths.relative(root, file);
			return !paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${paths.sep}`);
		})) continue;
		if (!existsSync(file)) {
			delete index.cursors[file];
			if (index.sourceSessions) delete index.sourceSessions[file];
		}
	}
}
