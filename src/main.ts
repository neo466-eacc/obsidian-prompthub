import { isRecord } from './adapters/fsx';

import { App, FileSystemAdapter, Modal, Notice, Plugin, TFile, getLanguage, requireApiVersion, type WorkspaceLeaf } from 'obsidian';

import { ParsePool } from './adapters/parse-pool';
import { allAdapters } from './adapters/registry';
import { removeOrphanSessions } from './core/cleanup';
import { diagnoseSources } from './core/diagnose';
import { redactMirrors, writeMirror } from './core/markdown';
import { checkedVaultAdapter, assertVaultTarget } from './core/vault-boundary';
import { redactIndex } from './core/privacy';
import { IndexStore, emptyIndex } from './core/store';
import { OperationQueue } from './core/operations';
import { trackShutdown, waitForShutdown } from './core/lifecycle';
import { runSync, type SyncProgress } from './core/sync';
import { SourceWatcher } from './core/watcher';
import { colon, installLanguageResolver, sep, t } from './i18n';
import { PromptHubSettingTab } from './settings';
import {
	DEFAULT_SETTINGS,
	isPlatformEnabled,
	platformRootOverride,
	type IndexData,
	type PlatformId,
	type PromptHubSettings,
	type PromptRecord,
	type SessionRecord,
} from './types';
import { insertIntoCurrentNote } from './ui/editor';
import { HoverRail } from './ui/hover';
import { installNoteHeadings } from './ui/note-headings';
import { StatusBar } from './ui/status-bar';
import { showSessionMenu } from './ui/session-menu';
import { OwnedMenu } from './ui/owned-menu';
import { PromptHubView, VIEW_TYPE_PROMPTHUB } from './ui/view';

/**
 * Destructive actions are never automatic. This is the only path that removes
 * notes, and it requires an explicit confirmation.
 */
