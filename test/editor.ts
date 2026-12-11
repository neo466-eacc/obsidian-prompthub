import assert from 'node:assert/strict';
import { MarkdownView, Notice } from './obsidian-mock';
import type { Workspace } from 'obsidian';
import { insertIntoCurrentNote, preserveEditorFocus, resolveNoteView } from '../src/ui/editor';
import { PromptHubView, type PromptHubViewHost } from '../src/ui/view';
import PromptHubPlugin from '../src/main';
import { setLanguage } from '../src/i18n';

function note(path = '目标笔记.md', initial = '前后', mode = 'source') {
	let value = initial;
	let from = 1, to = 1;
	let focused = false;
	let displayed = initial;
	let detached = false;
	let ignore = false;
	const editor = {
		getValue: () => value,
		replaceSelection: (text: string) => {
			if (ignore) return;
			value = value.slice(0, from) + text + value.slice(to);
			from += text.length; to = from;
			if (!detached) displayed = value;
		},
		focus: () => { focused = true; },
	};
	const view = Object.assign(new MarkdownView(), {
		file: { path }, editor, getMode: () => mode, getViewData: () => displayed, leaf: {} as any,
	});
	view.leaf.view = view;
	return { view, editor, get value() { return value; }, get displayed() { return displayed; },
		get focused() { return focused; }, select: (a: number, b = a) => { from = a; to = b; },
		detach: () => { detached = true; }, ignore: () => { ignore = true; } };
}
function workspace(active: ReturnType<typeof note> | null, recent = active, leaves = recent ? [recent] : []) {
	const state = { active, recent, activeEditor: null as any, focusedLeaf: null as any };
	const api = {
		getActiveViewOfType: () => state.active?.view ?? null,
		getMostRecentLeaf: () => state.recent?.view.leaf ?? null,
		getLeavesOfType: () => leaves.map((n) => n.view.leaf),
		get activeEditor() { return state.activeEditor; },
		setActiveLeaf: (leaf: any) => { state.focusedLeaf = leaf; },
	} as unknown as Workspace;
	return { api, state };
}
let passed = 0;
async function test(name: string, run: () => void | Promise<void>) { await run(); passed++; console.log(`PASS ${name}`); }

/** Element-shaped fixture exercises the actual sidebar action binding, not a copied click handler. */
class Element {
	children: Element[] = [];
	listeners = new Map<string, (event: any) => void>();
	attrs: Record<string, string>;
	constructor(options: any = {}) { this.attrs = options.attr ?? {}; }
	createDiv(options?: any) { const el = new Element(options); this.children.push(el); return el; }
	createEl(_tag: string, options?: any) { const el = new Element(options); this.children.push(el); return el; }
	addEventListener(name: string, callback: (event: any) => void) { this.listeners.set(name, callback); }
}
function sidebarButton(api: Workspace) {
	const plugin = new PromptHubPlugin({ workspace: api } as any, {} as any);
	const view = new PromptHubView({} as any, plugin as unknown as PromptHubViewHost);
	const foot = new Element();
	(view as any).renderPromptActions(foot, { text: '插入文本' });
	return foot.children[0].children.find((el) => el.attrs['aria-label'] === '插入到当前笔记')!;
}

