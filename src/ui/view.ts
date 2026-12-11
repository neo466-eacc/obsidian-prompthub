import { ItemView, Notice, setIcon, type WorkspaceLeaf } from 'obsidian';

import type { SyncProgress } from '../core/sync';
import type { IndexData, PlatformId, PromptHubSettings, PromptRecord, SessionRecord } from '../types';
import {
	buildPlatformFilter,
	buildProjectGroups,
	recentPrompts,
	type PlatformFilter,
	type PlatformFilterItem,
	type ProjectGroup,
} from './view-model';
import { PLATFORM_LABEL, PLATFORM_ORDER } from '../types';
import { preserveEditorFocus } from './editor';
import { keyboardButton } from './keyboard';
import { OwnedMenu } from './owned-menu';

export const VIEW_TYPE_PROMPTHUB = 'prompthub-view';

export interface PromptHubViewHost {
	readonly index: IndexData;
	readonly settings: Pick<PromptHubSettings, 'hoverRailLimit' | 'liveSync'>;
	readonly healthWarning: string;
	readonly syncState: { syncing: boolean; progress: SyncProgress | null };
	sync(options: { silent: boolean; live?: boolean }): Promise<void>;
	copyPrompt(text: string): Promise<void>;
	insertPrompt(text: string): void;
	openMirrorFor(platform: PlatformId, sessionId: string): Promise<void>;
	showSessionMenu(event: MouseEvent, session: SessionRecord, prompts: PromptRecord[]): void;
}

