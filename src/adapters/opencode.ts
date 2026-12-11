import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { exists, safeJsonParse } from './fsx';
import { SqliteFile, sqliteSourceKey, assertSqliteBudget } from './sqlite';
import { cleanPrompt } from '../core/clean';
import { UNHELPFUL_NAME, UNNAMED_PROJECT } from './project-name';

/**
 * opencode adapter.
 *
 * Source: <root>/opencode.db - a single SQLite database holding every project,
 * session, message and message part:
 *
 *   project(id, worktree, name, …)
 *   session(id, project_id, parent_id, directory, title, time_created,
 *           time_updated, model, …)
 *   message(id, session_id, time_created, data JSON)   data.role = user | assistant
 *   part(id, message_id, session_id, time_created, data JSON)
 *                                                      data.type = text | …
 *
 * A prompt is a `message` with `data.role === "user"`, joined to its `part`
 * rows of `data.type === "text"`.
 *
 * **This is the only source where one file holds many sessions.** The Adapter
 * interface is file-shaped (`listSources` → paths, `parse(path)` → one
 * session), so sessions are addressed as virtual paths: `<db>#<sessionId>`.
 * That is not cosmetic - `runSync` maps one source file to one session key for
 * orphan detection, so two sessions sharing a plain path would make each other
 * look deleted. The virtual path keeps them distinct, and `pruneCursors` still
 * does the right thing: a session that leaves the database stops appearing in
 * `listSources`, its virtual path is no longer "seen", the path does not exist,
 * and its cursor is dropped.
 *
 * Reading the whole database per session would be quadratic, so the decoded
 * sessions are cached per adapter instance keyed by the file's size and mtime.
 * Each worker keeps one instance, so a sync costs at most one full read per
 * worker rather than one per session.
 *
 * SQLite snapshots include committed WAL pages. Cache keys include the absolute
 * database path, file identity and WAL changes. Each parse returns its own
 * snapshot's session cursor so planning cannot mark older content as newer.
 */

/** The database file this adapter reads, inside its root. */
const DB_NAME = 'opencode.db';
/** Virtual cursor format, not bytes. Forces one repair parse of pre-WAL-cache cursors (size 0). */
const CURSOR_VERSION = 1;

/** `<db>#<sessionId>` - see the note above on why sessions need their own path. */
function splitVirtual(file: string): { db: string; sessionId: string } | null {
	const at = file.lastIndexOf('#');
	if (at <= 0 || at === file.length - 1) return null;
	return { db: file.slice(0, at), sessionId: file.slice(at + 1) };
}

/** `data` columns are TEXT, but tolerate a blob or an already-decoded object. */
function readJson(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
		return value as Record<string, unknown>;
	}
	let text: string;
	if (typeof value === 'string') text = value;
	else if (value instanceof Uint8Array) text = Buffer.from(value).toString('utf8');
	else return null;
	const parsed = safeJsonParse(text);
	return parsed;
}

function textOf(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function numberOf(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'bigint') return Number(value);
	return 0;
}

/** A session as stored, before cleaning: the texts still carry their wrappers. */
interface RawSession {
	sessionId: string;
	projectPath: string;
	projectLabel: string | undefined;
	startedAt: number;
	updatedAt: number;
	messages: Array<{ at: number; id: string; text: string }>;
}

export class OpencodeAdapter implements Adapter {
	id: PlatformId = 'opencode';
	label = 'opencode';
	parseFromPlanningCache = true;

	/** sessionId -> last activity, filled by listSources, read by cursorOf. */
	private sessionTimes = new Map<string, number>();
	/** Decoded sessions, keyed by the database's size and mtime. */
	private cache: { key: string; sessions: Map<string, RawSession> } | null = null;

	defaultRoot(): string {
		const dataRoot = process.env.XDG_DATA_HOME?.trim() ? path.resolve(process.env.XDG_DATA_HOME) : path.join(os.homedir(), '.local', 'share');
		return path.join(dataRoot, 'opencode');
	}

	async available(root: string): Promise<boolean> {
		return exists(path.join(root, DB_NAME));
	}

	watchDirs(root: string): string[] {
		return [root];
	}

	async listSources(root: string, ctx?: ParseContext): Promise<string[]> {
		const db = path.join(root, DB_NAME);
		if (!(await exists(db))) return [];

		const sessions = await this.load(db, ctx?.maxFileMb);
		const out: string[] = [];
		this.sessionTimes.clear();
		for (const [id, session] of sessions) {
			this.sessionTimes.set(id, session.updatedAt);
			out.push(`${db}#${id}`);
		}
		out.sort();
		return out;
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const parts = splitVirtual(file);
		// `size` is a format marker, not database bytes; time is per-session.
		// Legacy size-0 cursors may have advanced with stale content and must reparse once.
		return { size: CURSOR_VERSION, offset: 0, mtimeMs: parts ? (this.sessionTimes.get(parts.sessionId) ?? 0) : 0 };
	}

