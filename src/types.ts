/**
 * PromptHub - shared data model.
 *
 * Design note: the prompt is the first-class entity, the session is only its
 * container. A prompt's identity is (platform, session, normalised text) so the
 * same question asked in two different sessions is preserved as two records -
 * that repetition is signal, not noise.
 */

export type PlatformId = 'codex' | 'claude-code' | 'antigravity' | 'cursor' | 'workbuddy' | 'opencode';

export interface PromptRecord {
	/** Stable id: hash(platform|sessionId|text). */
	id: string;
	platform: PlatformId;
	sessionId: string;
	projectPath: string;
	projectName: string;
	text: string;
	/** epoch ms */
	createdAt: number;
	/** ordinal inside the session, 1-based */
	seq: number;
	/** true when the prompt was shorter than the configured threshold */
	short: boolean;
}

export interface SessionRecord {
	/** `${platform}:${sessionId}` */
	id: string;
	platform: PlatformId;
	sessionId: string;
	title: string;
	projectPath: string;
	projectName: string;
	startedAt: number;
	endedAt: number;
	promptCount: number;
	sourceFile: string;
	/**
	 * Which provider / relay the session ran against.
	 *
	 * Codex records this itself: `session_meta.model_provider` holds the key from
	 * `config.toml`, which is what cc-switch rewrites when you switch relays.
	 * Note it is a *config key*, not a brand - several relays can share
	 * `custom`, so the raw value may cover more than one vendor.
	 */
	provider?: string;
	/**
	 * `native` - read from the agent's own metadata, trustworthy.
	 * `inferred` - deduced from a side effect (Claude Code only leaks the relay
	 * host inside API error bodies), so it can be wrong or missing.
	 */
	providerSource?: 'native' | 'inferred';
	/** Primary model the session ran on, when the agent records one. */
	model?: string;
	/** Vault-relative path of the generated markdown mirror, when written. */
	mirrorPath?: string;
	/**
	 * The source conversation no longer exists in the agent's data, but the
	 * prompts are kept: PromptHub is an asset library, not a mirror. Only the
	 * user can remove these, via the "清理已失效会话" command.
	 */
	orphaned?: boolean;
	orphanedAt?: number;
	/** epoch ms of last successful parse */
	updatedAt: number;
}

export interface FileCursor {
	size: number;
	mtimeMs: number;
	/** bytes already consumed, always on a line boundary */
	offset: number;
	/** Optional metadata revision for sources whose grouping lives in another file. */
	revision?: string;
}

export interface IndexData {
	version: number;
	generatedAt: number;
	sessions: Record<string, SessionRecord>;
	prompts: PromptRecord[];
	cursors: Record<string, FileCursor>;
	/** sessionKey -> vault-relative markdown path, used to clean up orphans. */
	mirror: Record<string, string>;
	/** Failed mirror writes survive reload; retried even when sources did not change. */
	pendingMirrors?: Record<string, string>;
	/** All sessions contributed by each parsed source, including rotated siblings. */
	sourceSessions?: Record<string, string[]>;
}

export interface PromptHubSettings {
	codexRoot: string;
	claudeRoot: string;
	antigravityRoot: string;
	cursorRoot: string;
	workbuddyRoot: string;
	opencodeRoot: string;
	enableCodex: boolean;
	enableClaudeCode: boolean;
	enableAntigravity: boolean;
	enableCursor: boolean;
	enableWorkbuddy: boolean;
	enableOpencode: boolean;
	/** Vault folder that receives the generated markdown mirror. */
	outputFolder: string;
	/** Write the markdown mirror at all (dual-write switch). */
	writeMarkdown: boolean;
	syncOnStartup: boolean;
	/** Watch the source directories and sync shortly after a prompt is written. */
	liveSync: boolean;
	/** Slide-out prompt rail pinned to a screen edge, revealed on hover. */
	hoverRail: boolean;
	hoverRailSide: 'left' | 'right';
	/** How many prompts the rail keeps in memory for instant filtering. */
	hoverRailLimit: number;
	/**
	 * Max number of ticks drawn in the collapsed outline rail.
	 *
	 * A 425-heading note produced 425 ticks, which overflowed the pane and
	 * collapsed to nothing - the rail simply vanished. Capping the count keeps
	 * it readable; the expanded list still reaches every heading.
	 */
	outlineTickLimit: number;
	/**
	 * Parse source files in worker threads.
	 *
	 * Decompression is the whole cost of a cold sync and it is CPU-bound, so
	 * spreading it across cores is the difference between a ten-second sweep and
	 * a four-second one. Off means parsing happens on the main thread, which
	 * blocks Obsidian's UI while it runs.
	 */
	parseWorkers: boolean;
	redactSecrets: boolean;
	/** Prompts shorter than this are kept but flagged. */
	minPromptChars: number;
	/** Skip source files larger than this (MB). */
	maxFileMb: number;
	/**
	 * Provider display names, one `key=name` per line.
	 *
	 * Needed because the raw value is a config key, not a brand: `custom` covers
	 * every relay that reuses that key, and `example_ai` reads like a variable
	 * name rather than a product. There is no way to recover the historical
	 * base_url - the agents never wrote it down - so this mapping is manual.
	 */
	providerAliases: string;
}

