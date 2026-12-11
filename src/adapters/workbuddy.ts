import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { FileCursor, PlatformId } from '../types';
import type { Adapter, ParsedSession, ParseContext } from './types';
import { isRecord, exists, forEachLineMatching, parseTimestamp, parseJsonLine } from './fsx';
import { cleanPrompt } from '../core/clean';
import { UNHELPFUL_NAME, UNNAMED_PROJECT } from './project-name';

/**
 * WorkBuddy adapter.
 *
 * Layout: <root>/projects/<slug>/<session-uuid>.jsonl
 *
 * One JSONL file per session, one line per event. Everything this adapter
 * needs is on the `type: "message"` lines:
 *   {"type":"message","role":"user","timestamp":1796915450757,
 *    "cwd":"/Users/me/project","content":[{"type":"input_text","text":"…"}]}
 *   {"type":"message","role":"assistant", …}
 *
 * The remaining ~94% of lines are `function_call`, `function_call_result`,
 * `reasoning`, `file-history-snapshot` and `session-meta`, none of which carry
 * user intent, so they are filtered at the byte level.
 *
 * This is the best-behaved source of the four: every line has an epoch-ms
 * `timestamp`, and every user message carries the session's `cwd`. Nothing has
 * to be reconstructed or approximated - unlike Cursor, where the order comes
 * from line position and the project name from the directory slug.
 *
 * User turns are wrapped the same way the app's own chat UI sends them:
 *   <system-reminder data-role="additional-data">…</system-reminder>
 *   <user_query>the real question</user_query>
 * The cleaning layer strips the reminder and unwraps the query. Turns that are
 * *only* an injected reminder (the per-turn `user_info` / `identity_context`
 * block) clean down to nothing and are dropped, which is what should happen.
 */

/**
 * The app was renamed from WorkBuddy to WorkBuddy AI, and its data directory
 * from `~/.workbuddy` to `~/.workbuddy-ai`, with the on-disk format unchanged.
 * Both are read, so the rename does not look like data loss to anyone who has
 * been using it since before.
 */
function siblingRoot(root: string): string {
	return root.endsWith('-ai') ? root.slice(0, -3) : `${root}-ai`;
}

function rootsOf(root: string): string[] {
	const sibling = siblingRoot(root);
	if (path.resolve(sibling) === path.resolve(root)) return [root];
	return [root, sibling];
}

/**
 * `~/WorkBuddy AI/2026-11-23-13-14-44` - a scratch workspace the app creates
 * per task. Grouping by that folder name would produce one project per session
 * called `2026-11-23-13-14-44`; the parent is the meaningful name, and all of
 * them are the same place anyway.
 */
const SCRATCH_WORKSPACE = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/;

/** Every `<root>/projects/<slug>/*.jsonl` under one directory. */
async function sourcesIn(root: string): Promise<string[]> {
	const projects = path.join(root, 'projects');
	// One of the old/new installation roots may legitimately be absent.
	if (!(await exists(projects))) return [];
	const slugs = await fsp.readdir(projects, { withFileTypes: true });

	const out: string[] = [];
	for (const slug of slugs) {
		if (!slug.isDirectory()) continue;
		const dir = path.join(projects, slug.name);
		const names = await fsp.readdir(dir);
		for (const name of names) {
			if (!name.endsWith('.jsonl')) continue;
			const file = path.join(dir, name);
			if (await exists(file)) out.push(file);
		}
	}
	return out;
}

export class WorkBuddyAdapter implements Adapter {
	id: PlatformId = 'workbuddy';
	label = 'WorkBuddy';

	defaultRoot(): string {
		return path.join(os.homedir(), '.workbuddy-ai');
	}

	async available(root: string): Promise<boolean> {
		for (const candidate of rootsOf(root)) {
			if (await exists(path.join(candidate, 'projects'))) return true;
		}
		return false;
	}

	watchDirs(root: string): string[] {
		return rootsOf(root).map((candidate) => path.join(candidate, 'projects'));
	}

	async listSources(root: string): Promise<string[]> {
		const out: string[] = [];
		for (const candidate of rootsOf(root)) {
			out.push(...(await sourcesIn(candidate)));
		}
		out.sort();
		return out;
	}

	async cursorOf(file: string): Promise<FileCursor> {
		const stat = await fsp.stat(file);
		return { size: stat.size, offset: stat.size, mtimeMs: stat.mtimeMs };
	}

	async parse(file: string, ctx: ParseContext): Promise<ParsedSession | null> {
		const stat = await fsp.stat(file);
		if (stat.size > ctx.maxFileMb * 1024 * 1024) return null;

		const sessionId = path.basename(file, '.jsonl');
		const prompts: ParsedSession['prompts'] = [];
		const seen = new Set<string>();
		const stats: ParsedSession['stats'] = { lines: 0, accepted: 0, rejected: 0, rejectReasons: {} };
		let cwd = '';
		let startedAt = 0;

		await forEachLineMatching(file, ['"role":"user"'], (line) => {
			stats.lines += 1;
			const record = parseJsonLine(line);
			if (!record || typeof record !== 'object') return;
			if (record.type !== 'message' || record.role !== 'user') return;

			// Present on every user message, and the authoritative project path -
			// no slug guessing needed here.
			if (!cwd && typeof record.cwd === 'string') cwd = record.cwd;

			const parts: unknown[] = Array.isArray(record.content) ? record.content : [];
			const raw = parts
				.filter(isRecord)
				.map((part: Record<string, unknown>) => (part.type === 'input_text' && typeof part.text === 'string' ? part.text : ''))
				.join('\n');
			if (!raw.trim()) return;

			const result = cleanPrompt(raw, ctx.clean);
			if (result.dropped) {
				stats.rejected += 1;
				const key = result.reason ?? 'unknown';
				stats.rejectReasons[key] = (stats.rejectReasons[key] ?? 0) + 1;
				return;
			}
			if (seen.has(result.text)) return;
			seen.add(result.text);

			// Every line carries an epoch-ms timestamp, so unlike Cursor this
			// adapter has real times and does not need a monotonic fallback.
			const createdAt = parseTimestamp(record.timestamp) || stat.mtimeMs;
			if (!startedAt || createdAt < startedAt) startedAt = createdAt;

			prompts.push({ text: result.text, createdAt });
			stats.accepted += 1;
		});

		prompts.sort((a, b) => a.createdAt - b.createdAt);

		let projectPath = cwd;
		if (projectPath && SCRATCH_WORKSPACE.test(path.basename(projectPath))) {
			projectPath = path.dirname(projectPath);
		}
		const name = projectPath ? path.basename(projectPath) : '';
		const unhelpful = !projectPath || UNHELPFUL_NAME.test(name);

		return {
			platform: this.id,
			sessionId,
			projectPath: unhelpful ? '' : projectPath,
			projectLabel: unhelpful ? (name ? UNNAMED_PROJECT : '临时会话') : undefined,
			startedAt: prompts[0]?.createdAt || startedAt || stat.mtimeMs,
			prompts,
			stats,
		};
	}
}
