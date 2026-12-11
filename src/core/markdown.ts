import type { IndexData, PromptHubSettings, PromptRecord, SessionRecord } from '../types';
import { PLATFORM_LABEL, parseProviderAliases, providerLabel } from '../types';
import { promptHeading, redactSecrets } from './clean';
import { redactedMirrorPath } from './privacy';
import { shortHash } from './hash';
import { isReservedName, vaultRelativePath } from './vault-path';

export interface MirrorResult {
	written: number;
	unchanged: number;
	removed: number;
	errors: string[];
}

/**
 * The slice of Obsidian's `DataAdapter` this module actually uses.
 *
 * Declaring it structurally instead of importing `DataAdapter` keeps the
 * rendering layer free of Obsidian: the whole file can be exercised with a
 * plain object, and the vault API can change underneath it without a compile
 * error here. Four methods, no more - a wider surface would be a promise this
 * module cannot keep.
 */
export interface VaultAdapter {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	/** Used only to remove credentials from names of existing generated notes. */
	rename?(from: string, to: string): Promise<void>;
}

const ILLEGAL = /[\\/:*?"<>|#^[\]]/g;

function pad(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

function dateStamp(ms: number): string {
	const d = new Date(ms && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : Date.now());
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function timeStamp(ms: number): string {
	const d = new Date(Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : 0);
	return `${dateStamp(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function safeName(input: string, max = 60): string {
	const cleaned = Array.from(input, (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char).join('').replace(ILLEGAL, ' ').replace(/\s+/g, ' ').trim();
	const trimmed = (cleaned.length > max ? cleaned.slice(0, max).trim() : cleaned).replace(/[. ]+$/, '');
	return trimmed ? (isReservedName(trimmed) ? `_${trimmed}` : trimmed) : 'untitled';
}

function isoOrEmpty(ms: number): string {
	return ms && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : '';
}

/** Choose a fence longer than any backtick run inside the body. */
function fenceFor(body: string): string {
	let longest = 2;
	const runs = body.match(/`+/g);
	if (runs) {
		for (const run of runs) longest = Math.max(longest, run.length);
	}
	return '`'.repeat(longest + 1);
}

/** JSON double-quoted strings are YAML-compatible; encode all YAML line breaks. */
function yamlString(value: string): string {
	return JSON.stringify(value).replace(/\u0085/g, '\\u0085').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Source metadata is text, including aliases; never allow inline Markdown. */
function metadataLiteral(value: string): string {
	const display = Array.from(value, (char) => {
		const code = char.charCodeAt(0);
		return code < 32 || code === 127 || code === 133 || code === 8232 || code === 8233
			? yamlString(char).slice(1, -1) : char;
	}).join('');
	let width = 1;
	for (const run of display.match(/`+/g) ?? []) width = Math.max(width, run.length + 1);
	const marker = '`'.repeat(width);
	return `${marker} ${display} ${marker}`;
}

function renderSession(session: SessionRecord, prompts: PromptRecord[], aliases: Record<string, string>): string {
	const fence = fenceFor(prompts.map((p) => p.text).join('\n'));
	const lines: string[] = [];

	lines.push('---');
	lines.push('prompthub: true');
	lines.push(`platform: ${yamlString(session.platform)}`);
	lines.push(`platform_label: ${yamlString(PLATFORM_LABEL[session.platform] ?? session.platform)}`);
	// Raw provider key, not the alias: the key is stable, the alias is user
	// config that may change and would otherwise rewrite every note.
	if (session.provider) {
		lines.push(`provider: ${yamlString(session.provider)}`);
		if (session.providerSource) lines.push(`provider_source: ${yamlString(session.providerSource)}`);
	}
	if (session.model) lines.push(`model: ${yamlString(session.model)}`);
	lines.push(`project: ${yamlString(session.projectName)}`);
	if (session.projectPath) lines.push(`project_path: ${yamlString(session.projectPath)}`);
	lines.push(`session_id: ${yamlString(session.sessionId)}`);
	lines.push(`started: ${isoOrEmpty(session.startedAt)}`);
	lines.push(`ended: ${isoOrEmpty(session.endedAt)}`);
	lines.push(`prompts: ${prompts.length}`);
	if (session.orphaned) {
		lines.push('orphaned: true');
		if (session.orphanedAt) lines.push(`orphaned_at: ${isoOrEmpty(session.orphanedAt)}`);
	}
	lines.push('---');
	lines.push('');

	// No H1 on purpose.
	//
	// Obsidian already shows the note's title from its filename (and the
	// "inline title" setting renders it at the top of the body), and the first
	// prompt is repeated as `## 1.` immediately below. An H1 carrying the same
	// text as both would be the third copy of one sentence, stacked.
	//
	// Dropping it also makes the outline read correctly: the panel is the main
	// way to navigate one of these notes, and with the H1 gone the top level is
	// the numbered prompt list itself - which is exactly what this file is.
	if (session.orphaned) {
		lines.push('> [!warning] 源会话已不存在');
		// Name the platform this note actually came from - a generic list would
		// be wrong for every individual note.
		lines.push(`> 这个会话已从 ${metadataLiteral(PLATFORM_LABEL[session.platform] ?? session.platform)} 中删除，但你的指令被完整保留在这里。`);
		lines.push('> 要移除它，请执行命令「PromptHub: 清理已失效会话」。');
		lines.push('');
	}
	lines.push('> [!info] 由 PromptHub 自动生成');
	lines.push(`> 来源：${metadataLiteral(session.sourceFile)}`);
	if (session.provider) {
		// Aliased here rather than in frontmatter - this line is for reading.
		const name = providerLabel(session.provider, aliases);
		const suffix =
			session.providerSource === 'inferred' ? '（推断值，可能不准确）' : '';
		lines.push(`> 供应商：${metadataLiteral(name)}${suffix}`);
	}
	if (session.model) lines.push(`> 模型：${metadataLiteral(session.model)}`);
	lines.push('> 重新同步会覆盖正文，请不要在本文件中手写内容。');
	lines.push('');

	prompts.forEach((prompt, index) => {
		// The heading is the only thing Obsidian's outline shows, so it carries
		// the instruction itself. The exact text always follows in a fence:
		// the heading is a label, the fence is the asset.
		const heading = promptHeading(prompt.text);
		lines.push(`## ${index + 1}. ${heading || `指令 ${index + 1}`}`);
		lines.push('');
		lines.push(`${fence}text`);
		lines.push(prompt.text);
		lines.push(fence);
		lines.push('');
		lines.push(`*${timeStamp(prompt.createdAt)}*`);
		lines.push('');
	});

	if (prompts.length === 0) {
		lines.push('_本会话没有可展示的用户指令。_');
		lines.push('');
	}

	return lines.join('\n');
}

async function ensureFolder(adapter: VaultAdapter, folder: string): Promise<void> {
	if (!folder) return;
	const segments = folder.split('/').filter(Boolean);
	let current = '';
	for (const segment of segments) {
		current = current ? `${current}/${segment}` : segment;
		if (!(await adapter.exists(current))) {
			await adapter.mkdir(current);
		}
	}
}

/** Scrub tracked notes even when new Markdown output has been disabled. */
export async function redactMirrors(
	adapter: VaultAdapter,
	index: IndexData,
	only?: string[],
): Promise<Set<string>> {
	const failed = new Set<string>();
	const selected = only ? new Set(only) : null;
	for (const [key, session] of Object.entries(index.sessions)) {
		if (selected && !selected.has(key)) continue;
		const paths = [...new Set([index.mirror[key], session.mirrorPath].filter((p): p is string => !!p))];
		for (const oldPath of paths) {
			try {
				vaultRelativePath(oldPath);
				const path = redactedMirrorPath(oldPath);
				if (await adapter.exists(oldPath)) {
					const content = await adapter.read(oldPath);
					const redacted = redactSecrets(content);
					if (content !== redacted) await adapter.write(oldPath, redacted);
					if (path !== oldPath) {
						if (!adapter.rename) throw new Error('无法重命名含凭据的笔记，等待重试');
						if (await adapter.exists(path)) throw new Error('脱敏目标笔记已存在，拒绝覆盖');
						await ensureFolder(adapter, path.slice(0, path.lastIndexOf('/')));
						await adapter.rename(oldPath, path);
					}
				}
				if (index.mirror[key] === oldPath) index.mirror[key] = path;
				if (session.mirrorPath === oldPath) session.mirrorPath = path;
			} catch (err) {
				failed.add(key);
				(index.pendingMirrors ??= {})[key] = redactSecrets(`笔记脱敏失败：${(err as Error).message}`);
			}
		}
		if (!failed.has(key) && index.pendingMirrors?.[key]?.startsWith('笔记脱敏失败：')) delete index.pendingMirrors[key];
	}
	return failed;
}

/**
 * Dual-write: the markdown mirror is the human-facing layer.
 *
 * One note per session (not per prompt) keeps the vault navigable - a real
 * install produces a few hundred sessions but thousands of prompts. Orphan
 * notes are preserved and marked; only explicit cleanup may trash them.
 *
 * Takes the vault adapter rather than `App`: this module renders markdown and
 * writes files, and has no business knowing what else an Obsidian app can do.
 */
export async function writeMirror(
	adapter: VaultAdapter,
	index: IndexData,
	settings: PromptHubSettings,
	only?: string[],
): Promise<MirrorResult> {
	const result: MirrorResult = { written: 0, unchanged: 0, removed: 0, errors: [] };
	let root = '';
	if (settings.writeMarkdown && settings.outputFolder.trim()) {
		try { root = vaultRelativePath(settings.outputFolder); }
		catch (err) {
			const reason = (err as Error).message;
			for (const key of only ?? Object.keys(index.sessions)) (index.pendingMirrors ??= {})[key] = reason;
			result.errors.push(reason);
			return result;
		}
	}
	const failed = settings.redactSecrets ? await redactMirrors(adapter, index, only) : new Set<string>();
	for (const key of failed) result.errors.push(index.pendingMirrors![key]);
	if (!settings.writeMarkdown || !settings.outputFolder.trim()) return result;

	const aliases = parseProviderAliases(settings.providerAliases ?? '');
	// Partial writes exist so the first batch of a cold sync can be shown
	// immediately; the rest follows on the next call.
	const onlySet = only ? new Set(only) : null;

	const bySession = new Map<string, PromptRecord[]>();
	for (const prompt of index.prompts) {
		const key = `${prompt.platform}:${prompt.sessionId}`;
		const bucket = bySession.get(key);
		if (bucket) bucket.push(prompt);
		else bySession.set(key, [prompt]);
	}

	for (const [key, session] of Object.entries(index.sessions)) {
		if (onlySet && !onlySet.has(key)) continue;
		if (failed.has(key)) continue;
		const prompts = (bySession.get(key) ?? []).sort((a, b) => a.seq - b.seq);
		const folder = `${root}/${PLATFORM_LABEL[session.platform] ?? session.platform}/${safeName(session.projectName, 40)}`;
		const fileName = `${dateStamp(session.startedAt)} ${safeName(session.title)} [${shortHash(key, 6)}].md`;
		const recorded = index.mirror[key] ?? session.mirrorPath;
		// Keep a scrubbed note at its existing path, preserving links and avoiding
		// a second copy when redaction changes the session title.
		const path = recorded && recorded.slice(0, recorded.lastIndexOf('/')) === folder
			? recorded : `${folder}/${fileName}`;

		try {
			const rendered = renderSession(session, prompts, aliases);
			const content = settings.redactSecrets ? redactSecrets(rendered) : rendered;
			vaultRelativePath(path);
			await ensureFolder(adapter, folder);
			let existing: string | null = null;
			if (await adapter.exists(path)) {
				existing = await adapter.read(path);
			}
			if (existing === content) {
				result.unchanged += 1;
			} else {
				await adapter.write(path, content);
				result.written += 1;
			}
			index.mirror[key] = path;
			session.mirrorPath = path;
			if (index.pendingMirrors) delete index.pendingMirrors[key];
		} catch (err) {
			const rawReason = `${path}: ${(err as Error).message}`;
			const reason = settings.redactSecrets ? redactSecrets(rawReason) : rawReason;
			(index.pendingMirrors ??= {})[key] = reason;
			result.errors.push(reason);
		}
	}

	// Notes are never deleted here. Once a note exists it belongs to the user:
	// a conversation vanishing from Codex or Claude Code must not remove it.
	// Removal happens only through the explicit "清理已失效会话" command.
	return result;
}
