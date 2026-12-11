import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { exists, forEachLine, parseTimestamp, parseJsonLine } from './fsx';
import { SqliteFile, sqliteSourceKey, type SqliteRow } from './sqlite';
import { cleanPrompt } from '../core/clean';

/**
 * Antigravity adapter.
 *
 * Layout: ~/.gemini/antigravity/
 *   brain/<conversation-id>/.system_generated/logs/transcript.jsonl
 *   conversation_summaries.db
 *
 * The transcript is plain JSONL, one line per step:
 *   { step_index, source, type, created_at, content, ... }
 *
 * `source` is the field that separates humans from the agent. Verified values:
 *   USER_EXPLICIT / USER_INPUT        a real prompt, wrapped in <USER_REQUEST>
 *   MODEL / PLANNER_RESPONSE          the assistant's answer
 *   MODEL / GENERIC                   tool calls and their output
 *   SYSTEM / ERROR_MESSAGE            stream aborts, including the
 *                                     "The stream was interrupted" notice that
 *                                     looks like a prompt but is machine text
 * Only USER_EXPLICIT + USER_INPUT is accepted. Filtering on the pair matters:
 * `type` alone would also match tool-driven bookkeeping in other builds.
 *
 * The project path is *not* in the transcript. It lives in
 * conversation_summaries.db (`workspace_uris`, a JSON array of file:// URIs),
 * which is read with the minimal SQLite reader in ./sqlite.ts. The database is
	 * loaded once per sync and cached against the database and WAL signatures.
 */

interface ConversationMeta {
	title: string;
	projectPath: string;
}

const UNKNOWN_PROJECT = '未分类项目';

/** `file:///Users/me/repo` -> `/Users/me/repo`; `file:///C:/x` -> `C:\x` on Windows. */
export function fileUriToPath(uri: string, platform: NodeJS.Platform = process.platform): string {
	if (!uri.startsWith('file://')) return uri;
	try {
		const parsed = new URL(uri);
		let pathname = decodeURIComponent(parsed.pathname);
		const host = parsed.hostname && parsed.hostname !== 'localhost' ? parsed.hostname : '';
		if (host) return platform === 'win32' ? `\\\\${host}${pathname.replace(/\//g, '\\')}` : uri;
		if (platform === 'win32') {
			if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
			return pathname.replace(/\//g, '\\');
		}
		// A foreign drive URI is not a verified POSIX filesystem location.
		return /^\/[A-Za-z]:/.test(pathname) ? uri : pathname;
	} catch {
		return '';
	}
}

/** First workspace URI of a conversation, or '' when it has none. */
function workspaceOf(row: SqliteRow): string {
	const raw = row.workspace_uris;
	if (typeof raw !== 'string' || !raw.trim()) return '';
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return '';
		for (const entry of parsed) {
			if (typeof entry !== 'string') continue;
			const resolved = fileUriToPath(entry);
			if (resolved) return resolved;
		}
	} catch {
		/* malformed column - treat as unknown */
	}
	return '';
}

/**
 * Extract the human text from an Antigravity user step.
 *
 * The wrapper is the reliable signal; `<ADDITIONAL_METADATA>` and
 * `<USER_SETTINGS_CHANGE>` blocks are stripped later by the cleaning layer.
 */
export function extractUserRequest(content: string): string {
	const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(content);
	if (match) return match[1];
	// Older/other builds may omit the wrapper; keep the raw text and let the
	// cleaning layer reject it if it turns out to be infrastructure.
	return content;
}

export class AntigravityAdapter implements Adapter {
	id: PlatformId = 'antigravity';
	label = 'Antigravity';

	private metaByRoot = new Map<string, { key: string; rows: Map<string, ConversationMeta> }>();

	defaultRoot(): string {
		return path.join(os.homedir(), '.gemini', 'antigravity');
	}

	async available(root: string): Promise<boolean> {
		return exists(path.join(root, 'brain'));
	}

	watchDirs(root: string): string[] {
		return [root]; // Includes workspace metadata and its WAL, as well as transcripts.
	}

