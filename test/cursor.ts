/**
 * Cursor adapter (v0.9.7).
 *
 * Cursor's transcripts are the weakest source PromptHub reads, and the test
 * pins exactly the two ways that shows up:
 *
 *   1. **Most files carry no timestamp.** 28 of 44 on this machine have none at
 *      all. Line order therefore has to be the ordering signal - if a later
 *      refactor sorts by a timestamp that is 0 for every prompt, the sidebar
 *      shows the conversation backwards and nothing errors.
 *   2. **The `<timestamp>` prefix is part of the message text.** It is the only
 *      clock available, so the adapter reads it before cleaning - but it must
 *      not survive into the prompt or the session title.
 *
 * The project slug is also ambiguous by construction (`/` became `-`), so the
 * resolver is tested on a real path, a deleted project and a non-path slug.
 *
 * Build: npm run test:cursor
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CursorAdapter, readTimestamp, resolveCursorProject } from '../src/adapters/cursor';
import { cleanPrompt, deriveTitle } from '../src/core/clean';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { DEFAULT_SETTINGS } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

let projectRoot = '';
const projectSlug = (relative: string) => path.join(projectRoot, relative).replace(/[\\/:_ ]/g, '-').replace(/^-+/, '');

const CTX = { clean: { redact: true }, maxFileMb: 1024 };

/** One user turn, optionally with the timestamp prefix Cursor adds. */
function userLine(text: string, stamp?: string): string {
	const body = `<user_query>\n${text}\n</user_query>`;
	const full = stamp ? `<timestamp>${stamp}</timestamp>\n${body}` : body;
	return JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: full }] } });
}

function assistantLine(text: string): string {
	return JSON.stringify({
		role: 'assistant',
		message: { content: [{ type: 'text', text }, { type: 'tool_use', input: { cmd: 'ls' } }] },
	});
}

function makeInstall(slug: string, sessions: Array<{ id: string; lines: string[] }>): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-cursor-'));
	for (const session of sessions) {
		const dir = path.join(root, 'projects', slug, 'agent-transcripts', session.id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, `${session.id}.jsonl`), `${session.lines.join('\n')}\n`, 'utf8');
	}
	return root;
}

function settingsFor(root: string) {
	return {
		...DEFAULT_SETTINGS,
		cursorRoot: root,
		enableCodex: false,
		enableClaudeCode: false,
		enableAntigravity: false,
	};
}

// ---------------------------------------------------------------------------

function testResolveProject(): void {
	console.log('\n=== 项目 slug 还原');

	// This project exists on disk, so the greedy prefix walk resolves it fully.
	const real = resolveCursorProject(projectSlug('sample'));
	check('已存在项目解析出完整路径', real.path === path.join(projectRoot, 'sample'), real.path);
	check('名称取最后一段', real.label === 'sample', real.label);

	// The slug collapses `_` into `-`: the directory on disk is `sample_info`.
	const underscore = resolveCursorProject(projectSlug('tools/sample_info'));
	check('下划线目录也能还原', underscore.path === path.join(projectRoot, 'tools/sample_info'), underscore.path);
	check('名称用磁盘上的真实拼写', underscore.label === 'sample_info', underscore.label);

	const dashed = resolveCursorProject(projectSlug('tools/Data_Analysis_App'));
	check('多段下划线目录还原', dashed.path === path.join(projectRoot, 'tools/Data_Analysis_App'), dashed.path);
	check('名称保留真实大小写', dashed.label === 'Data_Analysis_App', dashed.label);

	// Deleted project: the tail is kept as the name, but no path is claimed.
	const gone = resolveCursorProject(projectSlug('sample/sampleEngine'));
	check('已删除项目不谎报路径', gone.path === '', `"${gone.path}"`);
	check('已删除项目仍给出可读名称', gone.label === 'sampleEngine', gone.label);

	// Not a path at all.
	const bare = resolveCursorProject('empty-window');
	check('非路径 slug 没有路径', bare.path === '', bare.path);
	check('非路径 slug 原样作为名称', bare.label === 'empty-window', bare.label);

	const epoch = resolveCursorProject('1776052039212');
	check('纯数字窗口 id 换成占位名', epoch.label === '未命名工作区', epoch.label);
}

