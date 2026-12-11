import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { isRecord, exists, forEachLineMatching, joinContentParts, parseTimestamp, parseJsonLine, walkFiles } from './fsx';
import { cleanPrompt } from '../core/clean';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function isRollout(name: string): boolean {
	return /^rollout-.*\.jsonl(\.zst)?$/.test(name);
}

function textFromPayload(payload: Record<string, unknown>): string {
	if (typeof payload.message === 'string') return payload.message;
	if (typeof payload.text === 'string') return payload.text;
	if (Array.isArray(payload.content)) return joinContentParts(payload.content);
	return '';
}

/**
 * Codex adapter.
 *
 * The rollout stream is the source of truth. Closed sessions are zstd-compressed
 * (`.jsonl.zst`) and in a real install they are the majority of files, so
 * streaming decompression is mandatory, not an optimisation.
 *
 * Two record shapes carry user intent and they frequently duplicate each other:
 *   - response_item / payload.type === "message" / role === "user"
 *   - event_msg     / payload.type === "user_message"
 * Both are read, cleaned, then de-duplicated by cleaned text inside the session.
 *
 * Note on scope: `~/.codex/thread_history_1.sqlite` holds a richer projection
 * (221 threads / 3332 messages here) but is ~1.1 GB and needs a native SQLite
 * driver, so v1 deliberately reads rollouts only. It is a candidate source for
 * v2 for sessions whose rollout files have already been pruned.
 */
export class CodexAdapter implements Adapter {
	id: PlatformId = 'codex';
	label = 'Codex';

	defaultRoot(): string {
		return process.env.CODEX_HOME?.trim() ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
	}

	async available(root: string): Promise<boolean> {
		return (await exists(path.join(root, 'sessions'))) || (await exists(path.join(root, 'archived_sessions')));
	}

	/** Watching the root would also pick up logs and caches; these two are it. */
	watchDirs(root: string): string[] {
		return [path.join(root, 'sessions'), path.join(root, 'archived_sessions')];
	}

	async listSources(root: string): Promise<string[]> {
		const files: string[] = [];
		for (const sub of ['sessions', 'archived_sessions']) {
			const dir = path.join(root, sub);
			if (!(await exists(dir))) continue;
			files.push(...(await walkFiles(dir, isRollout, 10)));
		}
		return files;
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const stat = await fsp.stat(file);
		return { size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size };
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const stat = await fsp.stat(file);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		let sessionId = '';
		let projectPath = '';
		let startedAt = 0;
		/**
		 * `session_meta.model_provider` is the key from `config.toml`, and that is
		 * exactly what cc-switch rewrites when you switch relays. It is the only
		 * provider signal Codex persists - the base_url itself never lands in the
		 * rollout, so a key shared by several relays (`custom`) cannot be split
		 * any further after the fact.
		 */
		let provider = '';
		let model = '';
		const prompts: ParsedSession['prompts'] = [];
		const seen = new Set<string>();
		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };

		// Only these record shapes can carry anything this adapter reads. Every
		// other line - tool output, reasoning, token counts, which is ~99.8% of
		// the bytes in a long session - is skipped at the byte level, before it
		// is ever decoded or parsed.
		await forEachLineMatching(
			file,
			['"type":"session_meta"', '"type":"turn_context"', '"role":"user"', '"type":"user_message"'],
			(line) => {
			stats.lines += 1;
			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') return;

			const type = record.type as string;
			const payload = isRecord(record.payload) ? record.payload : {};
			const ts = parseTimestamp(record.timestamp);

			if (type === 'session_meta') {
				const id = payload.id ?? payload.session_id;
				if (typeof id === 'string' && id) sessionId = id;
				const cwd = payload.cwd;
				const roots = payload.runtime_workspace_roots;
				projectPath =
					(typeof cwd === 'string' && cwd) ||
					(Array.isArray(roots) && typeof roots[0] === 'string' ? roots[0] : '') ||
					projectPath;
				if (!provider && typeof payload.model_provider === 'string') {
					provider = payload.model_provider;
				}
				if (!startedAt) startedAt = parseTimestamp(payload.timestamp) || ts;
				return;
			}

			// `turn_context` carries the model actually requested for that turn.
			// Recorded per turn, but a session rarely changes model mid-flight, so
			// the first one is a fair label for the whole session.
			if (type === 'turn_context' && !model) {
				const candidate = payload.model;
				if (typeof candidate === 'string' && candidate) model = candidate;
			}

			let raw = '';
			if (type === 'response_item') {
				if (payload.type === 'message' && payload.role === 'user') raw = textFromPayload(payload);
			} else if (type === 'event_msg') {
				if (payload.type === 'user_message') raw = textFromPayload(payload);
			} else if (type === 'user_message') {
				raw = textFromPayload(payload);
			}
			if (!raw) return;

			const result = cleanPrompt(raw, ctx.clean);
			if (result.dropped) {
				stats.rejected += 1;
				const key = result.reason ?? 'unknown';
				stats.rejectReasons[key] = (stats.rejectReasons[key] ?? 0) + 1;
				return;
			}
			if (seen.has(result.text)) return;
			seen.add(result.text);

			prompts.push({ text: result.text, createdAt: ts });
			stats.accepted += 1;
		});

		if (!sessionId) {
			const match = UUID_RE.exec(path.basename(file));
			sessionId = match ? match[0] : path.basename(file).replace(/\.jsonl(\.zst)?$/, '');
		}
		if (!startedAt) startedAt = prompts[0]?.createdAt ?? stat.mtimeMs;

		return {
			platform: this.id,
			sessionId,
			projectPath,
			startedAt,
			prompts,
			stats,
			provider: provider || undefined,
			providerSource: provider ? 'native' : undefined,
			model: model || undefined,
		};
	}
}