async function main() {
	// These cases assert the wording of the insert feedback, so pin the language
	// instead of letting it fall back to the host's.
	setLanguage('zh');
	await test('复现旧代码：侧边栏激活后误选第一个阅读窗格，隐藏缓冲区变化而笔记未变', () => {
		const hidden = note('旧阅读笔记.md', '旧内容', 'preview'); hidden.detach();
		const target = note();
		const ws = workspace(null, target, [hidden, target]);
		// The old fallback was getLeavesOfType(markdown)[0], regardless of mode/recency.
		const legacyEditor = (ws.api.getLeavesOfType('markdown')[0].view as any).editor;
		legacyEditor.replaceSelection('插入文本');
		assert.equal(hidden.displayed, '旧内容');
		assert.notEqual(hidden.value, hidden.displayed);
		assert.equal(target.value, '前后');
		assert.equal(resolveNoteView(ws.api), target.view);
		assert.equal(insertIntoCurrentNote(ws.api, '插入文本').status, 'inserted');
		assert.equal(target.value, '前插入文本后');
		assert.equal(target.displayed, target.value);
	});
	await test('当前编辑窗格优先，不采用指向另一笔记的 activeEditor', () => {
		const target = note(), stale = note('其他笔记.md');
		const ws = workspace(target, stale); ws.state.activeEditor = { editor: stale.editor };
		assert.deepEqual(insertIntoCurrentNote(ws.api, 'A'), { status: 'inserted', path: '目标笔记.md' });
		assert.equal(target.value, '前A后'); assert.equal(stale.value, '前后');
	});
	await test('键盘点击侧边栏后用最近主窗格，不依赖 activeEditor 或叶子顺序', () => {
		const old = note('旧笔记.md'), target = note();
		const ws = workspace(null, target, [old, target]); ws.state.activeEditor = { editor: old.editor };
		assert.equal(insertIntoCurrentNote(ws.api, 'B').status, 'inserted');
		assert.equal(old.value, '前后'); assert.equal(target.value, '前B后');
		assert.equal(ws.state.focusedLeaf, target.view.leaf); assert.equal(target.focused, true);
	});
	await test('在选区替换，多行中文与重复插入正确落在光标处', () => {
		const target = note('目标.md', '开头待替换结尾'); target.select(2, 5);
		const ws = workspace(target);
		assert.equal(insertIntoCurrentNote(ws.api, '中文\n第二行').status, 'inserted');
		assert.equal(target.value, '开头中文\n第二行结尾');
		assert.equal(insertIntoCurrentNote(ws.api, '!').status, 'inserted');
		assert.equal(target.value, '开头中文\n第二行!结尾');
	});
	await test('空笔记也能插入，不把空正文当成未打开笔记', () => {
		const target = note('空笔记.md', ''); target.select(0);
		assert.equal(insertIntoCurrentNote(workspace(target).api, '内容').status, 'inserted');
		assert.equal(target.value, '内容');
	});
	await test('阅读模式拒绝写入隐藏编辑器，不回退其他可编辑笔记', () => {
		const preview = note('阅读.md', '正文', 'preview'), other = note('其他.md');
		assert.equal(insertIntoCurrentNote(workspace(preview, other).api, 'X').status, 'preview');
		assert.equal(preview.value, '正文'); assert.equal(other.value, '前后');
		assert.equal(insertIntoCurrentNote(workspace(null, preview, [other, preview]).api, 'X').status, 'preview');
	});
	await test('未选中 Markdown 笔记、已关闭目标或空白窗格不写入任意打开笔记', () => {
		const old = note('旧.md');
		assert.equal(insertIntoCurrentNote(workspace(null, null, [old]).api, 'X').status, 'no-note');
		const ws = workspace(null, null, [old]); ws.state.activeEditor = { editor: old.editor };
		assert.equal(resolveNoteView(ws.api), null);
		const blank = note(); (blank.view as any).file = null;
		assert.equal(insertIntoCurrentNote(workspace(blank, old).api, 'X').status, 'no-note');
		assert.equal(old.value, '前后');
	});
	await test('编辑器静默拒绝修改时不给假成功，空内容或相同选区也提示未变化', () => {
		const blocked = note(); blocked.ignore();
		assert.equal(insertIntoCurrentNote(workspace(blocked).api, 'X').status, 'unchanged');
		const same = note(); same.select(0, 2);
		assert.equal(insertIntoCurrentNote(workspace(same).api, '前后').status, 'unchanged');
		assert.equal(insertIntoCurrentNote(workspace(note()).api, '').status, 'unchanged');
	});
	await test('即使编辑缓冲区修改，实际 view 未变化也不提示成功', () => {
		const detached = note(); detached.detach();
		assert.equal(insertIntoCurrentNote(workspace(detached).api, 'X').status, 'not-applied');
		assert.equal(detached.displayed, '前后');
		const beforeRetry = detached.value;
		assert.equal(insertIntoCurrentNote(workspace(detached).api, 'Y').status, 'not-applied');
		assert.equal(detached.value, beforeRetry);
	});
	await test('成功写入后聚焦失败不误报插入失败，避免重试重复插入', () => {
		const target = note(); target.editor.focus = () => { throw new Error('focus unavailable'); };
		assert.equal(insertIntoCurrentNote(workspace(target).api, 'X').status, 'inserted');
		assert.equal(target.value, '前X后');
	});
	await test('真实侧边栏鼠标按钮保留焦点，click 才插入且通知带目标路径', () => {
		const target = note(), ws = workspace(target), button = sidebarButton(ws.api);
		Notice.messages = [];
		let prevented = false, stopped = false;
		const mouse = { button: 0, preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } };
		button.listeners.get('mousedown')!(mouse);
		assert.equal(prevented, true); assert.equal(stopped, true); assert.equal(target.value, '前后');
		button.listeners.get('click')!({ stopPropagation() {} });
		assert.equal(target.value, '前插入文本后');
		assert.deepEqual(Notice.messages, ['已插入当前笔记：目标笔记.md']);
	});
	await test('真实侧边栏键盘点击不依赖 mousedown，也能插入最近主编辑器', () => {
		const target = note(), button = sidebarButton(workspace(null, target).api);
		Notice.messages = [];
		button.listeners.get('click')!({ detail: 0, stopPropagation() {} });
		assert.equal(target.value, '前插入文本后');
		assert.ok(Notice.messages[0].startsWith('已插入当前笔记'));
	});
	await test('插件在阅读、无目标、静默拒绝或抛错时都不显示已插入', () => {
		const blocked = note(); blocked.ignore();
		const throwing = note(); throwing.editor.replaceSelection = () => { throw new Error('simulated editor failure'); };
		for (const ws of [workspace(note('阅读.md', '正文', 'preview')), workspace(null), workspace(blocked), workspace(throwing)]) {
			Notice.messages = [];
			const plugin = new PromptHubPlugin({ workspace: ws.api } as any, {} as any);
			plugin.insertPrompt('X');
			assert.equal(Notice.messages.length, 1);
			assert.ok(!Notice.messages[0].startsWith('已插入'));
		}
	});
	await test('右键不被焦点保护截获，菜单仍可使用', () => {
		let calls = 0;
		preserveEditorFocus({ button: 2, preventDefault: () => calls++, stopPropagation: () => calls++ } as unknown as MouseEvent);
		assert.equal(calls, 0);
	});
	console.log(`全部通过：${passed} 个编辑器插入场景`);
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
