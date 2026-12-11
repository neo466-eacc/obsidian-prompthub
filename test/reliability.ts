import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { removeOrphanSessions } from '../src/core/cleanup';
import { walkFiles, exists } from '../src/adapters/fsx';
import { AntigravityAdapter } from '../src/adapters/antigravity';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { CursorAdapter } from '../src/adapters/cursor';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy';
import { OpencodeAdapter } from '../src/adapters/opencode';
import { disableAllPlatforms } from '../src/types';
import { DEFAULT_SETTINGS, type IndexData } from '../src/types';
import type { Adapter, ParsedSession } from '../src/adapters/types';
import type { ParsePool } from '../src/adapters/parse-pool';

const parsed = (text = '新的指令'): ParsedSession => ({ platform: 'codex', sessionId: 'a', projectPath: '/p', startedAt: 1,
	prompts: [{ text, createdAt: 1 }], stats: { lines: 1, accepted: 1, rejected: 0, rejectReasons: {} } });
function base(): IndexData {
	const index = emptyIndex();
	for (const id of ['a', 'b']) {
		index.sessions[`codex:${id}`] = { id: `codex:${id}`, platform: 'codex', sessionId: id, title: '资产',
			projectPath: '/p', projectName: 'p', startedAt: 1, endedAt: 1, promptCount: 1,
			sourceFile: `/root/${id}.jsonl`, updatedAt: 1 };
		index.prompts.push({ id, platform: 'codex', sessionId: id, projectPath: '/p', projectName: 'p',
			text: `旧指令 ${id}`, createdAt: 1, seq: 1, short: false });
		index.mirror[`codex:${id}`] = `PromptHub/${id}.md`;
	}
	return index;
}
function fake(overrides: Partial<Adapter> = {}): Adapter {
	return { id: 'codex', label: 'Codex', defaultRoot: () => '/root', available: async () => true,
		listSources: async () => ['/root/a.jsonl'], cursorOf: async () => ({ size: 10, mtimeMs: 2, offset: 10 }),
		parse: async () => parsed(), ...overrides };
}
let passed = 0;
async function test(name: string, run: () => Promise<void>) { await run(); passed++; console.log(`PASS ${name}`); }
async function main() {
	for (const [name, overrides] of [
		['available 抛错', { available: async () => { throw new Error('EACCES'); } }],
		['listSources 抛错', { listSources: async () => { throw new Error('partial listing'); } }],
		['stat 抛错', { cursorOf: async () => { throw new Error('stat denied'); } }],
		['parse 抛错', { parse: async () => { throw new Error('parse denied'); } }],
		['parse 返回 null', { parse: async () => null }],
		['补充历史抛错', { extraSessions: async () => { throw new Error('history denied'); } }],
	] as Array<[string, Partial<Adapter>]>) {
		await test(`${name}：保留指令且不误标平台失效`, async () => {
			const index = base();
			const result = await runSync(index, DEFAULT_SETTINGS, [fake(overrides)]);
			assert.ok(result.report.failures.length);
			assert.ok(index.prompts.some((p) => p.text === '旧指令 a'));
			assert.ok(index.prompts.some((p) => p.text === '旧指令 b'));
			assert.equal(index.sessions['codex:a'].orphaned, undefined);
			assert.equal(index.sessions['codex:b'].orphaned, undefined);
		});
	}
	await test('完整扫描才标记真正缺失的会话', async () => {
		const index = base(); await runSync(index, DEFAULT_SETTINGS, [fake()]);
		assert.equal(index.sessions['codex:a'].orphaned, undefined);
		assert.equal(index.sessions['codex:b'].orphaned, true);
		assert.equal(index.prompts.length, 3);
	});
	await test('history 截断不覆盖已有资产，重复收录幂等', async () => {
		const index = base();
		const adapter = fake({ listSources: async () => [], extraSessions: async () => [parsed()] });
		await runSync(index, DEFAULT_SETTINGS, [adapter]);
		const count = index.prompts.length;
		index.sessions['codex:a'].updatedAt = 42;
		const facts = JSON.stringify([index.sessions, index.prompts, index.mirror]);
		await runSync(index, DEFAULT_SETTINGS, [adapter]);
		assert.equal(JSON.stringify([index.sessions, index.prompts, index.mirror]), facts);
		assert.equal(index.prompts.length, count);
		assert.ok(index.prompts.some((p) => p.text === '旧指令 a'));
	});
	await test('worker 降级在报告中可见，结果完整', async () => {
		const pool = { concurrency: 1, parse: async () => { throw new Error('missing worker'); } } as unknown as ParsePool;
		const result = await runSync(emptyIndex(), DEFAULT_SETTINGS, [fake()], undefined, undefined, { pool });
		assert.equal(result.report.parseFallbacks, 1);
		assert.equal(result.report.failures.length, 0);
		assert.equal(result.index.prompts.length, 1);
	});
	await test('目录遍历错误与深度上限不静默返回空列表', async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-walk-'));
		try {
			await assert.rejects(walkFiles(path.join(dir, 'missing'), () => true));
			await fs.mkdir(path.join(dir, 'nested'));
			await assert.rejects(walkFiles(dir, () => true, 0), /深度/);
			await fs.writeFile(path.join(dir, 'file'), 'x');
			await assert.rejects(walkFiles(path.join(dir, 'file'), () => true));
			// Windows reports ENOENT for a child of a regular file; POSIX uses
			// ENOTDIR. Inject errors to verify policy without assuming OS codes.
			const access = fs.access;
			try {
				for (const code of ['ENOTDIR', 'EACCES', 'EIO', 'ENOENT']) {
					fs.access = async () => { throw Object.assign(new Error(code), { code }); };
					if (code === 'ENOENT') assert.equal(await exists(path.join(dir, 'missing')), false);
					else await assert.rejects(exists(path.join(dir, 'missing')), { code });
				}
			} finally { fs.access = access; }
			await assert.rejects(new AntigravityAdapter().listSources(dir));
			await fs.writeFile(path.join(dir, 'history.jsonl'), '');
			const claude = new ClaudeCodeAdapter();
			assert.equal(await claude.available(dir), true);
			assert.deepEqual(claude.watchDirs(dir), [dir]);
			assert.deepEqual(await claude.listSources(dir), []);
		} finally { await fs.rm(dir, { recursive: true, force: true }); }
	});
	await test('清理失败保留完整记录，其他会话成功，重试可完成', async () => {
		const index = base(); Object.values(index.sessions).forEach((s) => { s.orphaned = true; });
		const requested = Object.values(index.sessions);
		index.pendingMirrors = { 'codex:a': 'failed a', 'codex:b': 'failed b' };
		const trashed: string[] = [];
		const result = await removeOrphanSessions({ exists: async () => true, trash: async (p) => {
			if (p.endsWith('a.md')) throw new Error('trash failed'); trashed.push(p);
		} }, index, requested);
		assert.equal(result.removedSessions, 1);
		assert.equal(result.failures.length, 1);
		assert.ok(index.sessions['codex:a']); assert.equal(index.sessions['codex:b'], undefined);
		assert.equal(index.mirror['codex:a'], 'PromptHub/a.md');
		assert.deepEqual(index.prompts.map((p) => p.id), ['a']);
		assert.deepEqual(index.pendingMirrors, { 'codex:a': 'failed a' });
		const retry = await removeOrphanSessions({ exists: async () => true, trash: async (p) => { trashed.push(p); } }, index, requested);
		assert.equal(retry.removedSessions, 1); assert.equal(index.prompts.length, 0);
	});
	await test('清理跳过已恢复的会话，并支持缺失笔记和 mirrorPath 兜底', async () => {
		const index = base(); const requested = Object.values(index.sessions);
		index.sessions['codex:b'].orphaned = true;
		index.sessions['codex:b'].mirrorPath = 'PromptHub/b.md'; delete index.mirror['codex:b'];
		const result = await removeOrphanSessions({ exists: async () => false, trash: async () => { throw new Error('must not run'); } }, index, requested);
		assert.equal(result.removedSessions, 1); assert.equal(result.removedNotes, 0);
		assert.ok(index.sessions['codex:a']);
	});
	await test('失败的存在检查和仓库外路径不删除索引', async () => {
		const index = base(); Object.values(index.sessions).forEach((s) => { s.orphaned = true; });
		index.mirror['codex:b'] = '../outside.md';
		const result = await removeOrphanSessions({ exists: async () => { throw new Error('EACCES'); }, trash: async () => {} }, index, Object.values(index.sessions));
		assert.equal(result.failures.length, 2); assert.equal(index.prompts.length, 2);
		for (const unsafe of ['C:\\outside.md', '\\\\server\\share.md', '/outside.md']) {
			index.mirror['codex:b'] = unsafe;
			const blocked = await removeOrphanSessions({ exists: async () => true, trash: async () => { throw new Error('should not trash'); } }, index, [index.sessions['codex:b']]);
			assert.match(blocked.failures[0].reason, /仓库外/);
		}
	});
	for (const adapter of [new CursorAdapter(), new WorkBuddyAdapter()]) {
		for (const partial of [false, true]) {
			await test(`${adapter.label} ${partial ? '部分项目' : '根目录'}读取失败不误标或修剪`, async () => {
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-scan-error-'));
				const root = path.join(dir, 'agent-ai');
				const projects = path.join(root, 'projects');
				const slug = path.join(projects, 'slug');
				const denied = partial ? (adapter.id === 'cursor' ? path.join(slug, 'agent-transcripts') : slug) : projects;
				await fs.mkdir(denied, { recursive: true });
				const source = path.join(denied, 'gone.jsonl');
				const index = emptyIndex();
				index.sessions[`${adapter.id}:s`] = { ...base().sessions['codex:a'], id: `${adapter.id}:s`, platform: adapter.id, sessionId: 's', sourceFile: source };
				index.prompts = [{ ...base().prompts[0], platform: adapter.id, sessionId: 's' }];
				index.cursors[source] = { size: 1, mtimeMs: 1, offset: 1 };
				const original = fs.readdir;
				// Deterministic EACCES injection, including Windows/root CI, without touching personal files.
				(fs as any).readdir = async (target: any, ...args: any[]) => {
					if (String(target) === denied) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
					return (original as any)(target, ...args);
				};
				try {
					const settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), enableCursor: adapter.id === 'cursor', enableWorkbuddy: adapter.id === 'workbuddy', cursorRoot: root, workbuddyRoot: root };
					const result = await runSync(index, settings, [adapter]);
					assert.equal(result.report.failures.length, 1);
					assert.equal(index.sessions[`${adapter.id}:s`].orphaned, undefined);
					assert.ok(index.cursors[source]); assert.equal(index.prompts.length, 1);
				} finally { fs.readdir = original; await fs.rm(dir, { recursive: true, force: true }); }
			});
		}
	}
	await test('opencode 损坏数据库上报并保留资产与游标', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-db-error-'));
		try {
			await fs.writeFile(path.join(root, 'opencode.db'), 'corrupt database');
			const source = path.join(root, 'opencode.db#s'); const index = emptyIndex();
			index.sessions['opencode:s'] = { ...base().sessions['codex:a'], id: 'opencode:s', platform: 'opencode', sessionId: 's', sourceFile: source };
			index.prompts = [{ ...base().prompts[0], platform: 'opencode', sessionId: 's' }];
			index.cursors[source] = { size: 1, offset: 0, mtimeMs: 1 };
			const result = await runSync(index, { ...disableAllPlatforms(DEFAULT_SETTINGS), enableOpencode: true, opencodeRoot: root }, [new OpencodeAdapter()]);
			assert.equal(result.report.failures.length, 1); assert.equal(index.sessions['opencode:s'].orphaned, undefined);
			assert.ok(index.cursors[source]); assert.equal(index.prompts.length, 1);
		} finally { await fs.rm(root, { recursive: true, force: true }); }
	});
	await test('可选 transcripts、WorkBuddy 配对目录缺失及普通文件正常忽略', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-optional-'));
		try {
			await fs.mkdir(path.join(root, 'projects', 'no-transcript'), { recursive: true });
			await fs.writeFile(path.join(root, 'projects', 'stray-file'), '');
			assert.deepEqual(await new CursorAdapter().listSources(root), []);
			assert.deepEqual(await new WorkBuddyAdapter().listSources(root), []);
		} finally { await fs.rm(root, { recursive: true, force: true }); }
	});
	console.log(`全部通过：${passed} 个可靠性场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