	/**
	 * `walkFiles` skips dot-directories, and every transcript lives under
	 * `.system_generated`, so the traversal is done explicitly here.
	 */
	async listSources(root: string): Promise<string[]> {
		const brain = path.join(root, 'brain');
		const entries = await fsp.readdir(brain, { withFileTypes: true });

		const out: string[] = [];
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const file = path.join(brain, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
			if (await exists(file)) out.push(file);
		}
		out.sort();
		return out;
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const stat = await fsp.stat(file);
		return { size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size,
			revision: this.metaByRoot.get(this.rootOf(file))?.key ?? '' };
	}

	/** Cache only successful, consistent snapshots of both the main database and WAL. */
	async prepare(root: string, ctx?: ParseContext): Promise<void> {
		root = path.resolve(root);
		const file = path.join(root, 'conversation_summaries.db');
		let key: string;
		try {
			key = await sqliteSourceKey(file);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw err;
		}

		const cached = this.metaByRoot.get(root);
		if (cached && cached.key === key) return;

		const db = await SqliteFile.open(file, ctx?.maxFileMb);
		try {
			const map = new Map<string, ConversationMeta>();
			for await (const row of db.tableRowsBatched('conversation_summaries', true)) {
				const id = row.conversation_id;
				if (typeof id !== 'string' || !id) continue;
				map.set(id, {
					title: typeof row.title === 'string' ? row.title : '',
					projectPath: workspaceOf(row),
				});
			}
			if (key !== await sqliteSourceKey(file)) throw new Error('Antigravity: metadata changed while decoding; retry sync');
			this.metaByRoot.set(root, { key, rows: map });
		} finally { await db.close(); }
	}

	/** Root of the installation, derived from a transcript path. */
	private rootOf(file: string): string {
		// <root>/brain/<id>/.system_generated/logs/transcript.jsonl
		return path.resolve(path.dirname(file), '..', '..', '..', '..');
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const stat = await fsp.stat(file);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		const sessionId = path.basename(path.dirname(path.dirname(path.dirname(file))));
		const root = this.rootOf(file);
		try { await this.prepare(root, ctx); }
		catch (err) { console.warn('[PromptHub] Antigravity metadata unavailable; keeping last known grouping', err); }
		const meta = this.metaByRoot.get(root)?.rows.get(sessionId);

		const prompts: ParsedSession['prompts'] = [];
		const seen = new Set<string>();
		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };
		let startedAt = 0;
		let model = '';

		const reject = (reason: string) => {
			stats.rejected += 1;
			stats.rejectReasons[reason] = (stats.rejectReasons[reason] ?? 0) + 1;
		};

		await forEachLine(file, (line) => {
			stats.lines += 1;
			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') {
				reject('bad-json');
				return;
			}

			// Model is written on the steps that call the model, so it has to be
			// read before the user-only filter below skips them. Antigravity
			// records no provider at all - the model name is the only clue.
			if (!model && typeof record.model === 'string' && record.model) {
				model = record.model;
			}

			if (record.source !== 'USER_EXPLICIT') {
				// The assistant and the tool runner both write here; neither is
				// a prompt. Counted so the sync report stays honest.
				reject('not-user');
				return;
			}
			if (record.type !== 'USER_INPUT') {
				reject(`step:${String(record.type)}`);
				return;
			}

			const content = typeof record.content === 'string' ? record.content : '';
			const raw = extractUserRequest(content);
			if (!raw.trim()) {
				reject('empty');
				return;
			}

			const ts = parseTimestamp(record.created_at);
			if (!startedAt && ts) startedAt = ts;

			const result = cleanPrompt(raw, ctx.clean);
			if (result.dropped) {
				reject(result.reason ?? 'unknown');
				return;
			}
			if (seen.has(result.text)) {
				reject('duplicate');
				return;
			}
			seen.add(result.text);

			prompts.push({ text: result.text, createdAt: ts });
			stats.accepted += 1;
		});

		if (!startedAt) startedAt = prompts[0]?.createdAt ?? stat.mtimeMs;

		return {
			platform: this.id,
			sessionId,
			projectPath: meta?.projectPath ?? '',
			projectLabel: meta?.projectPath ? undefined : UNKNOWN_PROJECT,
			startedAt,
			cursor: { size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size,
				revision: this.metaByRoot.get(root)?.key ?? '' },
			prompts,
			stats,
			model: model || undefined,
		};
	}
}
