import * as path from 'node:path';

import type { FileCursor, IndexData, PromptHubSettings, PromptRecord, SessionRecord } from '../types';
import { isPlatformEnabled } from '../types';
import type { Adapter, ParsedSession } from '../adapters/types';
import type { ParsePool } from '../adapters/parse-pool';
import { combineParsed } from '../adapters/merge';
import { promptId } from './hash';
import { deriveTitle, recoveredLegacyTexts } from './clean';
import { t } from '../i18n';
import { redactIndex } from './privacy';
import {
	groupPromptsBySession,
	markOrphans,
	planTasks,
	pruneCursors,
	reconcilePromptCounts,
	repairTornIndex,
} from './sync-phases';

export interface PlatformSummary {
	label: string;
	available: boolean;
	root: string;
	files: number;
	changed: number;
	prompts: number;
	/** Sessions recovered outside the per-file layout, when the adapter has any. */
	extraSessions?: number;
}

export interface SyncReport {
	startedAt: number;
	durationMs: number;
	sessions: number;
	prompts: number;
	newPrompts: number;
	changedFiles: number;
	/** Sessions found with a cursor but no prompts, re-queued for parsing. */
	repairedSessions: number;
	parseFallbacks: number;
	failures: Array<{ file: string; reason: string }>;
	platforms: PlatformSummary[];
}

export type ProgressFn = (progress: SyncProgress) => void;

export interface SyncProgress {
	/** Files handled so far, across every platform. */
	done: number;
	/** Total files this run knows about, so the bar has a real denominator. */
	total: number;
	/** What is happening right now, for the tooltip. */
	message: string;
}

/**
 * Called after the first batch is merged, before the rest is parsed.
 * Lets the host write notes and refresh the view early - a cold vault then shows
 * content in ~2s instead of waiting ~13s for every rollout to be parsed.
 */
export type PartialFn = (sessionKeys: string[]) => Promise<void>;

/** One file waiting to be parsed, resolved during the planning phase. */
export interface SyncTask {
	adapter: Adapter;
	root: string;
	file: string;
	cursor: FileCursor;
	changed: boolean;
	summary: PlatformSummary;
}

/**
 * First-batch sizing.
 *
 * Counting files does not work here: on this machine the 40 newest rollouts
 * took 8.6s because recent sessions are the big, still-growing ones. A time
 * budget is the only honest limit - the user cares about wall-clock, not how
 * many files happened to fit.
 *
 * The minimum guards the opposite failure: one 500ms file would otherwise be
 * the whole first screen. The maximum bounds it when files are tiny.
 */
const FIRST_BATCH_BUDGET_MS = 1500;
const FIRST_BATCH_MIN_FILES = 10;
const FIRST_BATCH_MAX_FILES = 60;

/**
 * How many files to parse at once.
 *
 * A rollout costs mostly IO and decompression waiting, so overlapping reads is
 * where the wall-clock win is. Four is deliberately modest: more streams mean
 * more memory, and zstd decompression itself is CPU-bound and cannot overlap.
 */
const PARSE_CONCURRENCY = 4;

function projectNameOf(session: ParsedSession): string {
	if (session.projectPath) return path.basename(session.projectPath) || session.projectPath;
	return session.projectLabel ?? 'unknown';
}

function normalizeSession(session: ParsedSession): SessionRecord | null {
	if (session.prompts.length === 0) return null;
	const sorted = [...session.prompts].sort((a, b) => a.createdAt - b.createdAt);
	const first = sorted[0];
	const last = sorted[sorted.length - 1];
	return {
		id: `${session.platform}:${session.sessionId}`,
		platform: session.platform,
		sessionId: session.sessionId,
		title: deriveTitle(first.text),
		projectPath: session.projectPath,
		projectName: projectNameOf(session),
		startedAt: first.createdAt || session.startedAt,
		endedAt: last.createdAt || session.startedAt,
		promptCount: sorted.length,
		sourceFile: '',
		provider: session.provider,
		providerSource: session.providerSource,
		model: session.model,
		updatedAt: Date.now(),
	};
}

function toPromptRecords(session: ParsedSession, minChars: number): PromptRecord[] {
	const projectName = projectNameOf(session);
	const sorted = [...session.prompts].sort((a, b) => a.createdAt - b.createdAt);
	return sorted.map((prompt, index) => ({
		id: promptId(session.platform, session.sessionId, prompt.text),
		platform: session.platform,
		sessionId: session.sessionId,
		projectPath: session.projectPath,
		projectName,
		text: prompt.text,
		createdAt: prompt.createdAt,
		seq: index + 1,
		short: prompt.text.length < minChars,
	}));
}

