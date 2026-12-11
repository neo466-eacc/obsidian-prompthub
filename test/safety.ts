import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IndexStore, emptyIndex, parseIndex } from '../src/core/store';
import { OperationQueue } from '../src/core/operations';
import { runSync } from '../src/core/sync';
import { writeMirror, redactMirrors } from '../src/core/markdown';
import { checkedVaultAdapter } from '../src/core/vault-boundary';
import { removeOrphanSessions } from '../src/core/cleanup';
import { DEFAULT_SETTINGS } from '../src/types';

function asset() {
	const index = emptyIndex();
	index.sessions['codex:gone'] = {
		id: 'codex:gone', platform: 'codex', sessionId: 'gone', title: '保留资产',
		projectPath: '/demo', projectName: 'demo', startedAt: 1, endedAt: 2,
		promptCount: 1, sourceFile: '/missing/rollout.jsonl', updatedAt: 2, orphaned: true,
	};
	index.prompts.push({ id: 'stable', platform: 'codex', sessionId: 'gone', text: '原始指令不能丢',
		projectPath: '/demo', projectName: 'demo', createdAt: 1, seq: 1, short: false });
	index.cursors['/missing/rollout.jsonl'] = { size: 1, mtimeMs: 1, offset: 1 };
	index.mirror['codex:gone'] = 'PromptHub/old.md';
	return index;
}