export const DEFAULT_SETTINGS: PromptHubSettings = {
	codexRoot: '',
	claudeRoot: '',
	antigravityRoot: '',
	cursorRoot: '',
	workbuddyRoot: '',
	opencodeRoot: '',
	enableCodex: true,
	enableClaudeCode: true,
	enableAntigravity: true,
	enableCursor: true,
	enableWorkbuddy: true,
	enableOpencode: true,
	outputFolder: 'PromptHub',
	writeMarkdown: true,
	syncOnStartup: true,
	liveSync: true,
	hoverRail: true,
	hoverRailSide: 'right',
	hoverRailLimit: 200,
	outlineTickLimit: 15,
	parseWorkers: true,
	redactSecrets: true,
	minPromptChars: 4,
	maxFileMb: 1024,
	providerAliases: '',
};

/**
 * Bumped whenever the index gains fields that existing rows lack.
 * On mismatch the store keeps the collected data but drops the file cursors,
 * forcing one full re-parse so old rows pick up the new fields.
 *
 * 2 - added provider / providerSource / model to sessions.
 */
// Re-read available sources once to recover legacy 8,000-character previews.
export const INDEX_VERSION = 3;

export const PLATFORM_LABEL: Record<PlatformId, string> = {
	codex: 'Codex',
	'claude-code': 'Claude Code',
	antigravity: 'Antigravity',
	cursor: 'Cursor',
	workbuddy: 'WorkBuddy',
	opencode: 'opencode',
};

export const PLATFORM_ORDER: PlatformId[] = ['codex', 'claude-code', 'antigravity', 'cursor', 'workbuddy', 'opencode'];

/**
 * One place that maps a platform to its settings. Adding a platform means
 * adding an adapter, an entry here, and nothing else - the sync loop and the
 * settings tab both read from this table instead of hard-coding ternaries.
 */
export const PLATFORM_SETTINGS: Record<
	PlatformId,
	{ enabled: (s: PromptHubSettings) => boolean; root: (s: PromptHubSettings) => string }
> = {
	codex: { enabled: (s) => s.enableCodex, root: (s) => s.codexRoot },
	'claude-code': { enabled: (s) => s.enableClaudeCode, root: (s) => s.claudeRoot },
	antigravity: { enabled: (s) => s.enableAntigravity, root: (s) => s.antigravityRoot },
	cursor: { enabled: (s) => s.enableCursor, root: (s) => s.cursorRoot },
	workbuddy: { enabled: (s) => s.enableWorkbuddy, root: (s) => s.workbuddyRoot },
	opencode: { enabled: (s) => s.enableOpencode, root: (s) => s.opencodeRoot },
};

/**
 * Turn every platform off, for tests that drive the real plugin.
 *
 * Those tests sync `allAdapters()`, so any source left enabled reads the
 * developer's own transcripts and the assertions stop being about the fixture.
 * Keep this list next to `PLATFORM_SETTINGS` above - adding a platform means
 * adding one line here, not editing every test.
 */
export function disableAllPlatforms(settings: PromptHubSettings): PromptHubSettings {
	return {
		...settings,
		enableCodex: false,
		enableClaudeCode: false,
		enableAntigravity: false,
		enableCursor: false,
		enableWorkbuddy: false,
		enableOpencode: false,
	};
}

export function isPlatformEnabled(id: PlatformId, settings: PromptHubSettings): boolean {
	return PLATFORM_SETTINGS[id]?.enabled(settings) ?? false;
}

/** Configured root, or '' to let the adapter fall back to its default. */
export function platformRootOverride(id: PlatformId, settings: PromptHubSettings): string {
	const value = PLATFORM_SETTINGS[id]?.root(settings) ?? '';
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parse `key=name` lines. Tolerant on purpose - this is a free-text setting, so
 * a stray blank line or a missing `=` must not break the whole mapping.
 */
export function parseProviderAliases(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of raw.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const eq = trimmed.indexOf('=');
		if (eq <= 0) continue;
		const key = trimmed.slice(0, eq).trim();
		const name = trimmed.slice(eq + 1).trim();
		if (key && name) out[key.toLowerCase()] = name;
	}
	return out;
}

/** Human-facing provider name: the alias when configured, otherwise the raw key. */
export function providerLabel(provider: string, aliases: Record<string, string>): string {
	return aliases[provider.toLowerCase()] ?? provider;
}