/**
 * Merge one parsed session into the index and return its key.
 *
 * The key is what the caller records as "seen this run", and that is what
 * protects the session from being marked orphaned - so it must be returned even
 * when there was nothing new to store.
 *
 * Prompts are held in a per-session map rather than a flat array. Replacing a
 * session used to mean filtering the whole prompt list, which made a cold sync
 * O(sessions x prompts) - 258 x 3000 string comparisons, each allocating a new
 * 3000-element array. The map makes it O(1) per session; the flat array is
 * rebuilt once, right before anything reads it.
 */
function mergeSession(
	index: IndexData,
	promptsBySession: Map<string, PromptRecord[]>,
	parsed: ParsedSession,
	sourceFile: string,
	minChars: number,
): string {
	const sessionKey = `${parsed.platform}:${parsed.sessionId}`;
	const existing = promptsBySession.get(sessionKey);
	if (existing?.length) {
		const recovered = recoveredLegacyTexts(existing.map((p) => p.text), parsed.prompts.map((p) => p.text));
		const prior = index.sessions[sessionKey];
		const earliest = [parsed.startedAt, prior?.startedAt ?? 0].filter((t) => t > 0);
		parsed = combineParsed([
			{ ...parsed, startedAt: earliest.length ? Math.min(...earliest) : parsed.startedAt,
				prompts: existing.filter((p) => !recovered.has(p.text))
					.map((p) => ({ text: p.text, createdAt: p.createdAt })) },
			parsed,
		]) ?? parsed;
	}

	if (parsed.prompts.length === 0) {
		// Nothing new to index. Never drop an existing session here: the file may
		// have been rotated or replaced, and losing history is worse than showing
		// a stale entry.
		return sessionKey;
	}

	const record = normalizeSession(parsed);
	if (!record) return sessionKey;

	record.sourceFile = sourceFile;
	const prior = index.sessions[sessionKey];
	const next: SessionRecord = { ...prior, ...record };
	// Provider/model are session-level facts that a later parse may not see
	// again: Claude Code only reveals the relay on an error, so a re-parse of a
	// healthy session would otherwise erase what we knew.
	if (!record.provider && prior?.provider) {
		next.provider = prior.provider;
		next.providerSource = prior.providerSource;
	}
	if (!record.model && prior?.model) next.model = prior.model;
	delete next.orphaned;
	delete next.orphanedAt;
	const records = toPromptRecords(parsed, minChars);
	if (prior) {
		const { updatedAt: _priorTime, ...priorFacts } = prior;
		const { updatedAt: _nextTime, ...nextFacts } = next;
		if (JSON.stringify(priorFacts) === JSON.stringify(nextFacts) && JSON.stringify(existing) === JSON.stringify(records)) {
			next.updatedAt = prior.updatedAt;
		}
	}
	index.sessions[sessionKey] = next;
	promptsBySession.set(sessionKey, records);
	return sessionKey;
}

/**
 * Scans every enabled adapter and merges results into the index.
 *
 * Change detection is (size, mtime) per source file. Unchanged files cost one
 * stat call and are skipped, which matters because a real Codex install holds
 * hundreds of megabytes of rollouts.
 */
export interface SyncOptions {
	/**
	 * Worker pool for parsing. Omit to parse on the calling thread - that is
	 * what the tests do, since they run in a plain Node process where spawning
	 * the plugin's worker bundle is neither possible nor meaningful.
	 */
	pool?: ParsePool | null;
}

