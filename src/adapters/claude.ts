import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { isRecord, exists, forEachLine, forEachLineMatching, joinContentParts, parseTimestamp, parseJsonLine, walkFiles } from './fsx';
import { cleanPrompt } from '../core/clean';

/**
 * Claude Code adapter.
 *
 * Layout: ~/.claude/projects/<slugified-cwd>/<session-uuid>.jsonl
 * One JSONL file per session; every line is an event. Only `type: "user"`
 * lines from a human carry intent:
 *   - isSidechain: sub-agent chatter, never a human prompt
 *   - isMeta: bookkeeping entries
 *   - origin.kind: "human" for typed input
 *
 * The directory slug is ambiguous (path separators and literal dashes both
 * become "-"), so it is kept only as a display fallback; `cwd` on each record
 * is the authoritative project path.
 *
 * ~/.claude/history.jsonl is a global prompt log but duplicates what the
 * session files already contain, so v1 ignores it.
 */
/**
 * Relay host recovery for Claude Code.
 *
 * Claude Code never records `ANTHROPIC_BASE_URL` in a session file - not at the
 * top level, not per message. The one place a relay names itself is the API
 * error body: when a relay sits behind Cloudflare and the origin fails, the
 * error JSON that Claude Code persists contains
 *   {"ray_id":"…","zone":"relay.example.invalid","cloudflare_error":true}
 *
 * So this is a side channel, not a field. It only fires for sessions that hit
 * an error, which is why every value it produces is tagged `inferred`. The
 * `ray_id` requirement keeps it from matching a user who merely pasted an error
 * message into the chat.
 */
const RELAY_ZONE_RE = /"zone"\s*:\s*"([^"\\]{3,80})"/;

export function sniffRelayHost(line: string): string {
	if (!line.includes('zone') || !line.includes('ray_id')) return '';
	// The error body is stored as a *string* field, so its quotes arrive
	// escaped on disk: `\"zone\":\"relay.example.invalid\"`. Unescape before matching,
	// otherwise the regex never fires on real data.
	const text = line.includes('\\"') ? line.replace(/\\"/g, '"') : line;
	const match = RELAY_ZONE_RE.exec(text);
	return match ? match[1].trim() : '';
}

/**
 * Claude Code keeps `~/.claude/history.jsonl`: one line per submitted input,
 * across all projects, independent of the conversation files. Those files get
 * deleted (project removed, cleanup, reinstall) but the history entries stay -
 * a history entry may remain after its conversation file is removed. A
 * file-only adapter would not discover those retained user prompts.
 *
 * So this is a second source, not a duplicate: entries whose session file still
 * exists are skipped, because the conversation file is richer.
 */
const PASTED_PLACEHOLDER = /^\[Pasted text #\d+ \+\d+ lines?\]$/i;

/** `pastedContents` is a Python repr, not JSON - single quotes, backslash escapes. */
function unescapePython(text: string): string {
	return text.replace(/\\(.)/g, (_match, ch: string) => {
		switch (ch) {
			case 'n':
				return '\n';
			case 't':
				return '\t';
			case 'r':
				return '\r';
			case '\\':
				return '\\';
			default:
				return ch;
		}
	});
}

export function parsePastedContents(raw: string): string {
	if (!raw || raw === '{}') return '';
	const parts: string[] = [];
	const re = /'content':\s*'((?:[^'\\]|\\.)*)'/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(raw)) !== null) {
		const text = unescapePython(match[1]).trim();
		if (text) parts.push(text);
	}
	return parts.join('\n\n');
}

export class ClaudeCodeAdapter implements Adapter {
	id: PlatformId = 'claude-code';
	label = 'Claude Code';
	private historyCache: { key: string; sessions: ParsedSession[] } | null = null;

	defaultRoot(): string {
		return process.env.CLAUDE_CONFIG_DIR?.trim() ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
	}

	async available(root: string): Promise<boolean> {
		return (await exists(path.join(root, 'projects'))) || (await exists(path.join(root, 'history.jsonl')));
	}

	watchDirs(root: string): string[] {
		// The global history sits beside projects and can outlive that directory.
		return [root];
	}

	async listSources(root: string): Promise<string[]> {
		const dir = path.join(root, 'projects');
		if (!(await exists(dir))) return [];
		return walkFiles(dir, (name) => name.endsWith('.jsonl'), 3);
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const stat = await fsp.stat(file);
		return { size: stat.size, mtimeMs: stat.mtimeMs, offset: stat.size };
	}

