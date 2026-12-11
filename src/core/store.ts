import { constants, promises as fsp } from 'node:fs';
import * as path from 'node:path';

import type { IndexData } from '../types';
import { INDEX_VERSION } from '../types';
import { redactBackup, redactIndex } from './privacy';

export interface SaveOptions {
	redactSecrets?: boolean;
	minPromptChars?: number;
}

export function emptyIndex(): IndexData {
	return { version: INDEX_VERSION, generatedAt: 0, sessions: {}, prompts: [], cursors: {}, mirror: {} };
}

const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === 'object' && !Array.isArray(value);
const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

export class IndexFormatError extends Error {}
export class IndexVersionError extends Error {}

/** Validate before trusting a file, but allow a torn count for sync's repair pass. */
export function parseIndex(raw: string): IndexData {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		throw new IndexFormatError('索引不是有效 JSON');
	}
	if (!object(data) || typeof data.version !== 'number' || !Number.isInteger(data.version) || data.version < 1) {
		throw new IndexFormatError('索引版本无效');
	}
	if (data.version > INDEX_VERSION) throw new IndexVersionError('索引来自更新版本，请升级插件后再打开');
	if (!object(data.sessions) || !Array.isArray(data.prompts) || !Number.isFinite(data.generatedAt)) {
		throw new IndexFormatError('索引结构无效');
	}
	for (const [key, session] of Object.entries(data.sessions)) {
		if (!object(session) || typeof session.platform !== 'string' || typeof session.sessionId !== 'string' ||
			session.id !== key || key !== `${session.platform}:${session.sessionId}` ||
			!['platform', 'sessionId', 'title', 'projectPath', 'projectName', 'sourceFile'].every((k) => typeof session[k] === 'string') ||
			!['startedAt', 'endedAt', 'promptCount', 'updatedAt'].every((k) => Number.isFinite(session[k]))) {
			throw new IndexFormatError(`会话记录无效：${key}`);
		}
	}
	const prompts: unknown[] = data.prompts;
	for (const prompt of prompts) {
		if (!object(prompt) || !['id', 'platform', 'sessionId', 'text', 'projectPath', 'projectName'].every((k) => typeof prompt[k] === 'string') ||
			!Number.isFinite(prompt.createdAt) || !Number.isFinite(prompt.seq) || typeof prompt.short !== 'boolean') {
			throw new IndexFormatError('指令记录无效');
		}
	}
	data.cursors ??= {};
	data.mirror ??= {};
	if (!object(data.cursors) || !object(data.mirror) ||
		!Object.values(data.cursors).every((c) => object(c) && ['size', 'mtimeMs', 'offset'].every((k) => Number.isFinite(c[k]))) ||
		!Object.values(data.mirror).every((p) => typeof p === 'string')) {
		throw new IndexFormatError('游标或镜像映射无效');
	}
	if (data.pendingMirrors !== undefined && (!object(data.pendingMirrors) ||
		!Object.values(data.pendingMirrors).every((reason) => typeof reason === 'string'))) {
		throw new IndexFormatError('镜像重试状态无效');
	}
	if (data.sourceSessions !== undefined && (!object(data.sourceSessions) ||
		!Object.values(data.sourceSessions).every((keys) => Array.isArray(keys) && keys.every((key) => typeof key === 'string')))) {
		throw new IndexFormatError('源文件会话映射无效');
	}
	if (!Object.values(data.cursors).every((c) => object(c) && (c.revision === undefined || typeof c.revision === 'string'))) {
		throw new IndexFormatError('元数据游标无效');
	}
	if (data.version !== INDEX_VERSION) {
		data.cursors = {};
		data.version = INDEX_VERSION;
	}
	return data as unknown as IndexData;
}

/** The index contains irreplaceable orphan assets, not merely a disposable cache. */
export class IndexStore {
	private cache: IndexData | null = null;
	private blocked: string | null = null;
	private writes: Promise<void> = Promise.resolve();
	canRestore = false;

	constructor(private readonly dir: string) {}