function testReadTimestamp(): void {
	console.log('\n=== 时间戳抽取');
	const withStamp = '<timestamp>Monday, Apr 27, 2026, 10:29 AM (UTC+8)</timestamp>\n<user_query>x</user_query>';
	const parsed = readTimestamp(withStamp);
	check('解析出正确时刻', new Date(parsed).toISOString() === '2026-04-27T02:29:00.000Z', new Date(parsed).toISOString());
	check('无时间戳返回 0', readTimestamp('<user_query>x</user_query>') === 0);
	for (const [zone, expected] of [
		['UTC', '2026-04-27T10:29:00.000Z'],
		['UTC+08:00', '2026-04-27T02:29:00.000Z'],
		['UTC+0530', '2026-04-27T04:59:00.000Z'],
		['UTC-5:30', '2026-04-27T15:59:00.000Z'],
		['UTC-8', '2026-04-27T18:29:00.000Z'],
	]) {
		const actual = readTimestamp(`<timestamp>Monday, Apr 27, 2026, 10:29 AM (${zone})</timestamp>`);
		check(`显式时区 ${zone}`, actual === Date.parse(expected), String(actual));
	}
	for (const zone of ['UTC+24', 'UTC+08:60', 'UTC+', 'UTC+bad']) {
		check(`拒绝无效时区 ${zone}`, readTimestamp(`<timestamp>Apr 27, 2026, 10:29 AM (${zone})</timestamp>`) === 0);
	}
	check('ISO 时间戳保持兼容', readTimestamp('<timestamp>2026-04-27T10:29:00+08:00</timestamp>') === Date.parse('2026-04-27T02:29:00Z'));

	// The prefix must not reach the prompt text or the title.
	const cleaned = cleanPrompt(withStamp, { redact: true });
	check('清洗后不残留 timestamp', !cleaned.text.includes('timestamp'), cleaned.text.slice(0, 40));
	check('标题不含时间戳', !deriveTitle(cleaned.text).includes('2026'), deriveTitle(cleaned.text));
	check('正文保留', cleaned.text.trim() === 'x', cleaned.text.trim());
}