let passed = 0;
async function test(name: string, operation: (dir: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-safety-'));
	try { await operation(dir); passed++; console.log(`PASS ${name}`); }
	finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function main() {
	await test('物理路径边界阻止外部符号链接，允许 Vault 内部链接与新目录', async (dir) => {
		const vault = path.join(dir, 'vault'), outside = path.join(dir, 'outside'), inside = path.join(vault, 'inside');
		await fs.mkdir(inside, { recursive: true }); await fs.mkdir(outside);
		const kind = process.platform === 'win32' ? 'junction' : 'dir';
		await fs.symlink(outside, path.join(vault, 'escape'), kind);
		await fs.symlink(inside, path.join(vault, 'local'), kind);
		let writes = 0, renames = 0;
		const raw = { exists: async (p: string) => { try { await fs.access(path.join(vault, p)); return true; } catch { return false; } },
			read: async (p: string) => fs.readFile(path.join(vault, p), 'utf8'),
			mkdir: async (p: string) => { await fs.mkdir(path.join(vault, p)); },
			write: async (p: string, text: string) => { writes++; await fs.writeFile(path.join(vault, p), text); },
			rename: async (a: string, b: string) => { renames++; await fs.rename(path.join(vault, a), path.join(vault, b)); } };
		const checked = checkedVaultAdapter(raw, vault);
		await assert.rejects(checked.write('escape/file.md', 'blocked'), /仓库外/);
		await assert.rejects(checked.mkdir('escape/new'), /仓库外/);
		await checked.write('local/ok.md', 'inside');
		await assert.rejects(checked.rename!('local/ok.md', 'escape/stolen.md'), /仓库外/);
		assert.equal(writes, 1); assert.equal(renames, 0); assert.deepEqual(await fs.readdir(outside), []);
		assert.equal(await fs.readFile(path.join(inside, 'ok.md'), 'utf8'), 'inside');
		const result = await writeMirror(checked, asset(), { ...DEFAULT_SETTINGS, outputFolder: 'escape' });
		assert.equal(result.written, 0); assert.ok(result.errors.length);
	});

	await test('非定位元数据在索引和备份中脱敏，来源定位信息保持精确', async (dir) => {
		const secret = 'sk-' + 'Z'.repeat(24); const index = asset();
		Object.assign(index.sessions['codex:gone'], { provider: secret, model: secret, projectName: secret,
			projectPath: '/private/' + secret, sourceFile: '/source/' + secret + '.jsonl' });
		index.prompts[0].projectName = secret; index.prompts[0].projectPath = '/private/' + secret;
		const store = new IndexStore(dir); await store.save(index, { redactSecrets: true });
		await store.save(index, { redactSecrets: true });
		for (const file of [store.filePath, store.backupPath]) {
			const saved = parseIndex(await fs.readFile(file, 'utf8'));
			const session = saved.sessions['codex:gone'];
			assert.equal(session.provider, 'sk-***'); assert.equal(session.model, 'sk-***');
			assert.equal(session.projectName, 'sk-***'); assert.equal(saved.prompts[0].projectName, 'sk-***');
			assert.equal(session.sourceFile, '/source/' + secret + '.jsonl'); assert.equal(session.projectPath, '/private/' + secret);
		}
	});

	await test('不安全的输出目录在任何 adapter IO 前被拒绝', async () => {
		for (const outputFolder of ['../../outside', '..\\outside', '/absolute', 'C:\\outside', '\\\\server\\share', 'safe/../outside', 'safe/./other', 'safe/NUL', 'safe/end.', 'bad' + String.fromCharCode(0) + 'name']) {
			let calls = 0;
			const io = async () => { calls++; throw new Error('must not access adapter'); };
			const index = asset();
			const result = await writeMirror({ exists: io, mkdir: io, read: io, write: io }, index, { ...DEFAULT_SETTINGS, outputFolder });
			assert.equal(calls, 0, outputFolder); assert.equal(result.errors.length, 1); assert.ok(index.pendingMirrors?.['codex:gone']);
			if (outputFolder === '/absolute') assert.match(result.errors[0], /仓库外/);
		}
	});
	await test('项目名不能生成父目录或 Windows 保留目录，普通中文路径保持可用', async () => {
		for (const projectName of ['..', '.', 'CON', 'NUL.txt', 'trailing.', '中文 空格']) {
			const index = asset(); index.sessions['codex:gone'].projectName = projectName;
			let target = '';
			await writeMirror({ exists: async () => false, mkdir: async () => {}, read: async () => '', write: async (p) => { target = p; } }, index,
				{ ...DEFAULT_SETTINGS, outputFolder: '归档\\AI' });
			assert.ok(target.startsWith('归档/AI/Codex/')); assert.ok(!target.split('/').includes('..'));
			assert.ok(!target.includes('/CON/')); assert.ok(!target.includes('/NUL.txt/')); assert.ok(!target.includes('/trailing./'));
		}
	});
	await test('已有越界镜像不能被脱敏或清理', async () => {
		const index = asset(); index.mirror['codex:gone'] = '../source.jsonl';
		let calls = 0; const io = async () => { calls++; return true; };
		const failed = await redactMirrors({ exists: io, mkdir: async () => {}, read: async () => '', write: async () => {} }, index);
		assert.equal(failed.size, 1);
		const result = await removeOrphanSessions({ exists: io, trash: async () => { calls++; } }, index, Object.values(index.sessions));
		assert.equal(result.failures.length, 1); assert.equal(calls, 0); assert.equal(index.prompts.length, 1);
	});

	await test('首次启动与首次保存生成有效备份', async (dir) => {
		const store = new IndexStore(dir);
		assert.deepEqual(await store.load(), emptyIndex());
		await store.save(asset());
		assert.equal(parseIndex(await fs.readFile(store.backupPath, 'utf8')).prompts[0].id, 'stable');
	});
	await test('重建只清游标，失效、关闭和不可用平台资产保留', async (dir) => {
		const store = new IndexStore(dir);
		const prior = asset();
		await store.save(prior);
		const next = await store.reset();
		assert.deepEqual(next.cursors, {});
		assert.deepEqual(next.sessions, prior.sessions);
		assert.deepEqual(next.prompts, prior.prompts);
		assert.deepEqual(next.mirror, prior.mirror);
		const synced = await runSync(next, { ...DEFAULT_SETTINGS, enableCodex: false }, []);
		await store.save(synced.index);
		assert.deepEqual((await new IndexStore(dir).load()).prompts, prior.prompts);
	});
	await test('损坏主索引只读展示备份，显式恢复保留损坏原件', async (dir) => {
		const store = new IndexStore(dir);
		await store.save(asset());
		await fs.writeFile(store.filePath, '{broken');
		const reader = new IndexStore(dir);
		assert.equal((await reader.load()).prompts[0].text, '原始指令不能丢');
		assert.ok(reader.writeBlocked);
		await assert.rejects(reader.save(emptyIndex()));
		await assert.rejects(reader.reset());
		assert.equal(await fs.readFile(store.filePath, 'utf8'), '{broken');
		await reader.restoreBackup();
		assert.equal(reader.writeBlocked, null);
		const archived = (await fs.readdir(dir)).find((f) => f.startsWith('index.json.corrupt-'))!;
		assert.equal(await fs.readFile(path.join(dir, archived), 'utf8'), '{broken');
		assert.equal((await new IndexStore(dir).load()).prompts.length, 1);
	});
	await test('损坏且无备份时拒绝空索引覆盖', async (dir) => {
		const store = new IndexStore(dir);
		await fs.writeFile(store.filePath, '{broken');
		await assert.rejects(store.load());
		await assert.rejects(store.save(emptyIndex()));
		assert.equal(await fs.readFile(store.filePath, 'utf8'), '{broken');
	});
	await test('更新版本不可降级，结构错误不可当成有效备份', async (dir) => {
		const store = new IndexStore(dir);
		await fs.writeFile(store.filePath, JSON.stringify({ ...asset(), version: 999 }));
		await fs.writeFile(store.backupPath, JSON.stringify(asset()));
		await assert.rejects(store.load(), /更新版本/);
		assert.equal(store.canRestore, false);
		assert.throws(() => parseIndex('{"version":2}'));
		assert.throws(() => parseIndex(JSON.stringify({ ...asset(), prompts: [{}] })));
	});
	await test('主索引缺失但备份存在不当成新安装', async (dir) => {
		const store = new IndexStore(dir);
		await fs.writeFile(store.backupPath, JSON.stringify(asset()));
		assert.equal((await store.load()).prompts.length, 1);
		assert.ok(store.writeBlocked);
		await store.restoreBackup();
		assert.equal((await new IndexStore(dir).load()).prompts.length, 1);
	});
	await test('保存前检测外部损坏，不污染有效备份', async (dir) => {
		const store = new IndexStore(dir);
		await store.save(asset());
		const backup = await fs.readFile(store.backupPath, 'utf8');
		await fs.writeFile(store.filePath, '{broken');
		await assert.rejects(store.save(asset()));
		assert.equal(await fs.readFile(store.backupPath, 'utf8'), backup);
	});
	await test('IO 失败不覆盖主索引且可重试', async (dir) => {
		const store = new IndexStore(dir);
		await store.save(asset());
		const prior = await fs.readFile(store.filePath, 'utf8');
		await fs.mkdir(`${store.filePath}.tmp`);
		const next = asset(); next.prompts[0].text = '下一版';
		await assert.rejects(store.save(next));
		assert.equal(await fs.readFile(store.filePath, 'utf8'), prior);
		await fs.rmdir(`${store.filePath}.tmp`);
		await store.save(next);
		assert.equal((await new IndexStore(dir).load()).prompts[0].text, '下一版');
	});
	await test('保存请求串行且快照不随调用方变动', async (dir) => {
		const store = new IndexStore(dir);
		await store.save(asset());
		const a = asset(); a.prompts[0].text = 'A';
		const first = store.save(a);
		// Let save pass its load await and capture its payload, without depending on IO timing.
		await Promise.resolve();
		a.prompts[0].text = 'mutated';
		await first;
		assert.equal((await new IndexStore(dir).load()).prompts[0].text, 'A');
		const b = asset(); b.prompts[0].text = 'B';
		await Promise.all([store.save(asset()), store.save(b)]);
		assert.equal((await new IndexStore(dir).load()).prompts[0].text, 'B');
	});
	await test('操作队列：同步→重建→清理，失败不阻塞，卸载等待已接收操作', async () => {
		const queue = new OperationQueue();
		const events: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const sync = queue.run(async () => { events.push('sync:start'); await gate; events.push('sync:end'); });
		const rebuild = queue.run(async () => { events.push('rebuild'); throw new Error('expected'); });
		const failure = assert.rejects(rebuild, /expected/);
		const cleanup = queue.run(async () => { events.push('cleanup'); });
		const closing = queue.close();
		await assert.rejects(queue.run(async () => {}), /卸载/);
		assert.deepEqual(events, ['sync:start']);
		release();
		await Promise.all([sync, failure, cleanup, closing]);
		assert.deepEqual(events, ['sync:start', 'sync:end', 'rebuild', 'cleanup']);
	});
	console.log(`全部通过：${passed} 个安全场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
