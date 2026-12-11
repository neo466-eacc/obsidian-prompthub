import type { FileCursor, PlatformId } from '../types';
import type { CleanOptions } from '../core/clean';

export interface RawPrompt {
	text: string;
	createdAt: number;
}

export interface ParsedSession {
	platform: PlatformId;
	sessionId: string;
	projectPath: string;
	/** Display name when projectPath is unavailable or unhelpful. */
	projectLabel?: string;
	startedAt: number;
	prompts: RawPrompt[];
	/** Provider / relay the session ran against, when the agent records it. */
	provider?: string;
	/** `native` when read from agent metadata, `inferred` when deduced. */
	providerSource?: 'native' | 'inferred';
	/** Primary model the session ran on. */
	model?: string;
	/** Files scanned, records seen, records rejected - surfaced in the sync report. */
	stats: ParseStats;
	/** Optional cursor from the parsed snapshot, rather than an earlier planning read. */
	cursor?: FileCursor;
}

export interface ParseStats {
	lines: number;
	accepted: number;
	rejected: number;
	rejectReasons: Record<string, number>;
}

export interface ParseContext {
	clean: CleanOptions;
	maxFileMb: number;
}

export interface Adapter {
	id: PlatformId;
	/** A shared database already decoded during planning should reuse that cache. */
	parseFromPlanningCache?: boolean;
	label: string;
	/** Absolute default root for this platform on the current OS. */
	defaultRoot(): string;
	/** True when the root looks like a real installation. */
	available(root: string): Promise<boolean>;
	/** Complete listing of source files, absolute paths. Throw on partial/failed traversal. */
	listSources(root: string, ctx?: ParseContext): Promise<string[]>;
	/** Parse one source file into a single session. Returns null when unreadable. */
	parse(file: string, ctx: ParseContext): Promise<ParsedSession | null>;
	/** Cheap change check - adapters may rely on size/mtime only. */
	cursorOf(file: string): Promise<FileCursor>;
	/**
	 * Optional per-sync warm-up, called once before the file loop. Antigravity
	 * uses it to read its SQLite conversation index a single time instead of
	 * once per transcript.
	 */
	prepare?(root: string, ctx?: ParseContext): Promise<void>;
	/** Directories to watch for live updates. Defaults to the root itself. */
	watchDirs?(root: string): string[];
	/**
	 * Sessions that do not live in the per-file layout, so `listSources` cannot
	 * reach them. Claude Code keeps a global prompt log whose entries outlive the
	 * conversation files they came from; without this hook those prompts would
	 * never be collected. Called once per sync, after the file loop.
	 */
	extraSessions?(root: string, ctx: ParseContext): Promise<ParsedSession[]>;
}