class CleanupModal extends Modal {
	constructor(
		app: App,
		private readonly sessions: SessionRecord[],
		private readonly paths: string[],
		private readonly onConfirm: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl('h3', { text: '清理已失效会话' });
		contentEl.createEl('p', {
			text: `有 ${this.sessions.length} 个会话的源文件已从 Codex / Claude Code / Antigravity 中删除，它们的指令仍保留在 PromptHub 里。`,
		});
		contentEl.createEl('p', {
			text: '确认后先备份索引，再将以下笔记移入回收站（系统不支持时使用 Obsidian 本地回收站）。失败的会话完整保留，可重试。',
		});
		const list = contentEl.createEl('ul');
		for (const path of this.paths) list.createEl('li', { text: path });
		const row = contentEl.createDiv({ cls: 'modal-button-container' });
		const cancel = row.createEl('button', { text: '取消' });
		cancel.addEventListener('click', () => this.close());
		const confirm = row.createEl('button', {
			text: `删除 ${this.sessions.length} 个会话`,
			cls: 'mod-warning',
		});
		confirm.addEventListener('click', () => {
			this.close();
			this.onConfirm();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * The plugin shell.
 *
 * Its job is wiring: create the store, the pool, the watcher and the rail,
 * register commands, and run a sync when asked. Everything with a shape of its
 * own - parsing, merging, rendering notes, resolving an editor, the status bar -
 * lives in the module that owns it.
 */
export default class PromptHubPlugin extends Plugin {
	settings: PromptHubSettings = { ...DEFAULT_SETTINGS };
	index: IndexData = emptyIndex();
	store!: IndexStore;

	private syncing = false;
	private pendingSync = false;
	private syncRequested = false;
	private unloading = false;
	private readonly sessionMenu = new OwnedMenu();
	private shutdown: Promise<void> = Promise.resolve();
	private initialization: Promise<void> = Promise.resolve();
	private readonly operations = new OperationQueue();
	private watcher: SourceWatcher | null = null;
	private rail: HoverRail | null = null;
	lastSyncWarning = '';
	/** Worker pool for parsing; null when it could not be started. */
	private pool: ParsePool | null = null;
	private status: StatusBar | null = null;
	/** Latest progress event, so the sidebar can show a live "syncing" footer. */
	private lastProgress: SyncProgress | null = null;

	get healthWarning(): string {
		const pending = Object.keys(this.index.pendingMirrors ?? {}).length;
		return this.store?.writeBlocked ?? (this.lastSyncWarning ||
			(pending ? t(`${pending} 篇笔记未写入，等待重试`, `${pending} note(s) awaiting retry`) : ''));
	}

	get syncState(): { syncing: boolean; progress: SyncProgress | null } {
		return { syncing: this.syncing, progress: this.lastProgress };
	}

	onload(): Promise<void> {
		if (this.unloading) return Promise.resolve();
		this.initialization = this.initialize();
		return this.initialization;
	}

	private async initialize(): Promise<void> {
		// The message language follows Obsidian's. getLanguage() is 1.8.7+, so
		// the call has to tolerate the export being absent on older builds.
		installLanguageResolver(() => {
			try {
				return requireApiVersion('1.8.7') ? getLanguage() : '';
			} catch {
				return '';
			}
		});

		const basePath =
			this.app.vault.adapter instanceof FileSystemAdapter ? this.app.vault.adapter.getBasePath() : '';
		const pluginDir = this.manifest.dir ? `${basePath}/${this.manifest.dir}` : basePath;
		this.store = new IndexStore(pluginDir);
		await waitForShutdown(this.store.filePath);
		if (this.unloading) return;
		await this.loadSettings();
		if (this.unloading) return;
		try {
			this.index = await this.store.load();
		} catch (err) {
			if (!this.unloading) new Notice(`PromptHub${colon()}${(err as Error).message}`, 20000);
		}
		if (this.unloading) return;
		if (this.store.writeBlocked && this.store.canRestore) {
			new Notice(`PromptHub${colon()}${this.store.writeBlocked}`, 20000);
		}
		if (this.settings.redactSecrets && !this.store.writeBlocked) {
			try { await this.operations.run(() => this.redactCollectedAssets()); }
			catch (err) { if (!this.unloading) new Notice(t(`已有资产脱敏失败：${(err as Error).message}`, `Could not redact collected assets: ${(err as Error).message}`), 10000); }
		}

		if (this.unloading) return;

		// Parsing is decompression-bound and single-threaded would cost ~10s on a
		// cold vault. The pool is best-effort: if the worker bundle is missing or
		// cannot start, sync falls back to in-thread parsing.
		if (this.settings.parseWorkers) {
			this.pool = new ParsePool(ParsePool.defaultScriptPath());
		}

		this.registerView(VIEW_TYPE_PROMPTHUB, (leaf: WorkspaceLeaf) => new PromptHubView(leaf, this));
		installNoteHeadings(this);

		this.addRibbonIcon('message-square-quote', '打开 PromptHub', () => void this.activateView());

		this.addCommand({
			id: 'open-view',
			name: '打开侧边栏',
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: 'sync',
			name: '同步指令',
			callback: () => void this.sync({ silent: false }),
		});

		this.addCommand({
			id: 'rebuild',
			name: '重建索引',
			callback: () => void this.rebuild(),
		});

		this.addCommand({
			id: 'restore-index-backup',
			name: '恢复索引备份',
			callback: () => void this.restoreIndexBackup(),
		});

		this.addCommand({
			id: 'cleanup-orphans',
			name: '清理已失效会话',
			callback: () => void this.cleanupOrphans(),
		});

		this.addCommand({
			id: 'toggle-rail',
			name: '打开 / 关闭笔记大纲',
			callback: () => this.rail?.toggle(),
		});

		this.addCommand({
			id: 'diagnose',
			name: '诊断：对账源文件与索引',
			callback: () => void this.diagnose(),
		});

		this.addSettingTab(new PromptHubSettingTab(this.app, this));

		this.status = new StatusBar(this.addStatusBarItem());
		this.showIdleStatus();

		this.app.workspace.onLayoutReady(() => {
			if (this.unloading) return;
			if (this.settings.syncOnStartup) {
				const timer = window.setTimeout(() => void this.sync({ silent: true }), 4000);
				this.register(() => window.clearTimeout(timer));
			}
			this.refreshWatcher();
			this.refreshRail();

			// The outline follows the active note and the pane geometry, so it has
			// to re-read headings on every note switch and re-place itself when
			// sidebars collapse or the window resizes.
			this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.rail?.refresh()));
			this.registerEvent(this.app.workspace.on('layout-change', () => this.rail?.refresh()));
		});
	}

	onunload(): void {
		if (this.unloading) return;
		this.unloading = true;
		this.sessionMenu.close();
		this.watcher?.close();
		this.watcher = null;
		this.rail?.unmount();
		this.rail = null;
		this.status = null;
		// Finish accepted writes before releasing workers. A replacement instance
		// waits at onload, even though Obsidian does not await this hook.
		const draining = Promise.all([this.operations.close(), this.initialization.catch(() => {})])
			.then(async () => {
				const pool = this.pool;
				this.pool = null;
				await pool?.dispose();
			})
			.catch((err: unknown) => { console.error('[PromptHub] shutdown failed', err); });
		this.shutdown = this.store ? trackShutdown(this.store.filePath, draining) : draining;
	}

	/** Tests and explicit host shutdown handoffs can await the safe drain. */
	whenUnloaded(): Promise<void> { return this.shutdown; }

	/**
	 * (Re)creates the parsing pool.
	 *
	 * The pool holds worker threads, so it is torn down and rebuilt when the
	 * setting changes rather than being toggled inside.
	 */
	refreshPool(): void {
		if (this.unloading) return;
		void this.operations.run(async () => {
			if (this.unloading) return;
			const wasRunning = this.pool !== null;
			const previous = this.pool;
			this.pool = null;
			await previous?.dispose();
			if (this.unloading || !this.settings.parseWorkers) return;
			this.pool = new ParsePool(ParsePool.defaultScriptPath());
			if (!wasRunning) new Notice(t('PromptHub 已启用多线程解析', 'PromptHub: worker pool enabled'));
		}).catch((err) => new Notice(t(`解析线程切换失败：${(err as Error).message}`, `Worker pool switch failed: ${(err as Error).message}`)));
	}

	/** (Re)mounts the hover rail. Called on load and when its settings change. */
	refreshRail(): void {
		if (this.unloading) return;
		this.rail?.unmount();
		this.rail = null;
		if (!this.settings.hoverRail) return;
		this.rail = new HoverRail(this);
		this.rail.mount();
	}

	/**
	 * (Re)builds the directory watcher. Called on load and whenever a setting
	 * that affects the watched roots changes.
	 */
	refreshWatcher(): void {
		this.watcher?.close();
		this.watcher = null;
		if (this.unloading || !this.settings.liveSync) return;

		const roots: string[] = [];
		for (const adapter of allAdapters()) {
			if (!isPlatformEnabled(adapter.id, this.settings)) continue;
			const root = platformRootOverride(adapter.id, this.settings) || adapter.defaultRoot();
			const dirs = adapter.watchDirs ? adapter.watchDirs(root) : [root];
			for (const dir of dirs) {
				roots.push(dir);
			}
		}
		if (roots.length === 0) return;

		this.watcher = new SourceWatcher(roots, () => this.sync({ silent: true, live: true }));
		this.watcher.start();
	}

	async loadSettings(): Promise<void> {
		const loaded: unknown = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, isRecord(loaded) ? loaded : {});
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** Changing privacy is serialized with sync, rebuild and cleanup. */
	async setRedaction(enabled: boolean): Promise<void> {
		if (this.unloading) return;
		try {
			await this.operations.run(async () => {
				this.settings.redactSecrets = enabled;
				await this.saveSettings();
				if (enabled) await this.redactCollectedAssets();
			});
		} catch (err) {
			new Notice(t(`脱敏设置未完整应用：${(err as Error).message}`, `Redaction could not finish: ${(err as Error).message}`), 10000);
		}
	}

	private mirrorAdapter() {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? checkedVaultAdapter(adapter, adapter.getBasePath()) : adapter;
	}

	private async redactCollectedAssets(): Promise<void> {
		this.store.assertWritable();
		redactIndex(this.index, this.settings.minPromptChars);
		await redactMirrors(this.mirrorAdapter(), this.index);
		await this.saveIndex(this.index);
		this.refreshViews();
		this.showIdleStatus();
	}

	private saveIndex(index: IndexData): Promise<void> {
		return this.store.save(index, { redactSecrets: this.settings.redactSecrets, minPromptChars: this.settings.minPromptChars });
	}

	private showIdleStatus(): void {
		if (this.unloading) return;
		this.status?.showIdle(this.index.prompts.length, Object.keys(this.index.sessions).length, this.healthWarning);
	}

	/** Re-render every view that reads the index. Public: settings also calls it. */
	refreshViews(): void {
		if (this.unloading) return;
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PROMPTHUB)) {
			const view = leaf.view;
			if (view instanceof PromptHubView) view.refresh();
		}
		this.rail?.refresh();
		// Mid-sync refreshes (the first-batch flush) must not wipe the progress
		// bar; the finally block restores the idle label when the run ends.
		if (!this.syncing) this.showIdleStatus();
	}

