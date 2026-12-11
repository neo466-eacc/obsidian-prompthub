import type { MarkdownView, Workspace } from 'obsidian';
import * as timers from 'node:timers';
import { keyboardButton } from './keyboard';
import { resolveNoteView } from './editor';

import { parseHeadingsFromText, sampleEvenly, type HeadingRow } from '../core/heading-parse';

/** Hover intent: long enough to ignore a mouse merely crossing the edge. */
const OPEN_DELAY = 120;
/** Grace period so the pointer can travel from the trigger into the panel. */
const CLOSE_DELAY = 280;
/** Width of the collapsed rail, in px. Kept in sync with styles.css. */
const RAIL_WIDTH = 16;
/** Expanded panel width, in px. Kept in sync with styles.css. */
const PANEL_WIDTH = 260;
/**
 * Distance from the pane edge, in px.
 *
 * The rail used to sit flush against `.view-content`'s right edge, which put it
 * on top of the editor's scrollbar - the two drew over each other. Backing off
 * by the scrollbar's width keeps both readable.
 */
const EDGE_INSET = 12;
/** Approximate height of one list row and of the panel header, in px. */
// Kept in sync with .ph-outline-item (12px text, 1.45 line-height, 4px pad).
const ROW_HEIGHT = 26;
const PANEL_HEADER = 38;

export class HoverRail {
	private trigger: HTMLElement | null = null;
	private panel: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private ticksEl: HTMLElement | null = null;
	private countEl: HTMLElement | null = null;

	private rows: HeadingRow[] = [];
	private visible = false;
	/** Path of the note the current rows came from; drives the retry budget. */
	private lastPath: string | null = null;
	private retried = false;

	private openTimer: ReturnType<typeof timers.setTimeout> | null = null;
	private closeTimer: ReturnType<typeof timers.setTimeout> | null = null;
	private retryTimer: ReturnType<typeof timers.setTimeout> | null = null;
	private mounted = false;
	private doc: Document | null = null;
	private win: Window | null = null;
	private resizeHandler: (() => void) | null = null;

	constructor(private readonly plugin: PromptHubPluginLike) {}

	get isOpen(): boolean {
		return this.visible;
	}

	// ---------------------------------------------------------------- lifecycle

	mount(): void {
		if (this.trigger) return;

		this.mounted = true;
		this.doc = this.activeView()?.containerEl.ownerDocument ?? activeDocument;
		this.win = this.doc.defaultView;
		const side = this.plugin.settings.hoverRailSide;

		const trigger = this.doc.body.createDiv({
			cls: `ph-outline-trigger ph-outline-trigger--${side} is-hidden`,
			attr: { 'aria-label': '切换笔记大纲' },
		});
		this.ticksEl = trigger.createDiv({ cls: 'ph-outline-ticks' });
		this.trigger = trigger;

		const panel = this.doc.body.createDiv({
			cls: `ph-outline-panel ph-outline-panel--${side}`,
			attr: { role: 'dialog', 'aria-label': '笔记大纲' },
		});
		this.panel = panel;

		const head = panel.createDiv({ cls: 'ph-outline-head' });
		head.createSpan({ cls: 'ph-outline-title', text: '大纲' });
		this.countEl = head.createSpan({ cls: 'ph-outline-count', text: '0' });

		this.listEl = panel.createDiv({ cls: 'ph-outline-list' });

		keyboardButton(trigger, 'outline-toggle', () => {
			this.toggle();
			if (this.visible) this.listEl?.querySelector<HTMLElement>('.ph-outline-item')?.focus();
		});

		trigger.addEventListener('mouseenter', () => this.scheduleOpen());
		trigger.addEventListener('mouseleave', () => this.scheduleClose());
		panel.addEventListener('mouseenter', () => this.cancelClose());
		panel.addEventListener('mouseleave', () => this.scheduleClose());

		// Keep Obsidian's keymap out of the panel.
		panel.addEventListener('keydown', (event) => {
			event.stopPropagation();
			if (event.key === 'Escape') { this.close(); this.trigger?.focus(); }
		});

		this.resizeHandler = () => this.position();
		this.win?.addEventListener('resize', this.resizeHandler);

		this.refresh();
	}