function pad(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

function shortDate(ms: number): string {
	if (!ms) return '';
	const d = new Date(ms);
	const now = new Date();
	const sameYear = d.getFullYear() === now.getFullYear();
	return sameYear ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}`;
}

function shortTime(ms: number): string {
	if (!ms) return '';
	const d = new Date(ms);
	return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export class PromptHubView extends ItemView {
	private query = '';
	private readonly platformMenu = new OwnedMenu();
	private platform: PlatformFilter = 'all';
	/**
	 * `tree` is the platform -> project -> session drill-down.
	 * `recent` is a flat time-ordered list, the same thing the hover rail shows,
	 * folded in here so the rail can be freed up for note-local navigation.
	 */
	private mode: 'tree' | 'recent' = 'tree';
	/** Remember explicit expansions; existing and newly synced groups start closed. */
	private expandedProjects = new Set<string>();
	private expandedSessions = new Set<string>();
	private searchEl: HTMLInputElement | null = null;

	constructor(leaf: WorkspaceLeaf, private readonly host: PromptHubViewHost) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_PROMPTHUB;
	}

	getDisplayText(): string {
		return 'PromptHub';
	}

	getIcon(): string {
		return 'message-square-quote';
	}

	async onOpen(): Promise<void> {
		this.render();
	}

	async onClose(): Promise<void> {
		this.platformMenu.close();
		this.contentEl.empty();
	}

	refresh(): void {
		const scroll = this.contentEl.querySelector<HTMLElement>('.ph-scroll');
		const top = scroll ? scroll.scrollTop : 0;
		this.render();
		if (top > 0) {
			const next = this.contentEl.querySelector<HTMLElement>('.ph-scroll');
			if (next) next.scrollTop = top;
		}
	}

	private buildGroups(): ProjectGroup[] {
		return buildProjectGroups(this.host.index, this.platform, this.query);
	}

	private render(): void {
		const focused = this.contentEl.ownerDocument?.activeElement?.getAttribute('data-ph-control');
		this.renderContent();
		if (focused) {
			Array.from(this.contentEl.querySelectorAll<HTMLElement>('[data-ph-control]'))
				.find((el) => el.getAttribute('data-ph-control') === focused)?.focus();
		}
	}

	private renderContent(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass('prompthub-root');

		this.renderToolbar(root);
		this.renderPlatformFilter(root);

		const scroll = root.createDiv({ cls: 'ph-scroll' });

		if (this.mode === 'recent') {
			this.renderRecent(scroll);
			this.renderFooter(root);
			return;
		}

		const groups = this.buildGroups();

		if (groups.length === 0) {
			this.renderEmpty(scroll);
		} else {
			for (const group of groups) {
				this.renderProject(scroll, group);
			}
		}

		this.renderFooter(root);
	}

	/**
	 * Flat, newest-first list of prompts across every project.
	 *
	 * This is the view the hover rail used to own. Folding it into the sidebar
	 * gives it search, platform filtering and full-height scrolling for free,
	 * and frees the rail to do something the sidebar cannot: follow the note
	 * you are currently editing.
	 */
	private renderRecent(parent: HTMLElement): void {
		const sorted = recentPrompts(this.host.index, this.platform, this.query, this.host.settings.hoverRailLimit);

		if (sorted.length === 0) {
			this.renderEmpty(parent);
			return;
		}

		const wrap = parent.createDiv({ cls: 'ph-recent' });
		for (const prompt of sorted) {
			this.renderRecentItem(wrap, prompt);
		}
	}

	private renderRecentItem(parent: HTMLElement, prompt: PromptRecord): void {
		const card = parent.createDiv({ cls: `ph-prompt ph-recent-item${prompt.short ? ' is-short' : ''}` });

		const head = card.createDiv({ cls: 'ph-recent-head' });
		head.createSpan({ cls: `ph-dot ph-dot--${prompt.platform}` });
		const project = head.createSpan({ cls: 'ph-recent-project', text: prompt.projectName });
		project.setAttr('title', prompt.projectPath || prompt.projectName);
		head.createSpan({ cls: 'ph-recent-time', text: shortTime(prompt.createdAt) });

		const text = card.createDiv({ cls: 'ph-prompt-text', text: prompt.text });
		text.setAttr('aria-expanded', 'false');
		keyboardButton(text, `prompt:${prompt.id}`, () => {
			const expanded = !card.hasClass('is-expanded');
			card.toggleClass('is-expanded', expanded);
			text.setAttr('aria-expanded', String(expanded));
		});

		const foot = card.createDiv({ cls: 'ph-prompt-foot' });
		const open = foot.createEl('button', { cls: 'ph-recent-open', text: '打开会话' });
		open.addEventListener('click', (event) => {
			event.stopPropagation();
			void this.host.openMirrorFor(prompt.platform, prompt.sessionId);
		});

		this.renderPromptActions(foot, prompt);
	}

	private renderPromptActions(foot: HTMLElement, prompt: PromptRecord): void {
		const actions = foot.createDiv({ cls: 'ph-actions' });

		const copyBtn = actions.createEl('button', { cls: 'ph-icon-btn', attr: { 'aria-label': '复制', title: '复制' } });
		setIcon(copyBtn, 'copy');
		copyBtn.addEventListener('click', (event) => {
			event.stopPropagation();
			void this.copy(prompt.text);
		});

		const insertBtn = actions.createEl('button', {
			cls: 'ph-icon-btn',
			attr: { 'aria-label': '插入到当前笔记', title: '插入到当前笔记' },
		});
		setIcon(insertBtn, 'corner-down-left');
		insertBtn.addEventListener('mousedown', preserveEditorFocus);
		insertBtn.addEventListener('click', (event) => {
			event.stopPropagation();
			this.insert(prompt.text);
		});
	}

	private renderToolbar(root: HTMLElement): void {
		const bar = root.createDiv({ cls: 'ph-toolbar' });

		const search = bar.createDiv({ cls: 'ph-search' });
		const icon = search.createSpan({ cls: 'ph-search-icon' });
		setIcon(icon, 'search');

		const input = search.createEl('input', {
			cls: 'ph-search-input',
			attr: { type: 'text', placeholder: '搜索指令…', spellcheck: 'false' },
		});
		input.value = this.query;
		input.addEventListener('input', () => {
			this.query = input.value;
			this.render();
			const next = this.contentEl.querySelector<HTMLInputElement>('.ph-search-input');
			if (next) {
				next.focus();
				next.setSelectionRange(next.value.length, next.value.length);
			}
		});
		this.searchEl = input;

		const modeBtn = bar.createEl('button', {
			cls: `ph-icon-btn${this.mode === 'recent' ? ' is-active' : ''}`,
			attr: {
				'aria-label': this.mode === 'tree' ? '查看最近指令' : '返回分层视图',
				title: this.mode === 'tree' ? '最近指令（按时间排序）' : '分层视图（平台 → 项目 → 会话）',
			},
		});
		setIcon(modeBtn, this.mode === 'tree' ? 'history' : 'list-tree');
		modeBtn.addEventListener('click', () => {
			this.mode = this.mode === 'tree' ? 'recent' : 'tree';
			this.render();
		});

		const syncBtn = bar.createEl('button', {
			cls: 'ph-icon-btn',
			attr: { 'aria-label': '同步', title: '同步' },
		});
		setIcon(syncBtn, 'refresh-cw');
		syncBtn.addEventListener('click', () => { void this.syncFromButton(syncBtn); });
	}

	/**
	 * The platform filter.
	 *
	 * Counts live in the tooltip, not in the chip: `Claude Code 217` is 40%
	 * wider than `Claude Code`, and four of those do not fit a sidebar. The
	 * count is still one hover away, and an empty platform stays visibly dimmed,
	 * which is the part that actually needs to be seen at a glance.
	 *
	 * Past `CHIP_ROW_MAX_PLATFORMS` the row is replaced by a single button that
	 * opens a menu, so the width stops depending on how many platforms exist.
	 */
	private renderPlatformFilter(root: HTMLElement): void {
		const model = buildPlatformFilter(this.host.index, PLATFORM_ORDER);
		const row = root.createDiv({ cls: 'ph-chips' });

		if (model.kind === 'chips') {
			for (const item of model.items) {
				const chip = row.createEl('button', {
					cls: `ph-chip${this.platform === item.id ? ' is-active' : ''}${item.count === 0 ? ' is-empty' : ''}`,
					attr: { title: `${item.label}：${item.count} 条指令`, 'aria-label': `${item.label}，${item.count} 条指令` },
				});
				chip.createSpan({ cls: 'ph-chip-label', text: item.label });
				chip.addEventListener('click', () => this.selectPlatform(item.id));
			}
			return;
		}

		const current = model.items.find((item) => item.id === this.platform) ?? model.items[0];
		const button = row.createEl('button', {
			cls: 'ph-chip ph-chip--select is-active',
			attr: {
				title: `平台筛选：${current.label}（${current.count} 条指令）`,
				'aria-label': `平台筛选：${current.label}`,
			},
		});
		button.createSpan({ cls: 'ph-chip-label', text: current.label });
		setIcon(button.createSpan({ cls: 'ph-chip-chevron' }), 'chevron-down');
		button.addEventListener('click', (event) => this.openPlatformMenu(event, model.items));

		if (model.items.length > 0 && current.count === 0) button.addClass('is-empty');
	}

	private selectPlatform(id: PlatformFilter): void {
		if (this.platform === id) return;
		this.platform = id;
		this.render();
	}

	private openPlatformMenu(event: MouseEvent, items: PlatformFilterItem[]): void {
		const menu = this.platformMenu.create();
		for (const item of items) {
			menu.addItem((entry) => {
				entry.setTitle(`${item.label}（${item.count}）`);
				if (item.id === this.platform) entry.setIcon('check');
				entry.onClick(() => this.selectPlatform(item.id));
			});
		}
		this.platformMenu.showAtMouseEvent(event);
	}

	private renderProject(parent: HTMLElement, group: ProjectGroup): void {
		const collapsed = !this.expandedProjects.has(group.key);

		const wrap = parent.createDiv({ cls: 'ph-project' });
		const head = wrap.createDiv({ cls: 'ph-project-head' });

		const chevron = head.createSpan({ cls: 'ph-chevron' });
		setIcon(chevron, collapsed ? 'chevron-right' : 'chevron-down');

		head.createSpan({ cls: 'ph-project-name', text: group.name });
		head.createSpan({ cls: 'ph-badge', text: String(group.promptCount) });

		if (group.projectPath) head.setAttr('title', group.projectPath);
		head.setAttr('aria-expanded', String(!collapsed));
		keyboardButton(head, `project:${group.key}`, () => {
			if (collapsed) this.expandedProjects.add(group.key);
			else this.expandedProjects.delete(group.key);
			this.render();
		});

		if (collapsed) return;

		const body = wrap.createDiv({ cls: 'ph-project-body' });
		for (const entry of group.sessions) {
			this.renderSession(body, entry.session, entry.prompts);
		}
	}

	private renderSession(parent: HTMLElement, session: SessionRecord, prompts: PromptRecord[]): void {
		const key = `${session.platform}:${session.sessionId}`;
		const collapsed = !this.expandedSessions.has(key);

		const wrap = parent.createDiv({ cls: `ph-session${session.orphaned ? ' is-orphaned' : ''}` });
		const head = wrap.createDiv({ cls: 'ph-session-head' });

		const chevron = head.createSpan({ cls: 'ph-chevron' });
		setIcon(chevron, collapsed ? 'chevron-right' : 'chevron-down');

		head.createSpan({ cls: `ph-dot ph-dot--${session.platform}` });

		const title = head.createSpan({ cls: 'ph-session-title', text: session.title });
		title.setAttr('title', session.title);

		if (session.orphaned) {
			const tag = head.createSpan({ cls: 'ph-orphan-tag', text: '已失效' });
			tag.setAttr('title', `源会话已从 ${PLATFORM_LABEL[session.platform] ?? session.platform} 中删除，指令仍完整保留`);
		}

		const meta = head.createSpan({ cls: 'ph-session-meta' });
		meta.createSpan({ cls: 'ph-count', text: `${prompts.length}` });
		meta.createSpan({ cls: 'ph-date', text: shortDate(session.endedAt || session.startedAt) });

		head.setAttr('aria-expanded', String(!collapsed));
		keyboardButton(head, `session:${key}`, () => {
			if (collapsed) this.expandedSessions.add(key);
			else this.expandedSessions.delete(key);
			this.render();
		});

		head.addEventListener('keydown', (event) => {
			if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
			event.preventDefault();
			const rect = head.getBoundingClientRect();
			const MenuEvent = head.ownerDocument.defaultView?.MouseEvent ?? MouseEvent;
			this.host.showSessionMenu(new MenuEvent('contextmenu', { clientX: rect.left, clientY: rect.top + rect.height, view: head.ownerDocument.defaultView }), session, prompts);
		});
		head.addEventListener('contextmenu', (event) => {
			event.preventDefault();
			this.host.showSessionMenu(event, session, prompts);
		});

		if (collapsed) return;

		const body = wrap.createDiv({ cls: 'ph-session-body' });
		for (const prompt of prompts) {
			this.renderPrompt(body, prompt);
		}
	}

	private renderPrompt(parent: HTMLElement, prompt: PromptRecord): void {
		const card = parent.createDiv({ cls: `ph-prompt${prompt.short ? ' is-short' : ''}` });

		const text = card.createDiv({ cls: 'ph-prompt-text', text: prompt.text });
		text.setAttr('aria-expanded', 'false');
		keyboardButton(text, `prompt:${prompt.id}`, () => {
			const expanded = !card.hasClass('is-expanded');
			card.toggleClass('is-expanded', expanded);
			text.setAttr('aria-expanded', String(expanded));
		});

		const foot = card.createDiv({ cls: 'ph-prompt-foot' });
		foot.createSpan({ cls: 'ph-time', text: shortTime(prompt.createdAt) });
		foot.createSpan({ cls: 'ph-seq', text: `#${prompt.seq}` });

		this.renderPromptActions(foot, prompt);
	}

	private renderEmpty(parent: HTMLElement): void {
		const { index } = this.host;
		const box = parent.createDiv({ cls: 'ph-empty' });

		if (index.prompts.length === 0) {
			box.createDiv({ cls: 'ph-empty-title', text: '还没有采集到指令' });
			box.createDiv({
				cls: 'ph-empty-desc',
				text: '确认本机已安装并使用过 Codex、Claude Code 或 Antigravity，然后执行一次同步。',
			});
			const btn = box.createEl('button', { cls: 'ph-empty-btn', text: '立即同步' });
			btn.addEventListener('click', () => { void this.syncFromButton(btn); });
			return;
		}

		box.createDiv({ cls: 'ph-empty-title', text: '没有匹配的指令' });
		box.createDiv({ cls: 'ph-empty-desc', text: '换个关键词，或切换平台筛选。' });
	}

	private renderFooter(root: HTMLElement): void {
		const { index } = this.host;
		const footer = root.createDiv({ cls: 'ph-footer' });

		const left = footer.createSpan({ cls: 'ph-footer-text' });
		const state = this.host.syncState;
		if (state.syncing) {
			// Without this, the first batch landing in ~1.5s reads as "sync is
			// done, and most of my prompts are missing".
			const p = state.progress;
			left.setText(p && p.total > 0 ? `同步中 ${p.done}/${p.total}…` : '同步中…');
			left.addClass('is-syncing');
		} else if (this.host.healthWarning) {
			left.setText(this.host.healthWarning);
			left.setAttr('title', this.host.healthWarning);
		} else if (index.generatedAt) {
			left.setText(`上次同步 ${shortTime(index.generatedAt)}`);
		} else {
			left.setText('尚未同步');
		}

		if (this.host.settings.liveSync) {
			const live = left.createSpan({ cls: 'ph-live', attr: { title: '实时同步已开启' } });
			live.createSpan({ cls: 'ph-live-dot' });
			live.createSpan({ text: '实时' });
		}

		const right = footer.createSpan({ cls: 'ph-footer-text' });
		right.setText(`${Object.keys(index.sessions).length} 会话 · ${index.prompts.length} 指令`);
	}

	private async copy(text: string): Promise<void> {
		try { await this.host.copyPrompt(text); }
		catch { new Notice('复制失败，请重试'); }
	}

	private async syncFromButton(button: HTMLElement): Promise<void> {
		button.addClass('is-spinning');
		try { await this.host.sync({ silent: false }); }
		catch { new Notice('同步失败，请重试'); }
		finally { button.removeClass('is-spinning'); }
	}

	private insert(text: string): void {
		this.host.insertPrompt(text);
	}
}