	/**
	 * Recover prompts whose conversation file is gone. Only sessions with no
	 * file on disk are returned, so nothing is counted twice.
	 */
	async extraSessions(root: string, ctx: ParseContext): Promise<ParsedSession[]> {
		const historyFile = path.join(root, 'history.jsonl');
		if (!(await exists(historyFile))) return [];
		const before = await fsp.stat(historyFile);
		if (before.size > ctx.maxFileMb * 1024 * 1024) throw new Error('Claude 历史文件超过大小限制，保留已有资产');

		const onDisk = new Set<string>();
		for (const source of await this.listSources(root)) {
			onDisk.add(path.basename(source).replace(/\.jsonl$/, ''));
		}

		const stamp = (stat: typeof before) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		const key = JSON.stringify([path.resolve(historyFile), stamp(before), [...onDisk].sort(), ctx.clean.redact]);
		if (this.historyCache?.key === key) return this.historyCache.sessions;

		const buckets = new Map<string, { projectPath: string; prompts: ParsedSession['prompts'] }>();
		const seen = new Set<string>();

		await forEachLine(historyFile, (line) => {
			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') return;

			const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
			if (!sessionId || onDisk.has(sessionId)) return;

			const display = typeof record.display === 'string' ? record.display : '';
			const pasted = typeof record.pastedContents === 'string' ? record.pastedContents : '';
			// The placeholder itself carries no intent; the real text is in
			// pastedContents, which is a Python repr rather than JSON.
			const raw = PASTED_PLACEHOLDER.test(display.trim()) ? parsePastedContents(pasted) : display;
			if (!raw.trim()) return;

			const result = cleanPrompt(raw, ctx.clean);
			if (result.dropped) return;

			const dedupeKey = `${sessionId}\u0000${result.text}`;
			if (seen.has(dedupeKey)) return;
			seen.add(dedupeKey);

			let bucket = buckets.get(sessionId);
			if (!bucket) {
				bucket = {
					projectPath: typeof record.project === 'string' ? record.project : '',
					prompts: [],
				};
				buckets.set(sessionId, bucket);
			}
			bucket.prompts.push({
				text: result.text,
				createdAt: parseTimestamp(Number(record.timestamp)),
			});
		});

		const out: ParsedSession[] = [];
		for (const [sessionId, bucket] of buckets) {
			if (bucket.prompts.length === 0) continue;
			bucket.prompts.sort((a, b) => a.createdAt - b.createdAt);
			out.push({
				platform: this.id,
				sessionId,
				projectPath: bucket.projectPath,
				startedAt: bucket.prompts[0].createdAt,
				prompts: bucket.prompts,
				stats: {
					lines: bucket.prompts.length,
					accepted: bucket.prompts.length,
					rejected: 0,
					rejectReasons: { 'history-only': 1 },
				},
			});
		}
		if (stamp(before) !== stamp(await fsp.stat(historyFile))) throw new Error('Claude 历史在读取中变化，等待重试');
		this.historyCache = { key, sessions: out };
		return out;
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const stat = await fsp.stat(file);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		const slug = path.basename(path.dirname(file));
		let sessionId = '';
		let projectPath = '';
		let startedAt = 0;
		let model = '';
		let relayHost = '';
		const prompts: ParsedSession['prompts'] = [];
		const seen = new Set<string>();
		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };

		// Two passes over the same bytes: first the rare relay signal, then the
		// records that actually carry prompts or a model. A transcript is mostly
		// tool results, so parsing everything costs far more than scanning for
		// the handful of shapes this adapter reads.
		if (!relayHost) {
			await forEachLineMatching(file, ['zone'], (line) => {
				if (relayHost) return;
				const host = sniffRelayHost(line);
				if (host) relayHost = host;
			});
		}

		await forEachLineMatching(file, ['"type":"user"', '"type":"assistant"', '"model":"'], (line) => {
			stats.lines += 1;

			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') return;

			if (!model) {
				const message = isRecord(record.message) ? record.message : undefined;
				const candidate = message?.model;
				// `<synthetic>` is Claude Code's own filler for locally generated
				// turns (interrupts, errors) and says nothing about the provider.
				if (typeof candidate === 'string' && candidate && !candidate.startsWith('<')) {
					model = candidate;
				}
			}

			if (record.type !== 'user') return;

			if (record.isSidechain === true || record.isMeta === true) {
				stats.rejected += 1;
				stats.rejectReasons['sidechain-or-meta'] = (stats.rejectReasons['sidechain-or-meta'] ?? 0) + 1;
				return;
			}

			const origin = record.origin;
			if (isRecord(origin) && origin.kind && origin.kind !== 'human') {
				stats.rejected += 1;
				stats.rejectReasons['non-human-origin'] = (stats.rejectReasons['non-human-origin'] ?? 0) + 1;
				return;
			}

			const message = isRecord(record.message) ? record.message : undefined;
			if (!message) return;
			const raw = joinContentParts(message.content);
			if (!raw) return;

			if (!sessionId && typeof record.sessionId === 'string') sessionId = record.sessionId;
			if (!projectPath && typeof record.cwd === 'string') projectPath = record.cwd;
			const ts = parseTimestamp(record.timestamp);
			if (!startedAt && ts) startedAt = ts;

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

		if (!sessionId) sessionId = path.basename(file).replace(/\.jsonl$/, '');
		if (!startedAt) startedAt = prompts[0]?.createdAt ?? stat.mtimeMs;

		return {
			platform: this.id,
			sessionId,
			projectPath,
			projectLabel: slug.replace(/^-/, ''),
			startedAt,
			prompts,
			stats,
			provider: relayHost || undefined,
			providerSource: relayHost ? 'inferred' : undefined,
			model: model || undefined,
		};
	}
}