	unmount(): void {
		this.mounted = false;
		this.cancelTimers();
		if (this.resizeHandler) {
			this.win?.removeEventListener('resize', this.resizeHandler);
			this.resizeHandler = null;
		}
		this.trigger?.remove();
		this.panel?.remove();
		this.trigger = null;
		this.panel = null;
		this.listEl = null;
		this.ticksEl = null;
		this.countEl = null;
		this.visible = false;
		this.doc = null; this.win = null; this.lastPath = null; this.retried = false;
	}

	/** Re-read the active note and re-place the rail. Call on note/layout change. */
	refresh(): void {
		if (!this.mounted) return;
		const view = this.activeView();
		const doc = view?.containerEl.ownerDocument;
		if (doc && doc !== this.doc) {
			this.cancelTimers(); this.retried = false;
			if (this.resizeHandler) this.win?.removeEventListener('resize', this.resizeHandler);
			this.doc = doc; this.win = doc.defaultView;
			if (this.trigger) doc.body.appendChild(this.trigger);
			if (this.panel) doc.body.appendChild(this.panel);
			if (this.resizeHandler) this.win?.addEventListener('resize', this.resizeHandler);
		}
		const path = view?.file?.path ?? null;
		// A new note deserves a fresh retry budget.
		if (path !== this.lastPath) {
			this.lastPath = path;
			this.retried = false;
		}

		this.rows = this.collectHeadings();
		if (this.rows.length > 0) this.retried = false;

		this.renderTicks();
		if (this.visible) this.renderList();
		this.position();

		// metadataCache is populated asynchronously and can still be empty for a
		// note that was only just opened. Retry once; without this the rail stays
		// hidden on files the cache has not caught up with.
		if (this.rows.length === 0 && path && !this.retried) {
			this.retried = true;
			if (this.retryTimer) timers.clearTimeout(this.retryTimer);
			this.retryTimer = timers.setTimeout(() => { this.retryTimer = null; this.refresh(); }, 350);
		}
	}

	// ------------------------------------------------------------------ data

	private activeView(): MarkdownView | null {
		return resolveNoteView(this.plugin.app.workspace);
	}

	private collectHeadings(): HeadingRow[] {
		const view = this.activeView();
		const file = view?.file;
		if (!file) return [];

		const cache = this.plugin.app.metadataCache.getFileCache(file);
		const cached = cache?.headings ?? [];
		if (cached.length > 0) {
			return cached
				.filter((h) => h.heading.trim().length > 0)
				.map((h) => ({ text: h.heading, level: h.level, line: h.position.start.line }));
		}

		// Fallback: parse the buffer directly. Covers notes the cache has not
		// indexed yet, and files whose metadata is stale after an external sync.
		let text = '';
		try {
			text = view?.editor?.getValue() ?? '';
		} catch {
			text = '';
		}
		return text ? parseHeadingsFromText(text) : [];
	}

	// -------------------------------------------------------------- positioning

	private position(): void {
		const trigger = this.trigger;
		const panel = this.panel;
		if (!trigger || !panel) return;

		const view = this.activeView();
		if (!view || this.rows.length === 0) {
			trigger.addClass('is-hidden');
			trigger.setAttr('tabindex', '-1');
			if (this.visible) this.close();
			return;
		}

		// `.view-content` is the note's own box - aligning to it keeps the rail
		// inside the pane rather than over the sidebar or the window edge.
		const host = view.containerEl.querySelector<HTMLElement>('.view-content') ?? view.containerEl;
		const rect = host.getBoundingClientRect();
		if (rect.height < 80) {
			trigger.addClass('is-hidden');
			trigger.setAttr('tabindex', '-1');
			return;
		}

		const side = this.plugin.settings.hoverRailSide;
		const edge = side === 'left' ? rect.left + EDGE_INSET : rect.right - EDGE_INSET;
		const railLeft = side === 'left' ? edge : edge - RAIL_WIDTH;

		trigger.removeClass('is-hidden');
		trigger.setAttr('tabindex', '0');
		trigger.style.top = `${Math.round(rect.top)}px`;
		trigger.style.height = `${Math.round(rect.height)}px`;
		trigger.style.left = `${Math.round(railLeft)}px`;

		// Cap the panel instead of letting it stretch the full pane height: a
		// 425-row list turned the panel into a wall of text.
		const rowBudget = PANEL_HEADER + this.tickLimit() * ROW_HEIGHT;
		const maxHeight = Math.max(140, Math.round(Math.min(rect.height - 16, rowBudget)));
		panel.style.maxHeight = `${maxHeight}px`;

		// Vertically centred rather than pinned to the top. The rail is a
		// navigator, not a toolbar: the pointer should travel the shortest
		// distance from wherever the caret happens to be.
		const panelHeight = Math.min(panel.offsetHeight || maxHeight, maxHeight);
		const top = rect.top + Math.max(8, (rect.height - panelHeight) / 2);
		panel.style.top = `${Math.round(top)}px`;
		panel.style.left =
			side === 'left'
				? `${Math.round(railLeft + RAIL_WIDTH)}px`
				: `${Math.round(railLeft - PANEL_WIDTH)}px`;
	}