async function testParseOrderAndShape(): Promise<void> {
	console.log('\n=== 解析：顺序、去重、噪声');
	const root = makeInstall(projectSlug('sample'), [
		{
			id: '11111111-1111-1111-1111-111111111111',
			lines: [
				userLine('第一条提问'),
				assistantLine('回答一'),
				userLine('第二条提问'),
				assistantLine('回答二'),
				userLine('第一条提问'), // duplicate inside the session
				userLine('@/Users/example/.cursor/projects/x/terminals/1.txt:7-37'), // @-mention
				userLine('第三条提问'),
			],
		},
	]);
	try {
		const adapter = new CursorAdapter();
		const files = await adapter.listSources(root);
		check('列出一个 transcript', files.length === 1, `${files.length}`);

		const parsed = await adapter.parse(files[0], CTX);
		check('会话 id 用目录名', parsed?.sessionId === '11111111-1111-1111-1111-111111111111', parsed?.sessionId);
		check('只收用户提问', parsed?.prompts.length === 3, `${parsed?.prompts.length}`);
		check('丢弃助手回复', !parsed?.prompts.some((p) => p.text.includes('回答')));
		check('会话内去重', parsed?.prompts.filter((p) => p.text === '第一条提问').length === 1);
		check('丢弃 @ 引用噪声', !parsed?.prompts.some((p) => p.text.startsWith('@/')));

		// Order is the whole point: with no timestamps in the file, the only
		// thing keeping the sequence is the monotonic counter.
		const times = parsed?.prompts.map((p) => p.createdAt) ?? [];
		check('时间严格递增', times.every((t, i) => i === 0 || t > times[i - 1]), times.join(','));
		check('正文顺序与文件一致',
			parsed?.prompts.map((p) => p.text).join('|') === '第一条提问|第二条提问|第三条提问',
			parsed?.prompts.map((p) => p.text).join('|'));

		check('项目路径已还原', parsed?.projectPath === path.join(projectRoot, 'sample'), parsed?.projectPath);
		check('有时间时不设 label', parsed?.projectLabel === undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testTimestampsAreUsedWhenPresent(): Promise<void> {
	console.log('\n=== 有时间戳时采用真实时间');
	const root = makeInstall(projectSlug('sample'), [
		{
			id: '22222222-2222-2222-2222-222222222222',
			lines: [
				userLine('甲', 'Monday, Apr 27, 2026, 10:29 AM (UTC+8)'),
				userLine('乙', 'Monday, Apr 27, 2026, 10:31 AM (UTC+8)'),
			],
		},
	]);
	try {
		const adapter = new CursorAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		check('采用第一条的真实时间',
			new Date(parsed!.prompts[0].createdAt).toISOString() === '2026-04-27T02:29:00.000Z',
			new Date(parsed!.prompts[0].createdAt).toISOString());
		check('采用第二条的真实时间',
			new Date(parsed!.prompts[1].createdAt).toISOString() === '2026-04-27T02:31:00.000Z',
			new Date(parsed!.prompts[1].createdAt).toISOString());
		check('startedAt 取第一条', parsed!.startedAt === parsed!.prompts[0].createdAt);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testOutOfOrderTimestampKeepsSequence(): Promise<void> {
	console.log('\n=== 时间戳乱序也不打乱顺序');
	const root = makeInstall(projectSlug('sample'), [
		{
			id: '33333333-3333-3333-3333-333333333333',
			lines: [
				userLine('甲', 'Monday, Apr 27, 2026, 10:31 AM (UTC+8)'),
				// A clock that went backwards must not reorder the conversation.
				userLine('乙', 'Monday, Apr 27, 2026, 10:29 AM (UTC+8)'),
			],
		},
	]);
	try {
		const adapter = new CursorAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		check('顺序仍是文件顺序', parsed?.prompts.map((p) => p.text).join('|') === '甲|乙', parsed?.prompts.map((p) => p.text).join('|'));
		check('时间仍严格递增', parsed!.prompts[1].createdAt > parsed!.prompts[0].createdAt);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testDeletedProjectFallsBackToLabel(): Promise<void> {
	console.log('\n=== 项目已删除时退回名称');
	const root = makeInstall(projectSlug('sample/sampleEngine'), [
		{ id: '44444444-4444-4444-4444-444444444444', lines: [userLine('提问')] },
	]);
	try {
		const adapter = new CursorAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		check('没有路径', parsed?.projectPath === '', `"${parsed?.projectPath}"`);
		check('名称来自 slug 尾段', parsed?.projectLabel === 'sampleEngine', parsed?.projectLabel);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testEndToEnd(): Promise<void> {
	console.log('\n=== 接入同步管线');
	const root = makeInstall(projectSlug('sample'), [
		{ id: '55555555-5555-5555-5555-555555555555', lines: [userLine('一'), assistantLine('a'), userLine('二')] },
		{ id: '66666666-6666-6666-6666-666666666666', lines: [userLine('三')] },
	]);
	try {
		const { index, report } = await runSync(emptyIndex(), settingsFor(root), [new CursorAdapter()]);
		check('两个会话', report.sessions === 2, `${report.sessions}`);
		check('三条指令', report.prompts === 3, `${report.prompts}`);
		check('无失败', report.failures.length === 0, report.failures.map((f) => f.reason).join(','));

		const sessions = Object.values(index.sessions);
		check('平台标记正确', sessions.every((s) => s.platform === 'cursor'));
		check('会话计数与指令一致', sessions.every((s) => s.promptCount === (s.sessionId === '55555555-5555-5555-5555-555555555555' ? 2 : 1)));

		// Incremental: nothing changed, so nothing is re-parsed.
		const second = await runSync(index, settingsFor(root), [new CursorAdapter()]);
		check('二次同步无变更', second.report.changedFiles === 0, `${second.report.changedFiles}`);
		check('二次同步不重复收录', second.index.prompts.length === 3, `${second.index.prompts.length}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testRealDataIfPresent(): Promise<void> {
	if (process.argv.includes('--fixtures-only')) return;
	console.log('\n=== 本机真实数据（存在时）');
	const adapter = new CursorAdapter();
	const root = adapter.defaultRoot();
	if (!(await adapter.available(root))) {
		console.log('  跳过：没有 ~/.cursor/projects');
		return;
	}
	const files = await adapter.listSources(root);
	let prompts = 0;
	let withProject = 0;
	let sessions = 0;
	for (const file of files) {
		const parsed = await adapter.parse(file, CTX);
		if (!parsed) continue;
		sessions += 1;
		prompts += parsed.prompts.length;
		if (parsed.projectPath) withProject += 1;
		// Every session must come back in order, whatever the source lacked.
		const times = parsed.prompts.map((p) => p.createdAt);
		if (!times.every((t, i) => i === 0 || t > times[i - 1])) {
			check(`顺序递增：${parsed.sessionId.slice(0, 8)}`, false);
		}
	}
	check('读到会话', sessions > 0, `${sessions}`);
	check('读到指令', prompts > 0, `${prompts}`);
	console.log(`  会话 ${sessions}，指令 ${prompts}，其中能还原项目路径的 ${withProject} 个`);
}

async function main(): Promise<void> {
	projectRoot = mkdtempSync(path.join(os.tmpdir(), 'prompthub-cursor-project-'));
	for (const folder of ['sample', 'tools/sample_info', 'tools/Data_Analysis_App']) mkdirSync(path.join(projectRoot, folder), { recursive: true });
	try {
	testResolveProject();
	testReadTimestamp();
	await testParseOrderAndShape();
	await testTimestampsAreUsedWhenPresent();
	await testOutOfOrderTimestampKeepsSequence();
	await testDeletedProjectFallsBackToLabel();
	await testEndToEnd();
	await testRealDataIfPresent();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
	} finally { rmSync(projectRoot, { recursive: true, force: true }); }
}

void main().catch((err) => {
	console.error(err);
	process.exit(1);
});