export async function runSync(
	index: IndexData,
	settings: PromptHubSettings,
	adapters: Adapter[],
	onProgress?: ProgressFn,
	onPartial?: PartialFn,
	options: SyncOptions = {},
): Promise<{ index: IndexData; report: SyncReport }> {
	if (settings.redactSecrets) redactIndex(index, settings.minPromptChars);
	// Older indexes only remember one source per session. Rebuild associations
	// as sources are successfully scanned; failed/disabled platforms keep cursors.
	index.sourceSessions ??= {};
	const pool = options.pool ?? null;
	const startedAt = Date.now();
	const report: SyncReport = {
		startedAt,
		durationMs: 0,
		sessions: 0,
		prompts: 0,
		newPrompts: 0,
		changedFiles: 0,
		repairedSessions: 0,
		parseFallbacks: 0,
		failures: [],
		platforms: [],
	};

	/** Sessions confirmed present this run: parsed now, or unchanged and mapped. */
	const seenSessions = new Set<string>();

	const promptsBySession = groupPromptsBySession(index);
	const flattenPrompts = (): void => {
		index.prompts = [...promptsBySession.values()].flat();
	};

	const enabled = adapters.filter((a) => isPlatformEnabled(a.id, settings));

	// ---------------------------------------------------------------------
	// Phase 1: plan.
	//
	// Repair first, then list and stat everything. Nothing is parsed here: the
	// resolved task list is what gives the bar an honest denominator.
	// ---------------------------------------------------------------------
	report.repairedSessions = repairTornIndex(index, promptsBySession);

	// Emit immediately: on a cold vault this is the first thing the user sees,
	// and a silent scan of 258 files reads as a hang.
	onProgress?.({ done: 0, total: 0, message: t('正在扫描数据目录…', 'Scanning data directories…') });

	const { tasks, summaries, scannedPlatforms, scannedRoots, seenFiles } = await planTasks(
		index,
		settings,
		adapters,
		report,
		onProgress,
	);

	const total = tasks.length;
	let done = 0;
	for (const task of tasks) {
		if (!Object.prototype.hasOwnProperty.call(index.sourceSessions, task.file)) task.changed = true;
	}

	// Unchanged files cost one stat and no parsing, so they are already done -
	// counting them up front keeps the bar honest instead of jumping at the end.
	for (const task of tasks) {
		if (task.changed) continue;
		done += 1;
		// Still present on disk, so its session must not be treated as orphaned.
		const known = index.sourceSessions[task.file] ?? [];
		for (const key of known) {
			seenSessions.add(key);
			const session = index.sessions[key];
			if (session) {
				delete session.orphaned;
				delete session.orphanedAt;
				if (!seenFiles.has(session.sourceFile)) session.sourceFile = task.file;
			}
		}
	}

	// Report the resolved denominator before parsing, including the no-op case:
	// an incremental sync that finds nothing changed should still show 70/70
	// rather than staying at "scanning".
	if (total > 0) {
		onProgress?.({ done, total, message: done >= total ? t('没有变更', 'No changes') : t('开始解析会话', 'Parsing') });
	}

	// ---------------------------------------------------------------------
	// Phase 2: parse.
	//
	// Newest first. On a cold vault the user is waiting for the sidebar to fill,
	// not for a 13-second sweep to finish, so the first batch is merged, written
	// and rendered before the rest is even read.
	// ---------------------------------------------------------------------
	const pending = tasks.filter((t) => t.changed).sort((a, b) => b.cursor.mtimeMs - a.cursor.mtimeMs);

	/**
	 * One file's parse result, held until the drain loop applies it.
	 *
	 * Parsing runs concurrently; **merging does not**. An earlier version merged
	 * inside the concurrent task, which meant `index.sessions` could gain a
	 * session while `await onPartial()` was writing the index to disk - the
	 * saved file then contained sessions whose prompts had never been
	 * flattened in. Those sessions kept their cursors, so every later sync
	 * called them "unchanged" and skipped them: 62 sessions / 380 prompts were
	 * lost that way. Keeping parse pure and merge in one place removes the race
	 * entirely instead of narrowing it.
	 */
	interface ParseOutcome {
		task: SyncTask;
		parsed: ParsedSession | null;
		failure?: string;
		fallback?: boolean;
	}

	const parseTask = async (task: SyncTask): Promise<ParseOutcome> => {
		const { adapter, file } = task;
		const parseOptions = {
			clean: { redact: settings.redactSecrets },
			maxFileMb: settings.maxFileMb,
		};
		try {
			// Worker pool when available: decompression is CPU-bound and spreading
			// it across cores is the difference between a 10 s and a 3.5 s sweep.
			// Any pool problem degrades to in-thread parsing for that file.
			if (pool && !adapter.parseFromPlanningCache) {
				let fallback = false;
				const parsed = await pool
					.parse({ file, platform: adapter.id }, parseOptions)
					.catch(() => { fallback = true; return adapter.parse(file, parseOptions); });
				return { task, parsed, fallback };
			}
			return { task, parsed: await adapter.parse(file, parseOptions) };
		} catch (err) {
			return { task, parsed: null, failure: (err as Error).message };
		}
	};

	/**
	 * Apply one parse result. Synchronous by construction - it is only ever
	 * called from the drain loop, never from a concurrent task.
	 */
	const applyOutcome = (outcome: ParseOutcome): string | null => {
		const { task, failure } = outcome;
		if (outcome.fallback) report.parseFallbacks++;
		const { file, cursor, summary } = task;
		const { parsed } = outcome;

		if (!parsed) {
			// Failed parsing is not evidence of deletion. Protect this platform's state.
			scannedPlatforms.delete(task.adapter.id);
			report.failures.push({ file, reason: failure ?? 'unreadable-or-too-large' });
			return null;
		}

		summary.changed += 1;
		report.changedFiles += 1;
		index.cursors[file] = parsed.cursor ?? cursor;

		// File-backed and extra sessions both union with already collected assets.
		const key = mergeSession(index, promptsBySession, parsed, file, settings.minPromptChars);
		index.sourceSessions![file] = [key];
		seenSessions.add(key);
		return key;
	};

	let batchKeys: string[] = [];
	let flushed = false;
	let batchStartedAt = Date.now();

	// Parse with a bounded window.
	//
	// The window is "how much decompression is running right now": one file per
	// worker when the pool is available, a small fixed number otherwise. Files
	// are launched as slots free up rather than all at once - launching all 270
	// up front made every drain iteration re-wrap every outstanding promise,
	// which is quadratic in the file count and grows with the vault.
	const windowSize = Math.max(1, pool ? pool.concurrency : PARSE_CONCURRENCY);
	let nextIndex = 0;
	/** Each entry is tagged so the settled one can be found again after a race. */
	const running: Array<{ id: number; promise: Promise<ParseOutcome> }> = [];

	const launchNext = (): void => {
		if (nextIndex >= pending.length) return;
		const task = pending[nextIndex];
		const id = nextIndex;
		nextIndex += 1;
		running.push({ id, promise: parseTask(task) });
	};

	for (let i = 0; i < windowSize && i < pending.length; i += 1) launchNext();

	// Drain: wait for whichever file lands first, merge it, report, refill.
	while (running.length > 0) {
		const settled = await Promise.race(running.map((entry) => entry.promise.then((outcome) => ({ id: entry.id, outcome }))));
		const at = running.findIndex((entry) => entry.id === settled.id);
		if (at !== -1) running.splice(at, 1);

		const key = applyOutcome(settled.outcome);
		if (key) batchKeys.push(key);

		done += 1;
		onProgress?.({ done, total, message: t('解析会话', 'Parsing sessions') });
		launchNext();

		// Hand the first batch to the host before continuing, so notes appear
		// while the remaining files are still being read. Only worth doing when
		// there is a meaningful tail left.
		//
		// Nothing can mutate the index while this awaits: every merge above ran
		// on this loop, and the concurrent tasks only hold results.
		if (!flushed && done < total) {
			const elapsed = Date.now() - batchStartedAt;
			const budgetSpent = batchKeys.length >= FIRST_BATCH_MIN_FILES && elapsed >= FIRST_BATCH_BUDGET_MS;
			if (budgetSpent || batchKeys.length >= FIRST_BATCH_MAX_FILES) {
				flattenPrompts();
				await onPartial?.(batchKeys.slice());
				batchKeys = [];
				batchStartedAt = Date.now();
				flushed = true;
			}
		}
	}

	// Sessions the per-file layout cannot reach (Claude Code's global prompt
	// log). Merged exactly like file-backed ones, so they are first-class:
	// deduped, filterable, and never treated as orphaned while present.
	for (const adapter of enabled) {
		if (!adapter.extraSessions) continue;
		const summary = summaries.get(adapter.id);
		if (!summary?.available) continue;
		const root = summary.root;

		let extras: ParsedSession[] = [];
		try {
			extras = await adapter.extraSessions(root, {
				clean: { redact: settings.redactSecrets },
				maxFileMb: settings.maxFileMb,
			});
		} catch (err) {
			scannedPlatforms.delete(adapter.id);
			report.failures.push({ file: path.join(root, 'history.jsonl'), reason: (err as Error).message });
		}
		for (const parsed of extras) {
			seenSessions.add(
				mergeSession(index, promptsBySession, parsed, path.join(root, 'history.jsonl'), settings.minPromptChars),
			);
		}
		summary.extraSessions = extras.length;
	}

	// Everything above worked on the per-session map; materialise the flat list
	// once, before anything reads it.
	flattenPrompts();

	reconcilePromptCounts(index, promptsBySession);

	for (const adapter of enabled) {
		const summary = summaries.get(adapter.id);
		if (!summary) continue;
		summary.prompts = index.prompts.filter((p) => p.platform === adapter.id).length;
		report.platforms.push(summary);
	}

	markOrphans(index, seenSessions, scannedPlatforms);
	pruneCursors(index, seenFiles, scannedRoots.filter((root) =>
		[...summaries].some(([platform, summary]) => summary.root === root && scannedPlatforms.has(platform)),
	));

	report.sessions = Object.keys(index.sessions).length;
	report.prompts = index.prompts.length;
	report.durationMs = Date.now() - startedAt;
	index.generatedAt = Date.now();

	return { index, report };
}

export function countNewPrompts(before: number, after: number): number {
	return Math.max(0, after - before);
}
