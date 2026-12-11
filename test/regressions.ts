/** Isolated regressions from the December 2026 reliability review. No personal data. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import PromptHubPlugin from '../src/main';
import { CodexAdapter } from '../src/adapters/codex';
import { AntigravityAdapter, fileUriToPath } from '../src/adapters/antigravity';
import { OpencodeAdapter } from '../src/adapters/opencode';
import { SqliteFile, assertSqliteBudget, SQLITE_LIMITS } from '../src/adapters/sqlite';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { resolveCursorProject } from '../src/adapters/cursor';
import { IndexStore, emptyIndex, parseIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { SourceWatcher } from '../src/core/watcher';
import { DEFAULT_SETTINGS, disableAllPlatforms } from '../src/types';
import { promptId } from '../src/core/hash';
import { diagnoseSources } from '../src/core/diagnose';
import { writeMirror } from '../src/core/markdown';
import { cleanPrompt, recoveredLegacyTexts } from '../src/core/clean';

(globalThis as any).window = globalThis;
let passed = 0;
async function test(name: string, run: (dir: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-regression-'));
	try { await run(dir); passed++; console.log(`PASS ${name}`); }
	finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function rollout(root: string, name: string, id: string, ...texts: string[]) {
	const file = path.join(root, 'sessions', `rollout-${name}.jsonl`);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, [
		{ type: 'session_meta', payload: { id, cwd: '/demo' } },
		...texts.map((message, i) => ({ type: 'event_msg', timestamp: new Date(1700000000000 + i * 1000).toISOString(),
			payload: { type: 'user_message', message } })),
	].map((r) => JSON.stringify(r)).join('\n'));
	return file;
}

async function makePlugin(dir: string) {
	const vault = path.join(dir, 'vault');
	await fs.mkdir(vault, { recursive: true });
	const adapter = {
		exists: async (p: string) => { try { await fs.access(path.join(vault, p)); return true; } catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false; throw err;
		} },
		mkdir: async (p: string) => { await fs.mkdir(path.join(vault, p), { recursive: true }); },
		read: async (p: string) => fs.readFile(path.join(vault, p), 'utf8'),
		write: async (p: string, body: string) => { await fs.writeFile(path.join(vault, p), body); },
		rename: async (from: string, to: string) => { await fs.rename(path.join(vault, from), path.join(vault, to)); },
	};
	const plugin = new PromptHubPlugin({ vault: { adapter },
		workspace: { getLeavesOfType: () => [], detachLeavesOfType: () => {} } } as any, {} as any);
	(plugin as any).saveData = async () => {};
	plugin.settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), enableCodex: true,
		codexRoot: path.join(dir, 'codex'), liveSync: false, parseWorkers: false, redactSecrets: false };
	plugin.store = new IndexStore(path.join(dir, 'index'));
	plugin.index = await plugin.store.load();
	return { plugin, vault, adapter };
}

async function main() {
	await test('SQLite 按页读取大库且缓存有界，成功和失败均关闭只读句柄', async (dir) => {
		const file = path.join(dir, 'large.db'); const db = new DatabaseSync(file);
		db.exec('CREATE TABLE payload(id INTEGER, body TEXT); BEGIN');
		const insert = db.prepare('INSERT INTO payload VALUES(?,?)');
		for (let i = 0; i < 700; i++) insert.run(i, 'x'.repeat(16384));
		db.exec('COMMIT'); db.close();
		await fs.truncate(file, 256 * 1024 * 1024); // Sparse unused tail must never be loaded into memory.
		const originalOpen = fs.open, originalRead = fs.readFile;
		let opened = 0, closed = 0, biggestRead = 0, peakCache = 0;
		(fs as any).readFile = async (target: any, ...args: any[]) => {
			if (String(target).startsWith(file)) throw new Error('whole-file reads forbidden');
			return (originalRead as any)(target, ...args);
		};
		(fs as any).open = async (target: any, flags: any, ...args: any[]) => {
			const handle = await (originalOpen as any)(target, flags, ...args);
			if (String(target).startsWith(file)) {
				assert.equal(flags, 'r'); opened++;
				const read = handle.read.bind(handle), close = handle.close.bind(handle);
				handle.read = (...a: any[]) => { biggestRead = Math.max(biggestRead, a[2]); return read(...a); };
				handle.close = async () => { closed++; return close(); };
			}
			return handle;
		};
		try {
			const reader = await SqliteFile.open(file, 512); let count = 0;
			try { for await (const row of reader.tableRowsBatched('payload', true)) {
				assert.equal(row.id, count++); assert.equal((row.body as string).length, 16384);
				peakCache = Math.max(peakCache, reader.cachedBytes);
			} } finally { await reader.close(); }
			assert.equal(count, 700); assert.ok(peakCache <= SQLITE_LIMITS.pageCacheBytes);
			assert.ok(biggestRead <= 65536 + 24); assert.equal(opened, closed);
			await assert.rejects(reader.tableRows('payload'), /closed/);
			await reader.close(); assert.equal(opened, closed);
			const bad = path.join(dir, 'large.db-bad'); await fs.writeFile(bad, Buffer.alloc(100));
			await assert.rejects(SqliteFile.open(bad), /not a database/); assert.equal(opened, closed);
		} finally { fs.open = originalOpen; fs.readFile = originalRead; }
	});
	await test('SQLite WAL 分页保留最后提交且发现读取期间变更，超大记录安全失败', async (dir) => {
		const file = path.join(dir, 'wal.db'); const db = new DatabaseSync(file);
		db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE payload(body TEXT)');
		try {
			db.prepare('INSERT INTO payload VALUES(?)').run('committed');
			const reader = await SqliteFile.open(file);
			try {
				assert.equal((await reader.tableRows('payload', true))[0].body, 'committed');
				db.prepare('INSERT INTO payload VALUES(?)').run('later');
				await assert.rejects(reader.tableRows('payload', true), /changed during read/);
			} finally { await reader.close(); }
			db.prepare('INSERT INTO payload VALUES(?)').run('x'.repeat(SQLITE_LIMITS.payloadBytes + 1));
			const large = await SqliteFile.open(file);
			try { await assert.rejects(large.tableRows('payload', true), /解码内存预算/); }
			finally { await large.close(); }
		} finally { db.close(); }
	});

	await test('file URI 正确保留 UNC 主机和跨平台地址，空格中文可往返', async () => {
		assert.equal(fileUriToPath('file://audit-server/share/project%20%E4%B8%AD%E6%96%87', 'win32'), '\\\\audit-server\\share\\project 中文');
		assert.equal(fileUriToPath('file://audit-server/share/project', 'linux'), 'file://audit-server/share/project');
		assert.equal(fileUriToPath('file:///C:/project%20one', 'win32'), 'C:\\project one');
		assert.equal(fileUriToPath('file:///C:/project%20one', 'darwin'), 'file:///C:/project%20one');
		assert.equal(fileUriToPath('file://localhost/tmp/project%20one', 'linux'), '/tmp/project one');
	});

	await test('数据库批次遍历让出事件循环，opencode 只解码用户 parts 并复用计划缓存', async (dir) => {
		const file = path.join(dir, 'opencode.db'); const db = new DatabaseSync(file);
		db.exec(`CREATE TABLE project(id TEXT, worktree TEXT);
			CREATE TABLE session(id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
			CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
			CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
			INSERT INTO project VALUES('p','/demo'); INSERT INTO session VALUES('s','p',NULL,'/demo',1700000000000,1700000000000);
			INSERT INTO message VALUES('u','s',1700000000000,'{"role":"user"}');
			INSERT INTO message VALUES('a','s',1700000000000,'{"role":"assistant"}');
			INSERT INTO part VALUES('wanted','u','s',1700000000000,'{"type":"text","text":"keep user prompt"}');`);
		const insert = db.prepare('INSERT INTO part VALUES(?,?,?,?,?)');
		for (let i = 0; i < 600; i++) insert.run('a' + i, 'a', 's', i, '{"type":"text","text":"IGNORE_PART"}');
		db.close(); const snapshot = await SqliteFile.open(file);
		const expected = await snapshot.tableRows('part', true); const rows = [];
		let eventTurn = false; const nextTurn = new Promise<void>((resolve) => setImmediate(() => { eventTurn = true; resolve(); }));
		for await (const row of snapshot.tableRowsBatched('part', true)) rows.push(row);
		assert.ok(eventTurn); await nextTurn; assert.deepEqual(rows, expected); await snapshot.close();
		const parse = JSON.parse; let assistantParses = 0, workerCalls = 0;
		JSON.parse = (text: string, ...args: any[]) => { if (text.includes('IGNORE_PART')) assistantParses++; return parse(text, ...args); };
		try {
			const index = emptyIndex(); const adapter = new OpencodeAdapter();
			const pool = { concurrency: 4, parse: async () => { workerCalls++; throw new Error('must reuse planning cache'); } };
			const result = await runSync(index, { ...disableAllPlatforms(DEFAULT_SETTINGS), enableOpencode: true, opencodeRoot: dir }, [adapter], undefined, undefined, { pool: pool as any });
			assert.equal(result.report.failures.length, 0); assert.equal(index.prompts[0].text, 'keep user prompt');
			assert.equal(assistantParses, 0); assert.equal(workerCalls, 0);
		} finally { JSON.parse = parse; }
	});
	await test('Claude 历史缓存区分脱敏、文件身份和已存在会话，不重复全扫', async (dir) => {
		const file = path.join(dir, 'history.jsonl'), secret = 'sk-' + 'A'.repeat(24);
		await fs.writeFile(file, JSON.stringify({ sessionId: 'cached', project: '/demo', display: 'HISTORY_SENTINEL ' + secret, timestamp: 1700000000000 }) + '\n');
		const adapter = new ClaudeCodeAdapter(); const parse = JSON.parse; let reads = 0;
		JSON.parse = (text: string, ...args: any[]) => { if (text.includes('HISTORY_SENTINEL')) reads++; return parse(text, ...args); };
		try {
			const ctx = { clean: { redact: true }, maxFileMb: 1 };
			assert.ok((await adapter.extraSessions(dir, ctx))[0].prompts[0].text.includes('sk-***'));
			await adapter.extraSessions(dir, ctx); assert.equal(reads, 1);
			assert.ok((await adapter.extraSessions(dir, { ...ctx, clean: { redact: false } }))[0].prompts[0].text.includes(secret)); assert.equal(reads, 2);
			await fs.mkdir(path.join(dir, 'projects', 'demo'), { recursive: true });
			await fs.writeFile(path.join(dir, 'projects', 'demo', 'cached.jsonl'), '{}');
			assert.deepEqual(await adapter.extraSessions(dir, ctx), []); assert.equal(reads, 3);
		} finally { JSON.parse = parse; }
	});

	await test('旧预览恢复仅索引候选，普通大历史没有平方级比较', async () => {
		const ordinary = Array.from({ length: 50000 }, (_, i) => 'prompt ' + i);
		let lookups = 0;
		const current = new Proxy(ordinary, { get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/.test(key)) lookups++;
			return Reflect.get(target, key, receiver);
		} });
		assert.equal(recoveredLegacyTexts(ordinary, current).size, 0); assert.equal(lookups, 0);
		const full = 'a'.repeat(8000) + 'tail'; const preview = full.slice(0, 8000) + `\n\n…（已截断，原文 ${full.length} 字符）`;
		assert.deepEqual([...recoveredLegacyTexts([preview], [full, full + 'different'])], [preview]);
	});

	await test('非默认 Agent 数据目录可从工具环境配置识别', async (dir) => {
		const names = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_DATA_HOME'];
		const saved = names.map((name) => process.env[name]);
		try {
			for (const name of names) process.env[name] = dir;
			assert.equal(new CodexAdapter().defaultRoot(), dir); assert.equal(new ClaudeCodeAdapter().defaultRoot(), dir);
			assert.equal(new OpencodeAdapter().defaultRoot(), path.join(dir, 'opencode'));
			for (const name of names) delete process.env[name];
			assert.equal(new CodexAdapter().defaultRoot(), path.join(os.homedir(), '.codex'));
			assert.equal(new ClaudeCodeAdapter().defaultRoot(), path.join(os.homedir(), '.claude'));
		} finally { names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }); }
	});

	await test('后来创建的数据根会被发现，重复 start 和 close 不遗留监听或计时器', async (dir) => {
		const root = path.join(dir, 'new-agent'); let calls = 0;
		const watcher = new SourceWatcher([root], () => { calls++; }, 5, 20, 10);
		try {
			watcher.start(); assert.equal(watcher.watching, false);
			await fs.mkdir(root); await fs.writeFile(path.join(root, 'session.jsonl'), '{}');
			for (let i = 0; i < 30 && !calls; i++) await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(calls > 0); assert.equal(watcher.watching, true);
			watcher.start(); const previous = calls; watcher.close();
			await fs.appendFile(path.join(root, 'session.jsonl'), '\n{}');
			await new Promise((resolve) => setTimeout(resolve, 30)); assert.equal(calls, previous);
		} finally { watcher.close(); }
	});

	await test('Cursor 按平台恢复驱动器路径、空格目录，歧义 UNC 安全回退', async () => {
		const directories = new Set(['C:\\', 'C:\\Users', 'C:\\Users\\example', 'C:\\Users\\example\\My Project']);
		assert.deepEqual(resolveCursorProject('c-Users-example-My-Project', 'win32', (p) => directories.has(p)),
			{ path: 'C:\\Users\\example\\My Project', label: 'My Project' });
		assert.equal(resolveCursorProject('server-share-project', 'win32', () => true).path, '');
		const posix = new Set(['/tmp', '/tmp/My Project']);
		assert.deepEqual(resolveCursorProject('tmp-My-Project', 'linux', (p) => posix.has(p)), { path: '/tmp/My Project', label: 'My Project' });
	});

	await test('SQLite/WAL 和 Claude 全局历史在读取或计划前遵守大小预算', async (dir) => {
		const dbFile = path.join(dir, 'opencode.db');
		await fs.writeFile(dbFile, Buffer.alloc(2048));
		await assert.rejects(new OpencodeAdapter().listSources(dir, { clean: { redact: true }, maxFileMb: 0.001 }), /大小限制/);
		const diagnosis = await diagnoseSources(emptyIndex(), { ...DEFAULT_SETTINGS, opencodeRoot: dir, maxFileMb: 0.001 }, [new OpencodeAdapter()]);
		assert.equal(diagnosis[0].status, 'error'); assert.match(diagnosis[0].reason!, /大小限制/);
		await fs.writeFile(dbFile, Buffer.alloc(512)); await fs.writeFile(`${dbFile}-wal`, Buffer.alloc(2048));
		await assert.rejects(assertSqliteBudget(dbFile, 0.001), /WAL/);
		await assert.rejects(SqliteFile.open(dbFile, 0.001), /大小限制/);
		await fs.writeFile(path.join(dir, 'history.jsonl'), 'x'.repeat(2048));
		await assert.rejects(new ClaudeCodeAdapter().extraSessions(dir, { clean: { redact: true }, maxFileMb: 0.001 }), /大小限制/);
	});

	await test('坏 JSONL 不前移游标，尾行完成后恢复；异常字段不污染会话', async (dir) => {
		const root = path.join(dir, 'source'); const file = await rollout(root, 'malformed', 'malformed', '完整指令');
		const settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), enableCodex: true, codexRoot: root };
		const index = emptyIndex(); await runSync(index, settings, [new CodexAdapter()]);
		const cursor = JSON.stringify(index.cursors[file]);
		await fs.appendFile(file, '\n{"type":"event_msg","payload":{"type":"user_message","message":"未完成');
		const bad = await runSync(index, settings, [new CodexAdapter()]);
		assert.equal(bad.report.failures.length, 1); assert.equal(JSON.stringify(index.cursors[file]), cursor);
		assert.equal(index.prompts.length, 1); assert.equal(index.sessions['codex:malformed'].orphaned, undefined);
		await fs.appendFile(file, '指令"}}\n');
		const good = await runSync(index, settings, [new CodexAdapter()]);
		assert.equal(good.report.failures.length, 0); assert.equal(index.prompts.length, 2);
		await fs.writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: { invalid: true }, cwd: 42 } }) + '\n' +
			JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: '正常文本' } }));
		const parsed = await new CodexAdapter().parse(file, { clean: { redact: false }, maxFileMb: 1 });
		assert.equal(parsed!.sessionId, 'rollout-malformed'); assert.equal(parsed!.projectPath, '');
	});

	await test('长指令完整归档、不同尾部不合并、旧预览可恢复且无源资产保留', async (dir) => {
		const root = path.join(dir, 'source');
		const first = 'a'.repeat(8000) + 'first-tail'; const second = 'a'.repeat(8000) + 'other-tail';
		assert.equal(cleanPrompt(first, { redact: false }).text, first);
		const source = await rollout(root, 'long', 'long', first, second);
		const settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), enableCodex: true, codexRoot: root, redactSecrets: false };
		const index = emptyIndex(); await runSync(index, settings, [new CodexAdapter()]);
		assert.deepEqual(index.prompts.map((p) => p.text), [first, second]);
		assert.equal(new Set(index.prompts.map((p) => p.id)).size, 2);
		let markdown = '';
		await writeMirror({ exists: async () => false, mkdir: async () => {}, read: async () => '', write: async (_, text) => { markdown = text; } }, index, settings);
		assert.ok(markdown.includes(first)); assert.ok(markdown.includes(second));
		const legacy = `${first.slice(0, 8000)}\n\n…（已截断，原文 ${first.length} 字符）`;
		index.prompts = [{ ...index.prompts[0], text: legacy }]; index.sessions['codex:long'].promptCount = 1;
		const old = parseIndex(JSON.stringify({ ...index, version: 2 })); assert.deepEqual(old.cursors, {});
		await runSync(old, settings, [new CodexAdapter()]);
		assert.deepEqual(old.prompts.map((p) => p.text), [first, second]);
		await fs.rm(source); old.prompts = [{ ...old.prompts[0], text: legacy }];
		await runSync(old, settings, [new CodexAdapter()]);
		assert.equal(old.prompts[0].text, legacy); // Never erase the only remaining asset.
	});

	await test('开启脱敏处理无源资产、标题、笔记内容与文件名，并清除主索引和备份明文', async (dir) => {
		const { plugin, vault } = await makePlugin(dir);
		const secret = 'sk-' + 'a'.repeat(24);
		await rollout(plugin.settings.codexRoot, 'active', 'active', `Use ${secret}`);
		const gone = await rollout(plugin.settings.codexRoot, 'gone', 'gone', `Keep ${secret}`);
		await plugin.sync({ silent: true });
		const oldPaths = Object.values(plugin.index.mirror);
		assert.ok(oldPaths.every((p) => p.includes(secret)));
		await fs.unlink(gone);
		await plugin.sync({ silent: true });
		assert.equal(plugin.index.sessions['codex:gone'].orphaned, true);
		await plugin.setRedaction(true);
		assert.equal(plugin.index.prompts.length, 2);
		assert.ok(plugin.index.prompts.every((p) => p.text.includes('sk-***')));
		for (const p of plugin.index.prompts) assert.equal(p.id, promptId(p.platform, p.sessionId, p.text));
		assert.ok(Object.values(plugin.index.sessions).every((s) => !s.title.includes(secret)));
		for (const old of oldPaths) await assert.rejects(fs.access(path.join(vault, old)));
		for (const p of Object.values(plugin.index.mirror)) {
			assert.ok(!p.includes(secret)); assert.ok(!p.includes('*'));
			assert.ok(!(await fs.readFile(path.join(vault, p), 'utf8')).includes(secret));
		}
		for (const p of [plugin.store.filePath, plugin.store.backupPath]) {
			const raw = await fs.readFile(p, 'utf8'); assert.ok(!raw.includes(secret)); parseIndex(raw);
		}
		await plugin.rebuild();
		assert.equal(plugin.index.prompts.length, 2);
		assert.ok(!JSON.stringify(plugin.index).includes(secret));
		const paths = JSON.stringify(plugin.index.mirror);
		await plugin.sync({ silent: true, live: true });
		assert.equal(JSON.stringify(plugin.index.mirror), paths);
		plugin.onunload(); await plugin.whenUnloaded();
	});
	await test('脱敏失败持续可见、关闭 Markdown 仍重试已有笔记，成功后关闭脱敏不还原明文', async (dir) => {
		const { plugin, adapter, vault } = await makePlugin(dir);
		const secret = 'sk-' + 'b'.repeat(24);
		await rollout(plugin.settings.codexRoot, 'a', 'a', `Use ${secret}`);
		await plugin.sync({ silent: true });
		plugin.settings.writeMarkdown = false;
		const rename = adapter.rename;
		adapter.rename = async () => { throw new Error(`cannot rename ${secret}`); };
		await plugin.setRedaction(true);
		assert.ok(plugin.healthWarning);
		assert.ok(plugin.index.pendingMirrors?.['codex:a']);
		assert.ok(!plugin.index.pendingMirrors!['codex:a'].includes(secret));
		adapter.rename = rename;
		await plugin.sync({ silent: true, live: true });
		assert.equal(plugin.healthWarning, '');
		assert.ok(!JSON.stringify(plugin.index).includes(secret));
		const mirror = plugin.index.mirror['codex:a'];
		assert.ok(!(await adapter.read(mirror)).includes(secret));
		await plugin.setRedaction(false);
		assert.ok(!JSON.stringify(plugin.index).includes(secret));
		assert.ok((await fs.readdir(vault, { recursive: true })).filter((p) => p.endsWith('.md')).length === 1);
		plugin.onunload(); await plugin.whenUnloaded();
	});
	await test('重新脱敏合并同一会话的明文与脱敏副本，不破坏其他会话', async (dir) => {
		const { plugin } = await makePlugin(dir);
		const secret = 'sk-' + 'c'.repeat(24);
		await rollout(plugin.settings.codexRoot, 'a', 'a', `Use ${secret}`, 'Use sk-***', 'Keep a separate instruction');
		await plugin.sync({ silent: true });
		assert.equal(plugin.index.prompts.length, 3);
		await plugin.setRedaction(true);
		assert.equal(plugin.index.prompts.length, 2);
		assert.deepEqual(plugin.index.prompts.map((p) => p.seq), [1, 2]);
		assert.equal(plugin.index.sessions['codex:a'].promptCount, 2);
		await plugin.rebuild();
		assert.equal(plugin.index.prompts.length, 2);
		plugin.onunload(); await plugin.whenUnloaded();
	});
	await test('脱敏设置与正在进行的同步串行执行，后续落盘不复活旧明文', async (dir) => {
		const { plugin } = await makePlugin(dir);
		await rollout(plugin.settings.codexRoot, 'a', 'a', 'Use sk-' + 'd'.repeat(24));
		let enter!: () => void, release!: () => void;
		const entered = new Promise<void>((r) => { enter = r; });
		const gate = new Promise<void>((r) => { release = r; });
		const save = plugin.store.save.bind(plugin.store); let first = true;
		plugin.store.save = async (data, options) => {
			if (first) { first = false; enter(); await gate; }
			await save(data, options);
		};
		const sync = plugin.sync({ silent: true }); await entered;
		const privacy = plugin.setRedaction(true);
		assert.equal(plugin.settings.redactSecrets, false);
		release(); await Promise.all([sync, privacy]);
		for (const p of [plugin.store.filePath, plugin.store.backupPath]) {
			assert.ok(!(await fs.readFile(p, 'utf8')).includes('d'.repeat(24)));
		}
		plugin.onunload(); await plugin.whenUnloaded();
	});
	await test('多源会话跨重载保留全部关联，丢失其中一份不误标，全部消失才失效', async (dir) => {
		const a = await rollout(dir, 'a', 'same', 'First instruction');
		const b = await rollout(dir, 'b', 'same', 'Second instruction');
		const settings = { ...DEFAULT_SETTINGS, codexRoot: dir };
		const adapter = new CodexAdapter(); let index = emptyIndex();
		await runSync(index, settings, [adapter]);
		const store = new IndexStore(path.join(dir, 'index')); await store.save(index);
		index = await new IndexStore(path.join(dir, 'index')).load();
		assert.deepEqual(index.sourceSessions?.[a], ['codex:same']);
		assert.deepEqual(index.sourceSessions?.[b], ['codex:same']);
		assert.equal((await diagnoseSources(index, settings, [adapter]))[0].missingFiles, 0);
		const removed = index.sessions['codex:same'].sourceFile; await fs.unlink(removed);
		let result = await runSync(index, settings, [adapter]);
		assert.equal(result.report.changedFiles, 0); assert.equal(result.report.failures.length, 0);
		assert.equal(index.sessions['codex:same'].orphaned, undefined);
		assert.equal(index.sessions['codex:same'].sourceFile, removed === a ? b : a);
		assert.equal(index.prompts.length, 2); assert.equal(index.sourceSessions?.[removed], undefined);
		// A previous buggy build may already have marked this live session expired.
		index.sessions['codex:same'].orphaned = true;
		await runSync(index, settings, [adapter]);
		assert.equal(index.sessions['codex:same'].orphaned, undefined);
		await fs.unlink(removed === a ? b : a);
		result = await runSync(index, settings, [adapter]);
		assert.equal(result.report.failures.length, 0);
		assert.equal(index.sessions['codex:same'].orphaned, true); assert.equal(index.prompts.length, 2);
	});
	await test('旧索引仅重解析已扫描来源以补关联，禁用平台游标不被迁移清空', async (dir) => {
		const a = await rollout(dir, 'a', 'same', 'First instruction');
		await rollout(dir, 'b', 'same', 'Second instruction');
		const settings = { ...DEFAULT_SETTINGS, codexRoot: dir };
		const adapter = new CodexAdapter(); const index = emptyIndex();
		await runSync(index, settings, [adapter]);
		delete index.sourceSessions;
		const other = '/disabled/source'; index.cursors[other] = { size: 5, mtimeMs: 5, offset: 5 };
		const result = await runSync(index, settings, [adapter]);
		assert.equal(result.report.changedFiles, 2);
		assert.ok(index.cursors[other]); assert.deepEqual(index.sourceSessions?.[a], ['codex:same']);
		assert.equal((await runSync(index, settings, [adapter])).report.changedFiles, 0);
		assert.throws(() => parseIndex(JSON.stringify({ ...index, sourceSessions: { [a]: [123] } })));
	});
	for (const corruption of ['page-type', 'cell-offset'] as const) {
		await test(`opencode ${corruption} 损坏上报失败，保留会话、资产和游标`, async (dir) => {
			const file = path.join(dir, 'opencode.db'); const db = new DatabaseSync(file);
			db.exec(`CREATE TABLE project(id TEXT, worktree TEXT);
				CREATE TABLE session(id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
				CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
				CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
				INSERT INTO project VALUES('p','/demo');
				INSERT INTO session VALUES('s','p',NULL,'/demo',1700000000000,1700000000000);
				INSERT INTO message VALUES('m','s',1700000000000,'{"role":"user"}');
				INSERT INTO part VALUES('t','m','s',1700000000000,'{"type":"text","text":"Keep this instruction"}');`);
			const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='session'").get()!.rootpage);
			const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size); db.close();
			const adapter = new OpencodeAdapter(); const index = emptyIndex();
			const settings = { ...DEFAULT_SETTINGS, opencodeRoot: dir };
			await runSync(index, settings, [adapter]); const cursors = JSON.stringify(index.cursors);
			const buf = await fs.readFile(file); const start = (page - 1) * pageSize;
			if (corruption === 'page-type') buf[start] = 0xff;
			else buf.writeUInt16BE(0, start + 8);
			await fs.writeFile(file, buf);
			const result = await runSync(index, settings, [adapter]);
			assert.equal(result.report.failures.length, 1); assert.equal(index.sessions['opencode:s'].orphaned, undefined);
			assert.equal(index.prompts.length, 1); assert.equal(JSON.stringify(index.cursors), cursors);
		});
	}
	await test('SQLite 溢出链截断或循环不得返回部分文本', async (dir) => {
		const file = path.join(dir, 'overflow.db'); const db = new DatabaseSync(file);
		db.exec('CREATE TABLE payload(body TEXT)'); db.prepare('INSERT INTO payload VALUES(?)').run('x'.repeat(40000));
		const pageSize = Number(db.prepare('PRAGMA page_size').get()!.page_size);
		const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='payload'").get()!.rootpage); db.close();
		const original = await fs.readFile(file); const start = (page - 1) * pageSize;
		let offset = start + original.readUInt16BE(start + 8);
		const varint = () => { let n = 0; for (let i = 0; i < 9; i++) { const b = original[offset++]; n = n * 128 + (b & 127); if (!(b & 128)) return n; } throw new Error('fixture varint'); };
		const total = varint(); varint();
		const minLocal = Math.floor((pageSize - 12) * 32 / 255) - 23;
		let local = minLocal + ((total - minLocal) % (pageSize - 4)); if (local > pageSize - 35) local = minLocal;
		const firstOverflow = original.readUInt32BE(offset + local);
		for (const next of [0, firstOverflow]) {
			const damaged = Buffer.from(original); damaged.writeUInt32BE(next, (firstOverflow - 1) * pageSize);
			await fs.writeFile(file, damaged);
			const reader = await SqliteFile.open(file);
			try { await assert.rejects(reader.tableRows('payload', true), /overflow chain/); } finally { await reader.close(); }
		}
	});
	await test('Antigravity 同一实例读到 WAL 元数据；未变 transcript 也重分组；失败缓存可恢复', async (dir) => {
		const logs = path.join(dir, 'brain', 's', '.system_generated', 'logs'); await fs.mkdir(logs, { recursive: true });
		await fs.writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT',
			content: 'Keep my instruction', created_at: '2026-12-10T00:00:00Z' }));
		const file = path.join(dir, 'conversation_summaries.db'); const db = new DatabaseSync(file);
		try {
			db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT)');
			db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run('s', 'test', '["file:///old-project"]');
			db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
			const mainMtime = (await fs.stat(file)).mtimeMs; const adapter = new AntigravityAdapter(); const index = emptyIndex();
			const settings = { ...DEFAULT_SETTINGS, antigravityRoot: dir };
			await runSync(index, settings, [adapter]); assert.equal(index.sessions['antigravity:s'].projectPath, fileUriToPath('file:///old-project'));
			db.prepare('UPDATE conversation_summaries SET workspace_uris=?').run('["file:///new-project"]');
			assert.equal((await fs.stat(file)).mtimeMs, mainMtime);
			const read = fs.open;
			(fs as any).open = async (p: any, ...args: any[]) => {
				if (String(p) === file) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
				return (read as any)(p, ...args);
			};
			try { await assert.rejects(adapter.prepare(dir), /EACCES/); } finally { fs.open = read; }
			const result = await runSync(index, settings, [adapter]);
			assert.equal(result.report.changedFiles, 1); assert.equal(result.report.failures.length, 0);
			assert.equal(index.sessions['antigravity:s'].projectPath, fileUriToPath('file:///new-project')); assert.equal(index.prompts.length, 1);
			assert.equal((await runSync(index, settings, [adapter])).report.changedFiles, 0);
			assert.deepEqual(adapter.watchDirs(dir), [dir]);
		} finally { db.close(); }
	});
	for (const close of [false, true]) {
		await test(`监听器等待慢同步不创建空转定时器，${close ? '关闭丢弃' : '完成合并'}后续刷新`, async () => {
			let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let calls = 0;
			const watcher = new SourceWatcher([], async () => { calls++; if (calls === 1) await gate; });
			const active = (watcher as any).flush();
			for (let i = 0; i < 100; i++) (watcher as any).schedule(true);
			assert.equal((watcher as any).timer, null); assert.equal(calls, 1);
			if (close) watcher.close();
			release(); await active;
			if (!close) {
				assert.ok((watcher as any).timer);
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(calls, close ? 1 : 2); watcher.close();
		});
	}
	console.log(`全部通过：${passed} 个审查回归场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