	async copyPrompt(text: string, successMessage?: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice(successMessage ?? t('已复制指令', 'Prompt copied'));
		} catch {
			new Notice(t('复制失败', 'Copy failed'));
		}
	}

	insertPrompt(text: string): void {
		try {
			const result = insertIntoCurrentNote(this.app.workspace, text);
			switch (result.status) {
				case 'inserted': new Notice(t(`已插入当前笔记：${result.path}`, `Inserted into ${result.path}`)); break;
				case 'no-note': new Notice(t('请先打开并选中要插入的笔记', 'Open a note and place the cursor first')); break;
				case 'preview': new Notice(t('当前笔记处于阅读模式，请切换到编辑模式后插入', 'This note is in reading mode - switch to editing to insert')); break;
				case 'unchanged': new Notice(t('笔记内容未变化：指令为空、与选中文本相同，或编辑器未接受插入', 'Nothing changed: empty prompt, identical to the selection, or the editor refused the insert')); break;
				case 'not-applied': new Notice(t('插入未应用到当前笔记，请重新点击笔记正文后重试', 'Insert did not apply - click into the note and try again')); break;
			}
		} catch (err) {
			console.error('[PromptHub] 插入指令失败', err);
			new Notice(t(`插入失败：${(err as Error).message}`, `Insert failed: ${(err as Error).message}`));
		}
	}

	async openMirrorFor(platform: PlatformId, sessionId: string): Promise<void> {
		const key = `${platform}:${sessionId}`;
		const path = this.index.sessions[key]?.mirrorPath ?? this.index.mirror[key];
		if (!path) {
			new Notice(t('这个会话还没有生成笔记', 'No note has been generated for this session yet'));
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
		else new Notice(t('笔记文件已不存在，请先同步', 'The note file is gone - sync first'));
	}

	async activateView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_PROMPTHUB);
		if (existing.length > 0) {
			await this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: VIEW_TYPE_PROMPTHUB, active: true });
		await this.app.workspace.revealLeaf(leaf);
	}

	async sync(options: { silent: boolean; live?: boolean }): Promise<void> {
		if (this.unloading) return;
		if (this.syncRequested) {
			// Queue instead of dropping: a prompt that arrived mid-sync must not
			// wait for the next unrelated change.
			this.pendingSync = true;
			if (!options.silent) new Notice(t('PromptHub 正在同步，请稍候', 'PromptHub is already syncing'));
			return;
		}
		this.syncRequested = true;
		try {
			await this.operations.run(async () => {
				do {
					this.pendingSync = false;
					await this.syncOnce(options);
					options = { silent: true, live: true };
				} while (this.pendingSync && !this.unloading);
			});
		} catch (err) {
			new Notice(`PromptHub${colon()}${(err as Error).message}`);
		} finally {
			this.syncRequested = false;
		}
	}

	private async syncOnce(options: { silent: boolean; live?: boolean }): Promise<void> {
		this.store.assertWritable();
		this.syncing = true;

		const notice = options.silent ? null : new Notice(t('PromptHub 同步中…', 'PromptHub syncing…'), 0);
		const before = this.index.prompts.length;
		const stateBefore = JSON.stringify([this.index.sessions, this.index.prompts, this.index.cursors, this.index.mirror, this.index.pendingMirrors, this.index.sourceSessions]);
		this.lastSyncWarning = '';

		try {
			const result = await runSync(
				this.index,
				this.settings,
				allAdapters(),
				(progress) => {
					if (this.unloading) return;
					this.lastProgress = progress;
					this.status?.showProgress(progress);
					notice?.setMessage(`PromptHub 同步中 ${progress.done}/${progress.total} — ${progress.message}`);
				},
				async (sessionKeys) => {
					// First batch is merged: write its notes and persist, so a cold
					// vault shows content in a couple of seconds.
					if (this.settings.writeMarkdown) {
						await writeMirror(this.mirrorAdapter(), this.index, this.settings, sessionKeys);
					}
					await this.saveIndex(this.index);
					// Repaint on the next tick instead of awaiting it. Rebuilding the
					// sidebar synchronously here stalls the parse loop, and a progress
					// bar frozen at "17/270" reads as a hang - which is exactly what
					// it looked like. The notes are already on disk and the index is
					// saved, so one frame later is indistinguishable to the user.
					window.setTimeout(() => this.refreshViews(), 0);
				},
				{ pool: this.pool },
			);

			this.index = result.index;
			const changed = stateBefore !== JSON.stringify([this.index.sessions, this.index.prompts, this.index.cursors, this.index.mirror, this.index.pendingMirrors, this.index.sourceSessions]);

						if (changed || !options.live) {
				await writeMirror(this.mirrorAdapter(), this.index, this.settings);
			} else {
				const pending = Object.keys(this.index.pendingMirrors ?? {});
				if (pending.length) await writeMirror(this.mirrorAdapter(), this.index, this.settings, pending);
			}

			// Commit every changed live sync, including history-only and orphan state changes.
			// A quiet no-op live sync still performs zero writes.
			const committedChange = stateBefore !== JSON.stringify([this.index.sessions, this.index.prompts, this.index.cursors, this.index.mirror, this.index.pendingMirrors, this.index.sourceSessions]);
			if (committedChange || !options.live) await this.saveIndex(this.index);
			const failures = result.report.failures.length;
			const errors = [...new Set(Object.values(this.index.pendingMirrors ?? {}))];
			const failed = failures + errors.length;

			// Only real problems raise the warning flag. Falling back to
			// in-thread parsing is slower, not wrong, so it stays out of here -
			// it used to make the notice fire with "0 failed" and nothing to do.
			const warningParts: string[] = [];
			if (failures > 0) {
				warningParts.push(t(`${failures} 个文件解析失败`, `${failures} file(s) failed to parse`));
			}
			if (errors.length > 0) {
				warningParts.push(t(`${errors.length} 篇笔记未写入`, `${errors.length} note(s) not written`));
			}
			this.lastSyncWarning = warningParts.join(sep());
			if (failed) console.warn('[PromptHub] 同步未完整完成', result.report.failures, errors);

			if (result.report.parseFallbacks > 0) {
				console.warn(
					`[PromptHub] ${result.report.parseFallbacks} 个文件退回主线程解析` +
						(this.pool?.brokenReason ? `（线程池不可用：${this.pool.brokenReason}）` : '（线程池未启用）'),
				);
			}

			if (committedChange || !options.live) this.refreshViews();

			// One notice, always the same shape: how many files, what went
			// wrong, what was added. The old pair of notices could both fire,
			// and the first one announced zeros.
			if (!options.silent) {
				const added = this.index.prompts.length - before;
				const scanned = result.report.platforms.reduce((sum, platform) => sum + platform.files, 0);
				const parts = [t(`${scanned} 个文件`, `${scanned} file(s)`)];
				if (failures > 0) parts.push(t(`${failures} 个失败`, `${failures} failed`));
				if (errors.length > 0) parts.push(t(`${errors.length} 篇笔记未写入`, `${errors.length} notes not written`));
				if (result.report.repairedSessions > 0) {
					parts.push(t(`修复 ${result.report.repairedSessions} 个会话`, `repaired ${result.report.repairedSessions} session(s)`));
				}
				parts.push(added > 0 ? t(`新增 ${added} 条指令`, `${added} new prompt(s)`) : t('无新增', 'nothing new'));
				new Notice(`PromptHub${colon()}${parts.join(sep())}`, failed ? 10000 : 5000);
			}

			for (const platform of result.report.platforms) {
				if (!platform.available) {
					console.warn(`[PromptHub] 未检测到 ${platform.label} 数据目录：${platform.root}`);
				}
			}
		} catch (err) {
			console.error('[PromptHub] sync failed', err);
			this.lastSyncWarning = `同步失败：${(err as Error).message}`;
			new Notice(t(t(`PromptHub 同步失败：${(err as Error).message}`, `PromptHub sync failed: ${(err as Error).message}`), `PromptHub sync failed: ${(err as Error).message}`));
		} finally {
			notice?.hide();
			this.syncing = false;
			this.lastProgress = null;
			this.showIdleStatus();
			this.refreshViews();
		}
	}

	async rebuild(): Promise<void> {
		if (this.unloading) return;
		try {
			await this.operations.run(async () => {
				this.index = await this.store.reset({ redactSecrets: this.settings.redactSecrets, minPromptChars: this.settings.minPromptChars });
				this.refreshViews();
				new Notice(t('PromptHub 已保留指令资产，正在完整重新扫描…', 'PromptHub kept every collected prompt and is rescanning from scratch…'));
				await this.syncOnce({ silent: false });
			});
		} catch (err) {
			new Notice(t(`PromptHub 重建失败：${(err as Error).message}`, `PromptHub rebuild failed: ${(err as Error).message}`), 10000);
		}
	}

	private async restoreIndexBackup(): Promise<void> {
		if (this.unloading) return;
		if (!this.store.canRestore) {
			new Notice(t('没有待恢复的有效备份；索引异常时请先重新加载插件', 'No valid backup to restore - reload the plugin first'));
			return;
		}
		const modal = new Modal(this.app);
		modal.contentEl.createEl('h3', { text: '恢复索引备份' });
		modal.contentEl.createEl('p', { text: '将恢复最近有效备份。损坏的主索引会另存为 index.json.corrupt-*，备份之后新增的指令可能需要重新扫描。' });
		const button = modal.contentEl.createEl('button', { text: '确认恢复' });
		button.addEventListener('click', () => {
			modal.close();
			void this.operations.run(async () => {
				this.index = await this.store.restoreBackup();
				if (this.settings.redactSecrets) await this.redactCollectedAssets();
				this.refreshViews();
				new Notice(t('PromptHub 索引已恢复，可继续同步', 'PromptHub index restored'));
			}).catch((err) => new Notice(t(`恢复失败：${(err as Error).message}`, `Restore failed: ${(err as Error).message}`), 10000));
		});
		modal.open();
	}

	async diagnose(): Promise<void> {
		const rows = await diagnoseSources(this.index, this.settings, allAdapters());
		const lines = rows.map((row) => {
			if (row.status === 'missing') {
				return t(`${row.label}：目录不存在 — ${row.root}`, `${row.label}: no data directory — ${row.root}`);
			}
			if (row.status === 'error') {
				return t(`${row.label}：扫描不完整 — ${row.reason}`, `${row.label}: scan incomplete — ${row.reason}`);
			}
			const head = t(
				`${row.label}：源文件 ${row.files}，会话 ${row.sessions}，指令 ${row.prompts}`,
				`${row.label}: ${row.files} file(s), ${row.sessions} session(s), ${row.prompts} prompt(s)`,
			);
			const tail = row.missingFiles > 0
				? t(`，未收录文件 ${row.missingFiles}`, `, ${row.missingFiles} not collected`)
				: t('，全部已收录', ', all collected');
			return head + tail;
		});
		const text = lines.join('\n');
		// The diagnostic Notice is user initiated and avoids persistent console copies.
		new Notice(text, 20000);
	}

	async cleanupOrphans(): Promise<void> {
		const orphans = Object.values(this.index.sessions).filter((s) => s.orphaned);
		if (orphans.length === 0) {
			new Notice(t('没有已失效的会话', 'No expired sessions'));
			return;
		}
		const paths = [...new Set(orphans.flatMap((s) => [this.index.mirror[s.id], s.mirrorPath]).filter((p): p is string => !!p))];
		new CleanupModal(this.app, orphans, paths, () => void this.performCleanup(orphans)).open();
	}

	private async performCleanup(orphans: SessionRecord[]): Promise<void> {
		if (this.unloading) return;
		try {
			await this.operations.run(async () => {
				this.store.assertWritable();
				const current = orphans.map((s) => this.index.sessions[s.id]).filter((s) => s?.orphaned);
				await this.saveIndex(this.index);
				const candidate = structuredClone(this.index);
				const result = await removeOrphanSessions({
					exists: (path) => this.mirrorAdapter().exists(path),
					trash: async (path) => {
						const adapter = this.app.vault.adapter;
						if (adapter instanceof FileSystemAdapter) await assertVaultTarget(adapter.getBasePath(), path);
						const file = this.app.vault.getAbstractFileByPath(path);
						if (!(file instanceof TFile)) throw new Error('笔记未就绪，稍后重试');
						await this.app.fileManager.trashFile(file);
					},
				}, candidate, current);
				await this.saveIndex(candidate);
				this.index = candidate;
				this.refreshViews();
				for (const failure of result.failures) console.error('[PromptHub] 清理失败', failure);
				const done = t(
					`已清理 ${result.removedSessions} 个会话，移入回收站 ${result.removedNotes} 篇笔记`,
					`Removed ${result.removedSessions} session(s), ${result.removedNotes} note(s) trashed`,
				);
				const leftover = result.failures.length
					? t(`；${result.failures.length} 个失败，记录已保留，可重试`, `; ${result.failures.length} failed, kept for retry`)
					: '';
				new Notice(done + leftover);
			});
		} catch (err) {
			new Notice(t(`清理失败：${(err as Error).message}`, `Cleanup failed: ${(err as Error).message}`), 10000);
		}
	}

	showSessionMenu(event: MouseEvent, session: SessionRecord, prompts: PromptRecord[]): void {
		if (!this.unloading) showSessionMenu(event, session, prompts, this, this.sessionMenu);
	}

	revealSourceFile(path: string): void {
		try {
			const electron: unknown = (window as unknown as { require?: (m: string) => unknown }).require?.('electron');
			if (!isRecord(electron) || !isRecord(electron.shell) || typeof electron.shell.showItemInFolder !== 'function') throw new Error('文件管理器不可用');
			const reveal = electron.shell.showItemInFolder as (target: string) => void;
			reveal(path);
		} catch {
			new Notice(t('无法打开文件位置', 'Could not reveal the file'));
		}
	}
}