	/** How many ticks (and list rows before scrolling) to show. */
	private tickLimit(): number {
		const value = this.plugin.settings.outlineTickLimit;
		return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 15;
	}

	// ------------------------------------------------------------ open / close

	private scheduleOpen(): void {
		this.cancelClose();
		if (this.visible) return;
		if (this.doc?.querySelector('.modal-container')) return;
		if (this.openTimer !== null) return;
		this.openTimer = timers.setTimeout(() => {
			this.openTimer = null;
			this.open();
		}, OPEN_DELAY);
	}

	private scheduleClose(): void {
		this.cancelOpen();
		if (this.closeTimer !== null) return;
		this.closeTimer = timers.setTimeout(() => {
			this.closeTimer = null;
			this.close();
		}, CLOSE_DELAY);
	}

	private cancelOpen(): void {
		if (this.openTimer !== null) {
			timers.clearTimeout(this.openTimer);
			this.openTimer = null;
		}
	}

	private cancelClose(): void {
		if (this.closeTimer !== null) {
			timers.clearTimeout(this.closeTimer);
			this.closeTimer = null;
		}
	}

	private cancelTimers(): void {
		if (this.retryTimer) timers.clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.cancelOpen();
		this.cancelClose();
	}

	open(): void {
		if (!this.panel || this.visible || this.rows.length === 0) return;
		this.visible = true;
		this.renderList();
		this.position();
		this.panel.addClass('is-open');
		this.trigger?.addClass('is-open');
	}

	close(): void {
		if (!this.panel || !this.visible) return;
		this.visible = false;
		this.panel.removeClass('is-open');
		this.trigger?.removeClass('is-open');
	}

	/** Command entry point: open the outline without reaching for the edge. */
	toggle(): void {
		this.refresh();
		if (this.visible) this.close();
		else this.open();
	}

	// ----------------------------------------------------------------- render

	private renderTicks(): void {
		const host = this.ticksEl;
		if (!host) return;
		host.empty();

		// A note with hundreds of headings used to produce hundreds of ticks,
		// which overflowed the pane and collapsed to invisibility. Cap the count
		// and sample evenly so the rail still reflects the whole note.
		const limit = this.tickLimit();
		const rows = this.rows.length <= limit ? this.rows : sampleEvenly(this.rows, limit);

		for (const row of rows) {
			const tick = host.createDiv({ cls: `ph-outline-tick ph-outline-tick--h${Math.min(row.level, 6)}` });
			tick.setAttr('title', row.text);
		}
	}

	private renderList(): void {
		const list = this.listEl;
		if (!list) return;

		const scrollTop = list.scrollTop;
		list.empty();
		if (this.countEl) this.countEl.setText(String(this.rows.length));

		if (this.rows.length === 0) {
			list.createDiv({ cls: 'ph-outline-empty', text: '当前笔记没有标题' });
			return;
		}

		for (const row of this.rows) {
			const item = list.createDiv({ cls: `ph-outline-item ph-outline-item--h${Math.min(row.level, 6)}` });
			item.setText(row.text);
			item.setAttr('title', row.text);
			keyboardButton(item, `outline:${row.line}`, () => this.jumpTo(row.line));
		}

		list.scrollTop = scrollTop;
	}

	private jumpTo(line: number): void {
		const view = this.activeView();
		if (!view) return;
		// Works in both source and reading mode.
		view.leaf.setEphemeralState({ line });
	}
}

/** The slice of the plugin this rail needs - keeps the import graph one-way. */
interface PromptHubPluginLike {
	app: {
		workspace: Pick<Workspace, 'getActiveViewOfType' | 'getMostRecentLeaf'>;
		metadataCache: {
			getFileCache(file: unknown): { headings?: Array<{ heading: string; level: number; position: { start: { line: number } } }> } | null;
		};
	};
	settings: {
		hoverRailSide: 'left' | 'right';
		outlineTickLimit: number;
	};
}
