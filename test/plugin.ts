import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import PromptHubPlugin from '../src/main';
import { IndexStore, emptyIndex } from '../src/core/store';
import { DEFAULT_SETTINGS, disableAllPlatforms } from '../src/types';
import { installLanguageResolver } from '../src/i18n';
import { Notice, Menu, TFile, getLanguage, FileSystemAdapter, setApiVersion } from './obsidian-mock';

(globalThis as any).window = globalThis;
let passed = 0;
async function fixture(name: string, run: (plugin: PromptHubPlugin, dir: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-plugin-'));
	try {
		const vault = path.join(dir, 'vault');
		const source = path.join(dir, 'codex', 'sessions');
		await fs.mkdir(source, { recursive: true });
		await fs.mkdir(vault, { recursive: true });
		const app = {
			vault: {
				adapter: {
					exists: async (p: string) => { try { await fs.access(path.join(vault, p)); return true; } catch { return false; } },
					mkdir: async (p: string) => { await fs.mkdir(path.join(vault, p), { recursive: true }); },
					write: async (p: string, text: string) => { await fs.writeFile(path.join(vault, p), text); },
					read: async (p: string) => fs.readFile(path.join(vault, p), 'utf8'),
				},
				getAbstractFileByPath: (p: string) => new TFile(p),
				trash: async (file: TFile) => { await fs.mkdir(path.join(vault, '.trash'), { recursive: true }); await fs.rename(path.join(vault, file.path), path.join(vault, '.trash', path.basename(file.path))); },
			},
			fileManager: { trashFile: async (file: TFile) => { await fs.mkdir(path.join(vault, '.trash'), { recursive: true }); await fs.rename(path.join(vault, file.path), path.join(vault, '.trash', path.basename(file.path))); } },
			workspace: { getLeavesOfType: () => [], detachLeavesOfType: () => {} },
		};
		// Same wiring `onload()` performs; the fixture builds the plugin by hand.
		installLanguageResolver(getLanguage);
		const plugin = new PromptHubPlugin(app as any, {} as any);
		// Only the fixture's own platform may be enabled: this test drives the real
		// plugin, which syncs `allAdapters()`, so any source left on would pull the
		// developer's own transcripts into the assertions.
		plugin.settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), codexRoot: path.join(dir, 'codex'),
			enableCodex: true, writeMarkdown: false, liveSync: false, parseWorkers: false };
		plugin.store = new IndexStore(path.join(dir, 'index'));
		plugin.index = await plugin.store.load();
		await fs.writeFile(path.join(source, 'rollout-a.jsonl'), [
			{ type: 'session_meta', payload: { id: 'a', cwd: '/project' } },
			{ type: 'event_msg', timestamp: '2026-12-10T12:00:00Z', payload: { type: 'user_message', message: '实现安全重建' } },
		].map((row) => JSON.stringify(row)).join('\n') + '\n');
		await run(plugin, dir);
		plugin.onunload(); await plugin.whenUnloaded();
		passed++; console.log(`PASS ${name}`);
	} finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function main() {
	await fixture('卸载立即关闭会话菜单，卸载后不再接受菜单请求', async (plugin) => {
		await plugin.sync({ silent: true });
		const session = plugin.index.sessions['codex:a'];
		plugin.showSessionMenu({} as MouseEvent, session, plugin.index.prompts);
		const menu = Menu.last; assert.equal(menu.native, false); assert.equal(menu.hidden, false);
		plugin.onunload(); assert.equal(menu.hidden, true);
		plugin.showSessionMenu({} as MouseEvent, session, plugin.index.prompts);
		assert.equal(Menu.last, menu); await plugin.whenUnloaded();
	});

	await fixture('初始化每个异步边界卸载后不再创建资源，收尾等待初始化退出', async (_plugin, dir) => {
		for (const stage of ['settings', 'store', 'redaction']) {
			const adapter = new FileSystemAdapter(); (adapter as any).getBasePath = () => dir;
			const host = new PromptHubPlugin({ vault: { adapter } } as any, { dir: stage } as any);
			let release!: () => void, entered!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			const started = new Promise<void>((resolve) => { entered = resolve; });
			const pause = async () => { entered(); await gate; };
			host.loadSettings = async () => {
				host.settings = { ...DEFAULT_SETTINGS, redactSecrets: stage === 'redaction' };
				if (stage === 'settings') await pause();
			};
			if (stage === 'redaction') (host as any).redactCollectedAssets = pause;
			if (stage === 'store') {
				const original = IndexStore.prototype.load;
				IndexStore.prototype.load = async function () { if (this.filePath.includes(stage)) await pause(); return emptyIndex(); };
				(host as any).__restoreLoad = () => { IndexStore.prototype.load = original; };
			}
			let registrations = 0; host.registerView = () => { registrations++; };
			try {
				const loading = host.onload(); await started;
				host.onunload(); let completed = false; void host.whenUnloaded().then(() => { completed = true; });
				await new Promise((resolve) => setImmediate(resolve)); assert.equal(completed, false);
				release(); await loading; await host.whenUnloaded();
				assert.equal(registrations, 0); assert.equal((host as any).pool, null);
			} finally { (host as any).__restoreLoad?.(); }
		}
	});
	await fixture('线程切换等待 dispose 时卸载不重建 pool，也不重复 dispose', async (plugin) => {
		let release!: () => void, entered!: () => void; let calls = 0;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const started = new Promise<void>((resolve) => { entered = resolve; });
		(plugin as any).pool = { dispose: async () => { calls++; entered(); await gate; } };
		plugin.settings.parseWorkers = true; plugin.refreshPool(); await started;
		plugin.onunload(); release(); await plugin.whenUnloaded();
		assert.equal(calls, 1); assert.equal((plugin as any).pool, null);
	});
	await fixture('初始化尚未越过交接 await 即取消不会等待自身形成死锁', async (_plugin, dir) => {
		const adapter = new FileSystemAdapter(); (adapter as any).getBasePath = () => dir;
		const host = new PromptHubPlugin({ vault: { adapter } } as any, { dir: 'cancel-early' } as any);
		let loaded = false; host.loadSettings = async () => { loaded = true; };
		const loading = host.onload(); host.onunload(); await loading; await host.whenUnloaded();
		assert.equal(loaded, false);
	});

	await fixture('清理生成笔记遵从宿主删除偏好，源文件保持不变', async (plugin, dir) => {
		plugin.settings.writeMarkdown = true; await plugin.sync({ silent: true });
		const source = path.join(dir, 'codex', 'sessions', 'rollout-a.jsonl'); const raw = await fs.readFile(source, 'utf8');
		plugin.index.sessions['codex:a'].orphaned = true;
		let trashed = 0; const trashFile = plugin.app.fileManager.trashFile.bind(plugin.app.fileManager);
		plugin.app.fileManager.trashFile = async (file) => { trashed++; await trashFile(file); };
		plugin.app.vault.trash = async () => { throw new Error('must not override deletion preferences'); };
		await (plugin as any).performCleanup(Object.values(plugin.index.sessions));
		assert.equal(trashed, 1); assert.equal(plugin.index.prompts.length, 0); assert.equal(await fs.readFile(source, 'utf8'), raw);
	});

	await fixture('配置边界容忍空值且源文件定位拒绝异常 Electron 对象', async (plugin) => {
		(plugin as any).loadData = async () => null; await plugin.loadSettings();
		assert.equal(plugin.settings.outputFolder, DEFAULT_SETTINGS.outputFolder);
		const old = (window as any).require; let revealed = '';
		try {
			(window as any).require = () => ({ shell: { showItemInFolder: (target: string) => { revealed = target; } } });
			plugin.revealSourceFile('/tmp/中文 空格'); assert.equal(revealed, '/tmp/中文 空格');
			(window as any).require = () => ({ shell: { showItemInFolder: 'invalid' } });
			Notice.messages.length = 0; plugin.revealSourceFile('/tmp/ignored'); assert.ok(Notice.messages.length);
		} finally { (window as any).require = old; }
	});

	await fixture('最低版本语言 API 显式回退，设置页沿用受支持的标题组件', async (plugin, dir) => {
		const adapter = new FileSystemAdapter(); (adapter as any).getBasePath = () => dir;
		const host = new PromptHubPlugin({ vault: { adapter } } as any, { dir: 'compat' } as any);
		host.loadSettings = async () => { throw new Error('language installed'); };
		for (const version of ['1.7.2', '1.8.7', '1.16.0']) {
			setApiVersion(version); await assert.rejects(host.onload(), /language installed/);
			const { t } = await import('../src/i18n');
			assert.equal(t('中文', 'English'), version === '1.7.2' ? 'English' : '中文');
		}
		setApiVersion('1.16.0'); installLanguageResolver(getLanguage);
	});

	await fixture('宿主不等待卸载：立即清理 UI，重载先等待旧实例安全落盘', async (plugin, dir) => {
		let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
		let railUnmounted = false, poolDisposed = false;
		(plugin as any).rail = { unmount: () => { railUnmounted = true; } };
		(plugin as any).pool = { dispose: async () => { poolDisposed = true; } };
		const operation = (plugin as any).operations.run(async () => { await gate; await plugin.store.save(plugin.index); });
		plugin.app.workspace.detachLeavesOfType = () => { throw new Error('must preserve host layout'); };
		assert.equal(plugin.onunload(), undefined); assert.equal(railUnmounted, true); assert.equal(poolDisposed, false);
		const adapter = new FileSystemAdapter(); (adapter as any).getBasePath = () => dir;
		const replacement = new PromptHubPlugin({ vault: { adapter } } as any, { dir: 'index' } as any);
		let loaded = false;
		replacement.loadSettings = async () => { loaded = true; throw new Error('handoff reached'); };
		const reloading = assert.rejects(replacement.onload(), /handoff reached/);
		await new Promise((resolve) => setImmediate(resolve)); assert.equal(loaded, false);
		release(); await operation; await plugin.whenUnloaded(); await reloading;
		assert.equal(poolDisposed, true); assert.equal(loaded, true);
		assert.equal((await new IndexStore(path.join(dir, 'index')).load()).version, plugin.index.version);
	});

	await fixture('实时同步立即持久化且静默无变化零写入', async (plugin, dir) => {
		let saves = 0;
		const save = plugin.store.save.bind(plugin.store);
		plugin.store.save = async (data) => { saves++; await save(data); };
		await plugin.sync({ silent: true, live: true });
		assert.equal((await new IndexStore(path.join(dir, 'index')).load()).prompts.length, 1);
		assert.equal(saves, 1);
		await plugin.sync({ silent: true, live: true });
		assert.equal(saves, 1);
	});
	await fixture('同步完成的提示只报文件数与新增，成功时不提失败', async (plugin) => {
		Notice.messages.length = 0;
		await plugin.sync({ silent: false });
		const finals = Notice.messages.filter((m) => m.startsWith('PromptHub：'));
		assert.equal(finals.length, 1, Notice.messages.join(' | '));
		const notice = finals[0];
		assert.match(notice, /1 个文件/);
		assert.match(notice, /新增 1 条指令/);
		// The old notice fired on parse fallbacks and announced "0 失败".
		assert.doesNotMatch(notice, /失败/);
		assert.doesNotMatch(notice, /\b0 /);
	});
	await fixture('仅 history.jsonl 更新也立即保存，重复同步零写入', async (plugin, dir) => {
		plugin.settings.enableCodex = false;
		plugin.settings.enableClaudeCode = true;
		plugin.settings.claudeRoot = path.join(dir, 'claude');
		await fs.mkdir(path.join(dir, 'claude'), { recursive: true });
		await fs.writeFile(path.join(dir, 'claude', 'history.jsonl'), JSON.stringify({
			sessionId: 'history-only', project: '/project', display: '只存在全局历史的指令', timestamp: Date.now(),
		}) + '\n');
		let saves = 0;
		const save = plugin.store.save.bind(plugin.store);
		plugin.store.save = async (data) => { saves++; await save(data); };
		await plugin.sync({ silent: true, live: true });
		assert.equal((await new IndexStore(path.join(dir, 'index')).load()).prompts.length, 1);
		plugin.index.sessions['claude-code:history-only'].updatedAt = 42;
		await plugin.sync({ silent: true, live: true });
		assert.equal(saves, 1);
	});
	await fixture('同步中的重建排队，卸载等候已接收操作且不提前处置 worker', async (plugin) => {
		let release!: () => void, entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const started = new Promise<void>((resolve) => { entered = resolve; });
		const events: string[] = [];
		const save = plugin.store.save.bind(plugin.store);
		let first = true;
		plugin.store.save = async (data) => {
			if (first) { first = false; events.push('sync:save'); entered(); await gate; }
			await save(data);
		};
		const reset = plugin.store.reset.bind(plugin.store);
		plugin.store.reset = async () => { events.push('rebuild'); return reset(); };
		const sync = plugin.sync({ silent: true, live: true });
		await started;
		const rebuild = plugin.rebuild();
		plugin.onunload();
		const unload = plugin.whenUnloaded();
		assert.deepEqual(events, ['sync:save']);
		release();
		await Promise.all([sync, rebuild, unload]);
		assert.deepEqual(events, ['sync:save', 'rebuild']);
		assert.equal(plugin.index.prompts.length, 1);
	});
	await fixture('重建保留无源资产与笔记映射', async (plugin) => {
		plugin.index.sessions['codex:gone'] = { id: 'codex:gone', platform: 'codex', sessionId: 'gone', title: '失效',
			projectPath: '/project', projectName: 'project', startedAt: 1, endedAt: 1, promptCount: 1,
			sourceFile: '/gone.jsonl', updatedAt: 1, orphaned: true };
		plugin.index.prompts.push({ id: 'gone', platform: 'codex', sessionId: 'gone', projectPath: '/project', projectName: 'project',
			text: '只存在索引中的资产', createdAt: 1, seq: 1, short: false });
		plugin.index.mirror['codex:gone'] = 'PromptHub/gone.md';
		await plugin.store.save(plugin.index);
		await plugin.rebuild();
		assert.ok(plugin.index.prompts.some((p) => p.id === 'gone'));
		assert.equal(plugin.index.mirror['codex:gone'], 'PromptHub/gone.md');
	});
	await fixture('镜像失败仍持久化指令并展示健康警告', async (plugin) => {
		plugin.settings.writeMarkdown = true;
		plugin.app.vault.adapter.write = async () => { throw new Error('simulated write failure'); };
		await plugin.sync({ silent: true, live: true });
		assert.match(plugin.healthWarning, /1 篇笔记未写入/);
		assert.equal((await new IndexStore(path.dirname(plugin.store.filePath)).load()).prompts.length, 1);
	});
	await fixture('镜像失败后无源变化也重试，仅重试失败项并清除持久警告', async (plugin, dir) => {
		plugin.settings.writeMarkdown = true;
		const firstSource = path.join(dir, 'codex', 'sessions', 'rollout-a.jsonl');
		await fs.writeFile(path.join(dir, 'codex', 'sessions', 'rollout-b.jsonl'),
			(await fs.readFile(firstSource, 'utf8')).replace('"id":"a"', '"id":"b"').replace('实现安全重建', '第二个会话'));
		const original = plugin.app.vault.adapter.write.bind(plugin.app.vault.adapter);
		const attempted: string[] = [];
		let failing = true;
		plugin.app.vault.adapter.write = async (file, text) => {
			attempted.push(file);
			if (failing && file.includes('实现安全重建')) throw new Error('simulated write failure');
			await original(file, text);
		};
		await plugin.sync({ silent: true, live: true });
		assert.equal(attempted.length, 2);
		assert.deepEqual(Object.keys(plugin.index.pendingMirrors ?? {}), ['codex:a']);
		const saved = await new IndexStore(path.join(dir, 'index')).load();
		assert.deepEqual(Object.keys(saved.pendingMirrors ?? {}), ['codex:a']);
		await plugin.sync({ silent: true, live: true });
		assert.equal(attempted.length, 3); assert.match(plugin.healthWarning, /未写入/);
		failing = false;
		await plugin.sync({ silent: true, live: true });
		assert.equal(attempted.length, 4);
		assert.ok(attempted.slice(2).every((file) => file.includes('实现安全重建')));
		assert.equal(plugin.healthWarning, ''); assert.deepEqual(plugin.index.pendingMirrors, {});
		assert.deepEqual((await new IndexStore(path.join(dir, 'index')).load()).pendingMirrors, {});
		await plugin.sync({ silent: true, live: true }); assert.equal(attempted.length, 4);
	});
	await fixture('重载后镜像失败状态仍可恢复，关闭镜像不误清警告', async (plugin, dir) => {
		plugin.settings.writeMarkdown = true;
		const original = plugin.app.vault.adapter.write.bind(plugin.app.vault.adapter);
		plugin.app.vault.adapter.write = async () => { throw new Error('simulated failure'); };
		await plugin.sync({ silent: true, live: true });
		const reloaded = new PromptHubPlugin(plugin.app, {} as any);
		reloaded.settings = { ...plugin.settings, writeMarkdown: false };
		reloaded.store = new IndexStore(path.join(dir, 'index')); reloaded.index = await reloaded.store.load();
		assert.match(reloaded.healthWarning, /等待重试/);
		await reloaded.sync({ silent: true, live: true });
		assert.match(reloaded.healthWarning, /未写入/); assert.equal(Object.keys(reloaded.index.pendingMirrors ?? {}).length, 1);
		plugin.app.vault.adapter.write = original; reloaded.settings.writeMarkdown = true;
		await reloaded.sync({ silent: true, live: true });
		assert.equal(reloaded.healthWarning, ''); assert.equal(Object.keys(reloaded.index.mirror).length, 1);
		assert.deepEqual((await new IndexStore(path.join(dir, 'index')).load()).pendingMirrors, {});
		reloaded.onunload(); await reloaded.whenUnloaded();
	});
	await fixture('损坏索引阻止同步，原件不被空数据覆盖', async (plugin) => {
		await fs.mkdir(path.dirname(plugin.store.filePath), { recursive: true });
		await fs.writeFile(plugin.store.filePath, '{broken');
		plugin.store = new IndexStore(path.dirname(plugin.store.filePath));
		await assert.rejects(plugin.store.load());
		await plugin.sync({ silent: true });
		assert.equal(await fs.readFile(plugin.store.filePath, 'utf8'), '{broken');
		assert.ok(plugin.healthWarning);
	});
	await fixture('清理先备份再回收，保存失败不发布删除后的内存状态', async (plugin) => {
		await plugin.sync({ silent: true });
		const session = plugin.index.sessions['codex:a']; session.orphaned = true;
		plugin.index.mirror[session.id] = 'a.md';
		await fs.writeFile(path.join(path.dirname(plugin.store.filePath), '..', 'vault', 'a.md'), 'asset');
		const prior = plugin.index.prompts.length;
		const save = plugin.store.save.bind(plugin.store);
		let calls = 0;
		plugin.store.save = async (data) => { calls++; if (calls === 2) throw new Error('simulated commit failure'); await save(data); };
		await (plugin as any).performCleanup([session]);
		assert.equal(plugin.index.prompts.length, prior);
		assert.ok(plugin.index.sessions[session.id]);
		assert.equal((await new IndexStore(path.dirname(plugin.store.filePath)).load()).prompts.length, prior);
		assert.ok(Notice.messages.some((m) => m.includes('清理失败')));
	});
	console.log(`全部通过：${passed} 个插件编排场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
