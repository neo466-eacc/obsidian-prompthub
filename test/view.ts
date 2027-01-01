import { OwnedMenu } from '../src/ui/owned-menu';
import assert from 'node:assert/strict';
import { emptyIndex } from '../src/core/store';
import {
	buildPlatformFilter,
	buildProjectGroups,
	CHIP_ROW_MAX_PLATFORMS,
	countPromptsByPlatform,
	recentPrompts,
} from '../src/ui/view-model';
import { sessionMenuEntries, showSessionMenu } from '../src/ui/session-menu';
import { StatusBar } from '../src/ui/status-bar';
import { HoverRail } from '../src/ui/hover';
import { setLanguage } from '../src/i18n';
import { MarkdownView, Menu, Notice } from './obsidian-mock';
import type { PlatformId, PromptRecord, SessionRecord } from '../src/types';
import { PromptHubView, type PromptHubViewHost } from '../src/ui/view';
import { installNoteHeadings, showNoteHeadingTooltip } from '../src/ui/note-headings';

/** Small element fixture runs the real tree renderer and its click/input handlers. */
class ViewElement {
	children: ViewElement[] = [];
	ownerDocument: any = { activeElement: null };
	parent: ViewElement | null = null;
	style: Record<string, string> = {};
	listeners = new Map<string, Array<(event: any) => void>>();
	classes = new Set<string>();
	scrollTop = 0;
	value = '';
	constructor(public options: any = {}, public tag = 'div') {
		for (const cls of (options.cls ?? '').split(' ').filter(Boolean)) this.classes.add(cls);
	}
	createDiv(options?: any) { return this.createEl('div', options); }
	createSpan(options?: any) { return this.createEl('span', options); }
	createEl(tag: string, options?: any) { const el = new ViewElement(options, tag); el.ownerDocument = this.ownerDocument; el.parent = this; this.children.push(el); return el; }
	empty() { this.children = []; }
	remove() { if (this.parent) this.parent.children = this.parent.children.filter((el) => el !== this); this.parent = null; }
	appendChild(el: ViewElement) { el.remove(); el.parent = this; el.ownerDocument = this.ownerDocument; this.children.push(el); }
	getBoundingClientRect() { return { top: 0, left: 0, right: 700, height: 500 }; }
	addClass(cls: string) { this.classes.add(cls); }
	removeClass(cls: string) { this.classes.delete(cls); }
	hasClass(cls: string) { return this.classes.has(cls); }
	toggleClass(cls: string, enabled: boolean) { if (enabled) this.classes.add(cls); else this.classes.delete(cls); }
	getAttribute(key: string) { return this.options.attr?.[key] ?? null; }
	setAttr(key: string, value: string) { (this.options.attr ??= {})[key] = value; }
	setText(value: string) { this.options.text = value; }
	addEventListener(type: string, listener: (event: any) => void) { const entries = this.listeners.get(type) ?? []; entries.push(listener); this.listeners.set(type, entries); }
	fire(type: string, options = {}) { for (const listener of this.listeners.get(type) ?? []) listener({ stopPropagation() {}, preventDefault() {}, ...options }); }
	focus() { this.ownerDocument.activeElement = this; }
	setSelectionRange() {}
	find(predicate: (el: ViewElement) => boolean): ViewElement[] {
		return this.children.flatMap((child) => [...(predicate(child) ? [child] : []), ...child.find(predicate)]);
	}
	all(cls: string) { return this.find((el) => el.classes.has(cls)); }
	querySelectorAll(selector: string) { return selector === '[data-ph-control]' ? this.find((el) => !!el.getAttribute('data-ph-control')) : this.all(selector.slice(1)); }
	querySelector(selector: string) { return this.all(selector.slice(1))[0] ?? null; }
}

function treeFixture() {
	const data = emptyIndex();
	const append = (id: string, projectPath: string) => {
		const session: SessionRecord = { id: `codex:${id}`, platform: 'codex', sessionId: id, title: id,
			projectPath, projectName: projectPath.slice(1), startedAt: 1, endedAt: 2,
			promptCount: 1, sourceFile: '/source', updatedAt: 1 };
		data.sessions[session.id] = session;
		data.prompts.push({ id, platform: 'codex', sessionId: id, text: `prompt ${id}`, projectPath,
			projectName: session.projectName, createdAt: 2, seq: 1, short: false });
	};
	append('a', '/one'); append('b', '/one'); append('c', '/two');
	const host: PromptHubViewHost = { index: data, settings: { hoverRailLimit: 200, liveSync: false },
		healthWarning: '', syncState: { syncing: false, progress: null }, sync: async () => {},
		copyPrompt: async () => {}, insertPrompt() {}, openMirrorFor: async () => {}, showSessionMenu() {} };
	const root = new ViewElement(); const view = new PromptHubView({} as any, host);
	(view as any).contentEl = root;
	return { root, view, append, host };
}

