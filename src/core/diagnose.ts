import type { Adapter } from '../adapters/types';
import { PLATFORM_LABEL, platformRootOverride, type IndexData, type PlatformId, type PromptHubSettings } from '../types';

/** One platform's reconciliation result. */
export interface DiagnoseRow {
	platform: PlatformId;
	label: string;
	root: string;
	/** 'missing' = no data directory, 'error' = the scan threw, 'ok' otherwise. */
	status: 'ok' | 'missing' | 'error';
	/** Present only when status is 'error'. */
	reason?: string;
	files: number;
	sessions: number;
	prompts: number;
	/** Files on disk with no session record behind them. */
	missingFiles: number;
}

/**
 * Reconcile source files against the index without parsing transcript bodies.
 *
 * Exists because "some prompts are missing" is otherwise unanswerable: this
 * says whether the gap is real (files never collected) or just a sync that had
 * not finished when you looked. File-backed sources use a listing and stat; database-backed sources
 * may decode their session directory, under the same size budget as sync.
 *
 * Returns data, not text: this module is part of `core`, which must not depend
 * on Obsidian, and the message language comes from there. Formatting lives in
 * the caller.
 */
export async function diagnoseSources(
	index: IndexData,
	settings: PromptHubSettings,
	adapters: Adapter[],
): Promise<DiagnoseRow[]> {
	const rows: DiagnoseRow[] = [];

	for (const adapter of adapters) {
		const label = PLATFORM_LABEL[adapter.id] ?? adapter.label;
		const root = platformRootOverride(adapter.id, settings) || adapter.defaultRoot();
		const base = { platform: adapter.id, label, root };

		try {
			if (!(await adapter.available(root))) {
				rows.push({ ...base, status: 'missing', files: 0, sessions: 0, prompts: 0, missingFiles: 0 });
				continue;
			}

			const files = await adapter.listSources(root, { clean: { redact: settings.redactSecrets }, maxFileMb: settings.maxFileMb });
			const sessions = Object.values(index.sessions).filter((s) => s.platform === adapter.id);
			const prompts = index.prompts.filter((p) => p.platform === adapter.id);
			const known = new Set(sessions.map((s) => s.sourceFile));
			for (const [file, keys] of Object.entries(index.sourceSessions ?? {})) {
				if (keys.some((key) => index.sessions[key]?.platform === adapter.id)) known.add(file);
			}

			rows.push({
				...base,
				status: 'ok',
				files: files.length,
				sessions: sessions.length,
				prompts: prompts.length,
				missingFiles: files.filter((file) => !known.has(file)).length,
			});
		} catch (err) {
			rows.push({
				...base,
				status: 'error',
				reason: (err as Error).message,
				files: 0,
				sessions: 0,
				prompts: 0,
				missingFiles: 0,
			});
		}
	}

	return rows;
}
