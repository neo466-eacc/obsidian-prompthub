import { existsSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { isRecord, exists, forEachLineMatching, joinContentParts, parseTimestamp, parseJsonLine } from './fsx';
import { cleanPrompt } from '../core/clean';
import { UNHELPFUL_NAME, UNNAMED_PROJECT, projectLabelOf } from './project-name';

/**
 * Cursor adapter.
 *
 * Layout: ~/.cursor/projects/<slug>/agent-transcripts/<session-uuid>/<session-uuid>.jsonl
 *
 * One JSONL file per agent session, one line per turn:
 *   {"role":"user","message":{"content":[{"type":"text","text":"<user_query>…</user_query>"}]}}
 *   {"role":"assistant","message":{"content":[{"type":"text",…},{"type":"tool_use",…}]}}
 *
 * Only `role: "user"` lines carry intent. The text arrives wrapped in
 * `<user_query>`, which the cleaning layer already unwraps, and sometimes
 * prefixed with `<timestamp>`, which it strips - this adapter reads the
 * timestamp before cleaning so the value is not lost.
 *
 * Two things make this source weaker than the others, and both are handled
 * rather than hidden:
 *
 *   - **No timestamps in most files.** 28 of 44 transcripts on this machine
 *     carry no timestamp at all; the other 16 carry one on every turn. No file
 *     mixes the two. So line order is the ordering signal, and the file's mtime
 *     is the fallback clock. Session order and content are exact; wall-clock
 *     times are approximate.
 *   - **The project path is encoded, not recorded.** The directory name is the
 *     absolute path with `/` turned into `-`, which is ambiguous. It is
 *     reconstructed by resolving the longest existing prefix and taking the
 *     rest as one directory name; projects that were deleted still yield a
 *     readable name.
 */

const TIMESTAMP_RE = /<timestamp>([^<]*)<\/timestamp>/i;

/** Guard against a pathological slug consuming the whole token list per step. */
const MAX_SEGMENT_TOKENS = 6;

export interface CursorProject {
	/** Verified absolute path, or '' when it could not be reconstructed. */
	path: string;
	/** Display name: the last directory, resolved or reconstructed. */
	label: string;
}

/**
 * Recover a project path and a display name from a Cursor project slug.
 *
 * The slug is the absolute path with separators turned into `-`, which is
 * ambiguous two ways:
 *
 *   - `…-sample-sampleEngine` could be `sample/sampleEngine` or a single
 *     directory named `sample-sampleEngine`.
 *   - The encoding also collapses `_` into `-`. For example, synthetic
 *     directories `Data_Analysis_App` and `sample_info` whose slugs are
 *     `Data-Analysis-App` and `sample-info`.
 *
 * Both are settled by walking the filesystem: at each step take the longest
 * run of tokens that names something that exists, trying the literal spelling
 * before the underscore variant. Whatever is left over belongs to a project
 * that has been renamed or deleted, so it is appended as one segment to keep
 * the *name* right - but the path is reported as unknown rather than claiming
 * a location that does not exist.
 */
export function resolveCursorProject(slug: string, platform: NodeJS.Platform = process.platform, pathExists: (file: string) => boolean = existsSync): CursorProject {
	const tokens = slug.split('-').filter(Boolean);
	if (tokens.length === 0) return { path: '', label: UNNAMED_PROJECT };

	const paths = platform === 'win32' ? path.win32 : path.posix;
	const drive = platform === 'win32' && /^[A-Za-z]$/.test(tokens[0]) ? `${tokens[0].toUpperCase()}:\\` : '';
	// Drive-less Windows slugs cannot be unambiguously reconstructed (including UNC).
	if ((platform === 'win32' && !drive) || !pathExists(drive || `/${tokens[0]}`)) {
		return { path: '', label: UNHELPFUL_NAME.test(slug) ? UNNAMED_PROJECT : slug };
	}

	let current = drive;
	let index = drive ? 1 : 0;
	let verified = true;

	while (index < tokens.length) {
		let matched = 0;
		const max = Math.min(tokens.length - index, MAX_SEGMENT_TOKENS);
		for (let k = max; k >= 1; k -= 1) {
			const joined = tokens.slice(index, index + k).join('-');
			// Literal spelling first: a directory genuinely named `a-b` must win
			// over a sibling named `a_b`.
			for (const candidate of [joined, joined.replace(/-/g, '_'), joined.replace(/-/g, ' ')]) {
				const full = paths.join(current || paths.sep, candidate);
				if (pathExists(full)) {
					current = full;
					matched = k;
					break;
				}
			}
			if (matched) break;
		}
		if (matched === 0) {
			current = paths.join(current || paths.sep, tokens.slice(index).join('-'));
			verified = false;
			break;
		}
		index += matched;
	}

	const label = projectLabelOf(paths.basename(current));
	return { path: verified ? current : '', label };
}

/** The send time Cursor sometimes prefixes, in epoch ms; 0 when absent. */
export function readTimestamp(text: string): number {
	const match = TIMESTAMP_RE.exec(text);
	if (!match) return 0;
	let value = match[1].trim();
	// Date.parse treats parenthesized offsets as comments and uses the host
	// timezone. Preserve Cursor's explicit offset before parsing the date.
	const zone = /\(UTC([^)]*)\)\s*$/i.exec(value);
	if (zone) {
		const offset = /^(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/.exec(zone[1]);
		if (!offset) return 0;
		const hours = Number(offset[2] ?? 0);
		const minutes = Number(offset[3] ?? 0);
		if (hours > 23 || minutes > 59) return 0;
		const normalized = `GMT${offset[1] ?? '+'}${String(hours).padStart(2, '0')}${String(minutes).padStart(2, '0')}`;
		value = value.slice(0, zone.index) + normalized;
	}
	return parseTimestamp(value);
}

/** `<root>/projects/<slug>/agent-transcripts/<uuid>/<uuid>.jsonl` */
function slugOf(file: string): string {
	return path.basename(path.dirname(path.dirname(path.dirname(file))));
}

export class CursorAdapter implements Adapter {
	id: PlatformId = 'cursor';
	label = 'Cursor';

	/** Slug -> resolution, so a 40-file sync stats each project once. */
	private projects = new Map<string, CursorProject>();

	defaultRoot(): string {
		return path.join(os.homedir(), '.cursor');
	}

	async available(root: string): Promise<boolean> {
		return exists(path.join(root, 'projects'));
	}

	watchDirs(root: string): string[] {
		return [path.join(root, 'projects')];
	}

	async listSources(root: string): Promise<string[]> {
		const projects = path.join(root, 'projects');
		const slugs = await fsp.readdir(projects, { withFileTypes: true });

		const out: string[] = [];
		for (const slug of slugs) {
			if (!slug.isDirectory()) continue;
			const dir = path.join(projects, slug.name, 'agent-transcripts');
			let ids: string[];
			try {
				ids = await fsp.readdir(dir);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // optional transcripts
				throw err; // Partial enumeration cannot authorize orphan cleanup.
			}
			for (const id of ids) {
				const file = path.join(dir, id, `${id}.jsonl`);
				if (await exists(file)) out.push(file);
			}
		}
		out.sort();
		return out;
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const stat = await fsp.stat(file);
		return { size: stat.size, offset: stat.size, mtimeMs: stat.mtimeMs };
	}

	private projectOf(slug: string): CursorProject {
		const cached = this.projects.get(slug);
		if (cached) return cached;
		const resolved = resolveCursorProject(slug);
		this.projects.set(slug, resolved);
		return resolved;
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const stat = await fsp.stat(file);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		const sessionId = path.basename(path.dirname(file));
		const project = this.projectOf(slugOf(file));

		const prompts: ParsedSession['prompts'] = [];
		const seen = new Set<string>();
		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };
		/** Last timestamp handed out; every prompt gets a strictly larger one. */
		let last = 0;

		// Assistant turns outnumber user turns ~7:1 and carry nothing this
		// adapter reads, so they are filtered at the byte level.
		await forEachLineMatching(file, ['"role":"user"'], (line) => {
			stats.lines += 1;
			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') return;
			// The marker also matches the string inside a tool result.
			if (record.role !== 'user') return;

			const message = isRecord(record.message) ? record.message : undefined;
			if (!message) return;
			const raw = joinContentParts(message.content);
			if (!raw.trim()) return;

			// Line order is the ordering signal; a real timestamp is a bonus.
			// Taking the max keeps the sequence intact even if a timestamp is
			// out of order relative to the turn before it.
			const real = readTimestamp(raw);
			const createdAt = Math.max(real || last || stat.mtimeMs, last + 1);
			last = createdAt;

			const result = cleanPrompt(raw, ctx.clean);
			if (result.dropped) {
				stats.rejected += 1;
				const key = result.reason ?? 'unknown';
				stats.rejectReasons[key] = (stats.rejectReasons[key] ?? 0) + 1;
				return;
			}
			if (seen.has(result.text)) return;
			seen.add(result.text);

			prompts.push({ text: result.text, createdAt });
			stats.accepted += 1;
		});

		return {
			platform: this.id,
			sessionId,
			projectPath: project.path,
			projectLabel: project.path ? undefined : project.label,
			startedAt: prompts[0]?.createdAt ?? stat.mtimeMs,
			prompts,
			stats,
		};
	}
}