	get filePath(): string { return path.join(this.dir, 'index.json'); }
	get backupPath(): string { return `${this.filePath}.bak`; }
	get writeBlocked(): string | null { return this.blocked; }

	async load(): Promise<IndexData> {
		if (this.cache) return this.cache;
		try {
			this.cache = parseIndex(await fsp.readFile(this.filePath, 'utf8'));
			return this.cache;
		} catch (err) {
			if (!missing(err) && !(err instanceof IndexFormatError)) {
				this.blocked = `无法读取索引：${(err as Error).message}`;
				throw new Error(this.blocked);
			}
			const primaryMissing = missing(err);
			try {
				this.cache = parseIndex(await fsp.readFile(this.backupPath, 'utf8'));
				this.canRestore = true;
				this.blocked = '主索引缺失或损坏，当前仅展示备份；请执行「恢复索引备份」后再同步';
				return this.cache;
			} catch (backupError) {
				if (primaryMissing && missing(backupError)) {
					this.cache = emptyIndex();
					return this.cache;
				}
				this.blocked = `索引不可用且无可读备份，已停止写入：${(err as Error).message}；备份：${(backupError as Error).message}`;
				throw new Error(this.blocked);
			}
		}
	}

	assertWritable(): void {
		if (this.blocked) throw new Error(this.blocked);
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.writes.then(operation);
		this.writes = result.then(() => undefined, () => undefined);
		return result;
	}

	private async atomicWrite(file: string, raw: string): Promise<void> {
		const tmp = `${file}.tmp`;
		const handle = await fsp.open(tmp, 'w');
		try {
			await handle.writeFile(raw, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fsp.rename(tmp, file);
	}

	async save(data: IndexData, options: SaveOptions = {}): Promise<void> {
		await this.load();
		this.assertWritable();
		if (options.redactSecrets) redactIndex(data, options.minPromptChars ?? 4);
		// Snapshot now: callers cannot change the payload while IO awaits.
		const raw = JSON.stringify(data);
		parseIndex(raw);
		await this.enqueue(async () => {
			this.assertWritable();
			await fsp.mkdir(this.dir, { recursive: true });
			let prior: string | null = null;
			try {
				prior = await fsp.readFile(this.filePath, 'utf8');
				const priorIndex = parseIndex(prior);
				if (options.redactSecrets) {
					redactBackup(priorIndex, options.minPromptChars ?? 4);
					prior = JSON.stringify(priorIndex);
				}
			} catch (err) {
				if (!missing(err)) {
					this.blocked = `保存前发现索引异常，已阻止覆盖：${(err as Error).message}`;
					throw new Error(this.blocked);
				}
				// Do not erase the only remaining backup if the primary vanished externally.
				try {
					await fsp.access(this.backupPath);
					this.blocked = '主索引已消失，请重新加载插件并恢复备份';
					throw new Error(this.blocked);
				} catch (backupError) {
					if (!missing(backupError)) throw backupError;
				}
			}
			await this.atomicWrite(this.backupPath, prior ?? raw);
			await this.atomicWrite(this.filePath, raw);
			this.cache = data;
		});
	}

	/** Invalidate change detection only; preserve prompts, sessions and note paths. */
	async reset(options: SaveOptions = {}): Promise<IndexData> {
		const current = await this.load();
		this.assertWritable();
		const next = { ...current, cursors: {} };
		await this.save(next, options);
		return next;
	}

	/** Explicit recovery: archive the damaged primary and keep the valid backup. */
	async restoreBackup(): Promise<IndexData> {
		return this.enqueue(async () => {
			if (!this.canRestore) throw new Error('没有待恢复的有效备份，请先重新加载插件');
			const raw = await fsp.readFile(this.backupPath, 'utf8');
			const restored = parseIndex(raw);
			try {
				await fsp.copyFile(this.filePath, `${this.filePath}.corrupt-${Date.now()}`, constants.COPYFILE_EXCL);
			} catch (err) {
				if (!missing(err)) throw err;
			}
			await this.atomicWrite(this.filePath, JSON.stringify(restored));
			this.blocked = null;
			this.canRestore = false;
			this.cache = restored;
			return restored;
		});
	}
}