const index = emptyIndex();
function add(platform: PlatformId, id: string, projectPath: string, ended: number, texts: string[], orphaned = false) {
	const session: SessionRecord = { id: `${platform}:${id}`, platform, sessionId: id, title: id, projectPath,
		projectName: projectPath.split('/').pop() || 'unknown', startedAt: ended - 1, endedAt: ended,
		promptCount: texts.length, sourceFile: '/source', updatedAt: 1, orphaned };
	index.sessions[session.id] = session;
	texts.forEach((text, seq) => index.prompts.push({ id: `${id}-${seq}`, platform, sessionId: id, text,
		projectPath, projectName: session.projectName, createdAt: ended + seq, seq: seq + 1, short: false }));
	return session;
}
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; console.log(`PASS ${name}`); }
async function main() {
	await test('生成笔记悬停显示完整标题，兼容嵌套元素和跨窗口节点', () => {
		const text = '1. 中英文 mixed heading 😀 '.repeat(10);
		const heading = { textContent: text, title: '', matches: () => true };
		const target = { nodeType: 1, closest: () => heading };
		showNoteHeadingTooltip({ targetNode: target } as any);
		assert.equal(heading.title, text);
		heading.title = ''; heading.matches = () => false; heading.textContent = `## ${text}`;
		showNoteHeadingTooltip({ targetNode: { nodeType: 3, parentElement: target } } as any);
		assert.equal(heading.title, text);
		showNoteHeadingTooltip({ targetNode: null } as any);
		showNoteHeadingTooltip({ targetNode: { nodeType: 1, closest: () => null } } as any);
	});
	await test('主窗口与已有、新建 popout 分别注册，重复文档不重复监听', () => {
		const main = {}, existing = {}, opened = {}; const registrations: unknown[] = [];
		let openWindow: any; let managed = 0;
		installNoteHeadings({
			app: { workspace: { containerEl: { ownerDocument: main },
				iterateAllLeaves(callback: any) { for (const doc of [main, main, existing]) callback({ view: { containerEl: { ownerDocument: doc } } }); },
				on(name: string, callback: unknown) { assert.equal(name, 'window-open'); openWindow = callback; return 'event-ref'; } } },
			registerDomEvent(doc: unknown, name: string, callback: unknown) {
				assert.equal(name, 'mouseover'); assert.equal(callback, showNoteHeadingTooltip); registrations.push(doc);
			}, registerEvent(ref: unknown) { assert.equal(ref, 'event-ref'); managed++; },
		} as any);
		openWindow({ doc: opened }); openWindow({ doc: opened });
		assert.deepEqual(registrations, [main, existing, opened]); assert.equal(managed, 1);
	});
	await test('关闭侧边栏会关闭平台筛选菜单', async () => {
		const { view } = treeFixture();
		(view as any).openPlatformMenu({} as MouseEvent, [{ id: 'all', label: '全部', count: 1 }]);
		const menu = Menu.last; assert.equal(menu.hidden, false);
		await view.onClose(); assert.equal(menu.hidden, true);
	});
	await test('菜单通过定位 API 选择文档，不将 body 用作可见性锚点；替换和卸载仍关闭', () => {
		const doc = { body: { isShown: () => false } }; const scope = new OwnedMenu();
		const first = scope.create();
		scope.showAtMouseEvent({ clientX: 20, clientY: 30, view: { document: doc } } as any);
		assert.equal((first as any).parent, undefined);
		assert.equal((first as any).document, doc);
		assert.deepEqual((first as any).position, { x: 20, y: 30 });
		assert.equal((first as any).native, false);
		const second = scope.create(); assert.equal((first as any).hidden, true);
		(first as any).hide(); scope.close(); assert.equal((second as any).hidden, true);
		scope.close(); const third = scope.create(); third.hide(); scope.close();
		assert.equal((third as any).hidden, true);
	});
	await test('平台菜单在侧栏刷新后仍保留，选择 Codex 后正确筛选；键盘事件使用所属窗口', async () => {
		const { root, view } = treeFixture(); await view.onOpen();
		const doc = { body: { isShown: () => false } };
		root.all('ph-chip--select')[0].fire('click', { clientX: 12, clientY: 34, view: { document: doc } });
		const menu = Menu.last;
		assert.equal(menu.document, doc); assert.equal(menu.parent, undefined);
		assert.equal(menu.hidden, false);
		view.refresh(); assert.equal(menu.hidden, false);
		await menu.items.find((item) => item.title.startsWith('Codex'))!.callback();
		assert.equal(root.all('ph-chip-label')[0].options.text, 'Codex');
		assert.equal((view as any).platform, 'codex');
		await view.onClose(); assert.equal(menu.hidden, true);
	});

	await test('最近视图使用原生按钮打开会话，会话菜单支持键盘入口', async () => {
		const { root, view, host } = treeFixture(); let opened = 0, menus = 0;
		host.openMirrorFor = async () => { opened++; }; host.showSessionMenu = () => { menus++; };
		(view as any).mode = 'recent'; view.refresh();
		const open = root.all('ph-recent-open')[0]; assert.equal(open.tag, 'button'); open.fire('click');
		await Promise.resolve(); assert.equal(opened, 1);
		(view as any).mode = 'tree'; view.refresh(); root.all('ph-project-head')[0].fire('click');
		const session = root.all('ph-session-head')[0];
		const original = (globalThis as any).MouseEvent;
		(globalThis as any).MouseEvent = class { constructor(public type: string, public options: any) {} };
		try { session.fire('keydown', { key: 'F10', shiftKey: true }); assert.equal(menus, 1); }
		finally { (globalThis as any).MouseEvent = original; }
		session.fire('keydown', { key: 'Enter' }); assert.ok(root.all('ph-prompt').length);
	});

	await test('大纲跟随弹出窗口文档，切换和卸载释放原窗口监听', () => {
		const makeDocument = () => {
			const listeners = new Set<() => void>();
			const doc: any = { body: new ViewElement(), querySelector: () => null, activeElement: null,
				defaultView: { addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) } };
			doc.body.ownerDocument = doc; return { doc, listeners };
		};
		const one = makeDocument(), two = makeDocument();
		let view: any = { file: { path: 'one.md' }, containerEl: new ViewElement() }; view.containerEl.ownerDocument = one.doc;
		const rail = new HoverRail({ app: { workspace: { getActiveViewOfType: () => view, getMostRecentLeaf: () => null }, metadataCache: {
			getFileCache: () => ({ headings: [{ heading: 'Heading', level: 1, position: { start: { line: 0 } } }] }),
		} }, settings: { hoverRailSide: 'right', outlineTickLimit: 15 } });
		rail.mount(); assert.equal(one.doc.body.children.length, 2); assert.equal(one.listeners.size, 1);
		view = { file: { path: 'two.md' }, containerEl: new ViewElement() }; view.containerEl.ownerDocument = two.doc;
		rail.refresh(); assert.equal(one.doc.body.children.length, 0); assert.equal(one.listeners.size, 0); assert.equal(two.listeners.size, 1);
		assert.equal(two.doc.body.all('ph-outline-trigger')[0].getAttribute('tabindex'), '0');
		rail.unmount(); assert.equal(two.listeners.size, 0); assert.equal(two.doc.body.children.length, 0);
	});
	await test('大纲空缓存重试在卸载后停止访问宿主', async () => {
		let reads = 0;
		const doc: any = { body: new ViewElement(), querySelector: () => null, defaultView: { addEventListener() {}, removeEventListener() {} } };
		doc.body.ownerDocument = doc; const containerEl = new ViewElement(); containerEl.ownerDocument = doc;
		const view: any = { file: { path: 'pending.md' }, containerEl, editor: { getValue: () => '' } };
		const rail = new HoverRail({ app: { workspace: { getActiveViewOfType: () => { reads++; return view; }, getMostRecentLeaf: () => null }, metadataCache: { getFileCache: () => null } },
			settings: { hoverRailSide: 'right', outlineTickLimit: 15 } });
		rail.mount(); rail.unmount(); const before = reads;
		await new Promise((resolve) => setTimeout(resolve, 400)); assert.equal(reads, before);
	});
	await test('Sidebar 获得焦点后大纲仍跟随当前笔记，悬停展开、进入面板保持、点击跳转', async () => {
		const doc: any = { body: new ViewElement(), querySelector: () => null, defaultView: { addEventListener() {}, removeEventListener() {} } };
		doc.body.ownerDocument = doc;
		const containerEl = new ViewElement(); containerEl.ownerDocument = doc;
		let jumped = -1;
		const note = Object.assign(new MarkdownView(), { file: { path: 'ordinary-note.md' }, containerEl,
			editor: { getValue: () => '# First\n\n## Second' }, leaf: { setEphemeralState: ({ line }: any) => { jumped = line; } } });
		const recent: any = { view: note };
		let active: any = note;
		const rail = new HoverRail({ app: { workspace: { getActiveViewOfType: () => active, getMostRecentLeaf: () => recent },
			metadataCache: { getFileCache: () => null } }, settings: { hoverRailSide: 'right', outlineTickLimit: 15 } });
		const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		try {
			rail.mount();
			active = null; rail.refresh(); // The PromptHub sidebar now owns focus.
			const trigger = doc.body.all('ph-outline-trigger')[0];
			const panel = doc.body.all('ph-outline-panel')[0];
			assert.equal(trigger.hasClass('is-hidden'), false); assert.equal(doc.body.all('ph-outline-tick').length, 2);
			trigger.fire('mouseenter'); await pause(170);
			assert.equal(rail.isOpen, true); assert.equal(panel.hasClass('is-open'), true);
			assert.equal(doc.body.all('ph-outline-item').length, 2);
			trigger.fire('mouseleave'); panel.fire('mouseenter'); await pause(330);
			assert.equal(rail.isOpen, true);
			doc.body.all('ph-outline-item')[1].fire('click'); assert.equal(jumped, 2);
			panel.fire('mouseleave'); trigger.fire('mouseenter'); await pause(330);
			assert.equal(rail.isOpen, true, 'returning to the trigger must cancel a pending close');
			trigger.fire('mouseleave'); await pause(330); assert.equal(rail.isOpen, false);
			trigger.fire('mouseenter'); rail.unmount(); await pause(170);
			assert.equal(rail.isOpen, false); assert.equal(doc.body.children.length, 0);
		} finally { rail.unmount(); }
	});

	await test('进度条通过动态 CSS 属性显示比例并在空闲时清空', () => {
		const properties: Record<string, string> = {};
		const el = { addClass() {}, removeClass() {}, setAttr() {}, createSpan: () => ({ setText() {} }),
			setCssProps: (values: Record<string, string>) => Object.assign(properties, values) };
		const bar = new StatusBar(el as unknown as HTMLElement);
		bar.showProgress({ done: 0, total: 0, message: 'planning' }); assert.equal(properties['--ph-progress'], '0%');
		bar.showProgress({ done: 1, total: 3, message: 'parsing' }); assert.equal(properties['--ph-progress'], '33%');
		bar.showProgress({ done: 5, total: 3, message: 'done' }); assert.equal(properties['--ph-progress'], '100%');
		bar.showIdle(3, 1); assert.equal(properties['--ph-progress'], '');
	});

	await test('折叠树可用键盘展开并保留焦点和 aria 状态', () => {
		const { root, view } = treeFixture(); view.refresh();
		const head = root.all('ph-project-head')[0]; head.focus();
		assert.equal(head.getAttribute('aria-expanded'), 'false'); assert.equal(head.getAttribute('tabindex'), '0');
		head.fire('keydown', { key: 'Enter' });
		const focused = root.ownerDocument.activeElement!;
		assert.equal(focused.getAttribute('aria-expanded'), 'true'); assert.ok(root.all('ph-project-head').includes(focused));
		const session = root.all('ph-session-head')[0]; session.focus(); session.fire('keydown', { key: ' ' });
		assert.ok(root.all('ph-prompt').length); assert.equal(root.ownerDocument.activeElement!.getAttribute('aria-expanded'), 'true');
	});
	await test('异步按钮失败会提示并复位忙碌样式，不产生未处理拒绝', async () => {
		const { root, view, host } = treeFixture();
		host.sync = async () => { throw new Error('fixture failure'); }; view.refresh(); Notice.messages.length = 0;
		const button = root.all('ph-icon-btn').find((el) => el.options.attr?.['aria-label'] === '同步')!;
		button.fire('click'); assert.ok(button.classes.has('is-spinning'));
		await new Promise((resolve) => setImmediate(resolve));
		assert.ok(!button.classes.has('is-spinning')); assert.ok(Notice.messages.some((m) => m.includes('同步失败')));
		host.copyPrompt = async () => { throw new Error('clipboard failure'); };
		root.all('ph-project-head')[0].fire('click'); root.all('ph-session-head')[0].fire('click');
		const copy = root.all('ph-icon-btn').find((el) => el.options.attr?.['aria-label'] === '复制')!;
		copy.fire('click'); await new Promise((resolve) => setImmediate(resolve));
		assert.ok(Notice.messages.some((m) => m.includes('复制失败')));
	});

	// Cases below assert Chinese wording; the i18n case switches explicitly.
	setLanguage('zh');
	const a = add('codex', 'a', '/one/demo', 10, ['Build API', '第二条'], true);
	add('claude-code', 'b', '/one/demo', 20, ['Build tests']);
	add('codex', 'c', '/two/demo', 30, ['其他项目']);
	index.prompts.reverse();
	const before = JSON.stringify(index);
	await test('按完整项目路径分组，同名不同路径不合并，跨平台同项目合并', () => {
		const groups = buildProjectGroups(index, 'all', '');
		assert.equal(groups.length, 2);
		assert.equal(groups[0].projectPath, '/two/demo');
		assert.equal(groups[1].promptCount, 3);
		assert.equal(groups[1].sessions[0].session.sessionId, 'b');
		assert.deepEqual(groups[1].sessions[1].prompts.map((p) => p.seq), [1, 2]);
	});
	await test('搜索忽略大小写及首尾空白，平台筛选与计数一致', () => {
		const groups = buildProjectGroups(index, 'codex', '  BUILD  ');
		assert.equal(groups.length, 1); assert.equal(groups[0].promptCount, 1);
		assert.equal(groups[0].sessions[0].prompts[0].text, 'Build API');
		assert.deepEqual(buildProjectGroups(index, 'antigravity', ''), []);
	});
	await test('失效会话仍可检索，最近列表倒序且遵守上限', () => {
		assert.equal(buildProjectGroups(index, 'codex', 'API')[0].sessions[0].session.orphaned, true);
		assert.deepEqual(recentPrompts(index, 'all', '', 2).map((p) => p.sessionId), ['c', 'b']);
		assert.equal(recentPrompts(index, 'all', 'Build', 1)[0].sessionId, 'b');
		assert.equal(recentPrompts(index, 'all', '', Number.NaN).length, 4);
		assert.equal(JSON.stringify(index), before);
	});
	await test('无会话记录的指令不进入视图，未知项目可分组', () => {
		const testIndex = emptyIndex();
		testIndex.prompts = [...index.prompts];
		assert.equal(recentPrompts(testIndex, 'all', '', 10).length, 0);
		const unknown = add('antigravity', 'd', '', 40, ['未知项目']);
		assert.equal(buildProjectGroups(index, 'antigravity', '')[0].key, `name:${unknown.projectName}`);
	});
	await test('菜单根据失效与笔记状态选择动作', () => {
		assert.deepEqual(sessionMenuEntries(a).map((e) => e.action), ['copy-all', 'copy-id']);
		const live = { ...a, orphaned: false, mirrorPath: 'a.md' };
		assert.deepEqual(sessionMenuEntries(live).map((e) => e.action), ['copy-all', 'open-mirror', 'reveal-source', 'copy-id']);
		assert.equal(sessionMenuEntries(live).find((entry) => entry.action === 'reveal-source')?.title, '在文件管理器中显示源文件');
	});
	await test('菜单动作委托最小宿主，复制、打开、定位与 ID 行为保留', async () => {
		const calls: unknown[] = [];
		showSessionMenu({} as MouseEvent, { ...a, orphaned: false, mirrorPath: 'a.md' }, index.prompts.filter((p) => p.sessionId === 'a'), {
			copyPrompt: async (text, message) => { calls.push(['copy', text, message]); },
			openMirrorFor: async (platform, id) => { calls.push(['open', platform, id]); },
			revealSourceFile: (path) => { calls.push(['reveal', path]); },
		});
		for (const item of Menu.last.items) await item.callback();
		assert.equal(calls.length, 4);
		assert.match((calls[0] as string[])[1], /\n\n---\n\n/);
		assert.deepEqual(calls[1], ['open', 'codex', 'a']);
		assert.deepEqual(calls[2], ['reveal', '/source']);
		assert.deepEqual(calls[3], ['copy', 'a', '已复制会话 ID']);
	});
	await test('状态栏显示持久故障提示与恢复后的正常状态', () => {
		const attrs: Record<string, string> = {}; let text = '';
		const el = { setCssProps() {}, addClass() {}, removeClass() {}, style: { removeProperty() {}, setProperty() {} },
			createSpan: () => ({ setText: (value: string) => { text = value; } }),
			setAttr: (key: string, value: string) => { attrs[key] = value; } };
		const bar = new StatusBar(el as unknown as HTMLElement);
		bar.showIdle(4, 2, '需要恢复索引'); assert.match(text, /需处理/); assert.equal(attrs.title, '需要恢复索引');
		bar.showIdle(4, 2); assert.equal(text, 'PromptHub 4'); assert.match(attrs.title, /4 条/);
	});
	await test('状态栏跟随界面语言，未知语言退回英文', () => {
		const attrs: Record<string, string> = {};
		let text = '';
		const el = { setCssProps() {}, addClass() {}, removeClass() {}, style: { removeProperty() {}, setProperty() {} },
			createSpan: () => ({ setText: (value: string) => { text = value; } }),
			setAttr: (key: string, value: string) => { attrs[key] = value; } };
		const bar = new StatusBar(el as unknown as HTMLElement);

		setLanguage('zh-CN');
		bar.showIdle(4, 2); assert.equal(text, 'PromptHub 4'); assert.equal(attrs.title, '4 条指令 / 2 个会话');
		bar.showIdle(4, 2, '需要恢复索引'); assert.match(text, /需处理/);

		setLanguage('en');
		bar.showIdle(4, 2); assert.equal(attrs.title, '4 prompts / 2 sessions');
		bar.showIdle(4, 2, 'needs restore'); assert.equal(text, 'PromptHub 4 · needs attention');
		bar.showProgress({ done: 3, total: 10, message: 'x' }); assert.equal(text, 'Syncing 3/10');

		// A language the plugin has no strings for is not Chinese.
		setLanguage('ja'); bar.showIdle(1, 1); assert.equal(attrs.title, '1 prompts / 1 sessions');
		setLanguage('zh');
	});
	// Isolated fixture: the shared `index` above is mutated by earlier cases.
	const filterIndex = emptyIndex();
	const seed = (platform: PlatformId, id: string, n: number) => {
		const session: SessionRecord = { id: `${platform}:${id}`, platform, sessionId: id, title: id,
			projectPath: '/p', projectName: 'p', startedAt: 1, endedAt: 2, promptCount: n,
			sourceFile: '/s', updatedAt: 1 };
		filterIndex.sessions[session.id] = session;
		for (let i = 0; i < n; i += 1) {
			filterIndex.prompts.push({ id: `${id}-${i}`, platform, sessionId: id, text: 't',
				projectPath: '/p', projectName: 'p', createdAt: i, seq: i + 1, short: false });
		}
	};
	seed('codex', 'x', 3);
	seed('claude-code', 'y', 1);

	await test('平台筛选：三个平台以内用横向 chip，数量移到 tooltip', () => {
		const model = buildPlatformFilter(filterIndex, ['codex', 'claude-code', 'antigravity']);
		assert.equal(model.kind, 'chips');
		assert.deepEqual(model.items.map((i) => i.id), ['all', 'codex', 'claude-code', 'antigravity']);
		assert.deepEqual(model.items.map((i) => i.label), ['全部', 'Codex', 'Claude Code', 'Antigravity']);
		assert.deepEqual(model.items.map((i) => i.count), [4, 3, 1, 0]);
		// The label carries no digits - that is the width saving.
		for (const item of model.items) assert.doesNotMatch(item.label, /\d/);
	});
	await test('平台筛选：超过上限降级为下拉菜单，宽度与平台数无关', () => {
		const wide: PlatformId[] = ['codex', 'claude-code', 'antigravity'];
		assert.equal(CHIP_ROW_MAX_PLATFORMS, 3);
		assert.equal(buildPlatformFilter(filterIndex, wide.slice(0, 3)).kind, 'chips');
		// One extra platform must flip the model, not widen the row.
		const model = buildPlatformFilter(filterIndex, [...wide, 'cursor' as PlatformId]);
		assert.equal(model.kind, 'menu');
		assert.equal(model.items.length, 5);
		assert.equal(model.items[4].id, 'cursor');
		assert.equal(model.items[4].count, 0);
	});
	await test('平台筛选计数一次遍历完成，且包含不在顺序表里的平台', () => {
		// Count how many element reads the selector performs. A per-platform
		// filter would visit every prompt once per platform; a single pass
		// visits each exactly once. This is the regression guard for the
		// O(platforms x prompts) shape that used to run on every repaint.
		let visits = 0;
		const counted = new Proxy(filterIndex.prompts, {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && /^\d+$/.test(prop)) visits += 1;
				return Reflect.get(target, prop, receiver);
			},
		}) as unknown as PromptRecord[];
		const probe = { ...filterIndex, prompts: counted };
		const order: PlatformId[] = ['codex', 'claude-code', 'antigravity', 'cursor', 'chatgpt' as PlatformId];
		const counts = countPromptsByPlatform(probe, order);
		assert.equal(counts.get('all'), filterIndex.prompts.length);
		assert.equal(visits, filterIndex.prompts.length);

		// A platform the index contains but `order` omits still counts toward
		// `all`, and simply has no chip of its own.
		const stray = emptyIndex();
		stray.prompts.push({ ...filterIndex.prompts[0], platform: 'chatgpt' as PlatformId });
		const strayCounts = countPromptsByPlatform(stray, ['codex']);
		assert.equal(strayCounts.get('all'), 1);
		assert.equal(strayCounts.get('codex'), 0);
		assert.equal(strayCounts.get('chatgpt'), undefined);
	});
	await test('真实侧边栏：项目和会话默认收起，点击逐级展开及收起', async () => {
		const { root, view } = treeFixture(); await view.onOpen();
		assert.equal(root.all('ph-project-head').length, 2);
		assert.equal(root.all('ph-project-body').length, 0);
		assert.equal(root.all('ph-session-head').length, 0);
		assert.equal(root.all('ph-prompt').length, 0);
		root.all('ph-project-head')[0].fire('click');
		assert.equal(root.all('ph-project-body').length, 1);
		assert.equal(root.all('ph-session-head').length, 2);
		assert.equal(root.all('ph-session-body').length, 0);
		root.all('ph-session-head')[0].fire('click');
		assert.equal(root.all('ph-session-body').length, 1);
		assert.equal(root.all('ph-prompt').length, 1);
		root.all('ph-session-head')[0].fire('click');
		assert.equal(root.all('ph-prompt').length, 0);
		root.all('ph-project-head')[0].fire('click');
		assert.equal(root.all('ph-session-head').length, 0);
	});
	await test('刷新与搜索保留手动展开状态，新项目与新会话仍默认收起，最近视图照常展示', async () => {
		const { root, view, append } = treeFixture(); await view.onOpen();
		root.all('ph-project-head')[0].fire('click');
		root.all('ph-session-head')[0].fire('click');
		append('d', '/one'); append('e', '/new'); view.refresh();
		assert.equal(root.all('ph-project-head').length, 3);
		assert.equal(root.all('ph-project-body').length, 1);
		assert.equal(root.all('ph-session-head').length, 3);
		assert.equal(root.all('ph-session-body').length, 1);
		assert.equal(root.all('ph-prompt').length, 1);
		let input = root.all('ph-search-input')[0]; input.value = 'prompt c'; input.fire('input');
		assert.equal(root.all('ph-project-body').length, 0);
		input = root.all('ph-search-input')[0]; input.value = ''; input.fire('input');
		assert.equal(root.all('ph-session-body').length, 1);
		root.find((el) => el.options.attr?.['aria-label'] === '查看最近指令')[0].fire('click');
		assert.equal(root.all('ph-recent-item').length, 5);
		root.find((el) => el.options.attr?.['aria-label'] === '返回分层视图')[0].fire('click');
		assert.equal(root.all('ph-session-body').length, 1);
	});
	console.log(`全部通过：${passed} 个视图与菜单场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