	/**
	 * Decode every session in the database, cached until the file changes.
	 *
	 * Only the decode is cached - the raw user-message texts, not the cleaned
	 * result. Cleaning depends on the caller's settings (redaction, minimum
	 * length), and a cache that stored one configuration would silently answer
	 * the next call with the wrong one.
	 */
	private async load(db: string, maxFileMb = Infinity): Promise<Map<string, RawSession>> {
		await assertSqliteBudget(db, maxFileMb);
		const key = await sqliteSourceKey(db);
		if (this.cache?.key === key) return this.cache.sessions;
		// Publish only a snapshot whose key stayed stable throughout decoding.
		const file = await SqliteFile.open(db, maxFileMb);
		try {
			const stat = await fsp.stat(db);

			const worktreeOf = new Map<string, string>();
			for await (const project of file.tableRowsBatched('project', true)) {
				const id = textOf(project.id);
				const worktree = textOf(project.worktree);
				if (id && worktree) worktreeOf.set(id, worktree);
			}

			// Determine eligible conversations and users before decoding any part JSON.
			const sessions = new Map<string, { projectPath: string; projectLabel: string | undefined; startedAt: number; updatedAt: number }>();
			for await (const session of file.tableRowsBatched('session', true)) {
				const id = textOf(session.id);
				if (!id || textOf(session.parent_id)) continue;
				let projectPath = textOf(session.directory) || worktreeOf.get(textOf(session.project_id)) || '';
				if (projectPath === '/') projectPath = '';
				const name = projectPath ? path.basename(projectPath) : '';
				const unhelpful = !projectPath || UNHELPFUL_NAME.test(name);
				sessions.set(id, { projectPath: unhelpful ? '' : projectPath,
					projectLabel: unhelpful ? (name ? UNNAMED_PROJECT : '未命名项目') : undefined,
					startedAt: numberOf(session.time_created) || stat.mtimeMs,
					updatedAt: numberOf(session.time_updated) || numberOf(session.time_created) });
			}
			const users = new Map<string, { sessionId: string; at: number }>();
			for await (const message of file.tableRowsBatched('message', true)) {
				const sessionId = textOf(message.session_id);
				if (!sessions.has(sessionId)) continue;
				const data = readJson(message.data);
				if (!data || data.role !== 'user') continue;
				const time = data.time;
				const created = time && typeof time === 'object' ? (time as Record<string, unknown>).created : undefined;
				users.set(textOf(message.id), { sessionId, at: numberOf(message.time_created) || numberOf(created) });
			}

			// messageId -> text parts, in the order the model saw them.
			const partsByMessage = new Map<string, Array<{ at: number; id: string; text: string }>>();
			for await (const part of file.tableRowsBatched('part', true)) {
				const messageId = textOf(part.message_id);
				if (!users.has(messageId)) continue;
				const data = readJson(part.data);
				if (!data || data.type !== 'text') continue;
				const text = typeof data.text === 'string' ? data.text : '';
				if (!text.trim()) continue;

				const bucket = partsByMessage.get(messageId) ?? [];
				bucket.push({ at: numberOf(part.time_created), id: textOf(part.id), text });
				partsByMessage.set(messageId, bucket);
			}
			for (const bucket of partsByMessage.values()) {
				bucket.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
			}

			// sessionId -> user messages
			const usersBySession = new Map<string, Array<{ at: number; id: string; text: string }>>();
			for (const [messageId, message] of users) {
				const pieces = partsByMessage.get(messageId);
				if (!pieces?.length) continue;
				const bucket = usersBySession.get(message.sessionId) ?? [];
				bucket.push({ at: message.at, id: messageId, text: pieces.map((piece) => piece.text).join('\n') });
				usersBySession.set(message.sessionId, bucket);
			}
			const out = new Map<string, RawSession>();
			for (const [sessionId, session] of sessions) {
				out.set(sessionId, { ...session, sessionId,
					messages: (usersBySession.get(sessionId) ?? []).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)) });
			}

			if (key !== await sqliteSourceKey(db)) {
				throw new Error('opencode: database changed while decoding; retry sync');
			}
			this.cache = { key, sessions: out };
			return out;
		} finally { await file.close(); }
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const parts = splitVirtual(file);
		if (!parts) return null;

		const stat = await fsp.stat(parts.db);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		const raw = (await this.load(parts.db, ctx.maxFileMb)).get(parts.sessionId);
		if (!raw) return null;

		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };
		const seen = new Set<string>();
		const prompts: ParsedSession['prompts'] = [];

		for (const message of raw.messages) {
			stats.lines += 1;
			const result = cleanPrompt(message.text, ctx.clean);
			if (result.dropped) {
				stats.rejected += 1;
				const reason = result.reason ?? 'unknown';
				stats.rejectReasons[reason] = (stats.rejectReasons[reason] ?? 0) + 1;
				continue;
			}
			if (seen.has(result.text)) continue;
			seen.add(result.text);
			prompts.push({ text: result.text, createdAt: message.at || raw.startedAt });
			stats.accepted += 1;
		}

		return {
			platform: this.id,
			sessionId: raw.sessionId,
			projectPath: raw.projectPath,
			projectLabel: raw.projectLabel,
			startedAt: raw.startedAt,
			cursor: { size: CURSOR_VERSION, offset: 0, mtimeMs: raw.updatedAt },
			prompts,
			stats,
		};
	}
}
