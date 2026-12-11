/**
 * WorkBuddy adapter (v0.9.8).
 *
 * WorkBuddy is the best-behaved source PromptHub reads - every line carries an
 * epoch-ms timestamp and every user message carries the session's `cwd` - so
 * what needs guarding is not data recovery but *what counts as a prompt*:
 *
 *   1. Most user-role messages are injected context, not typing. The per-turn
 *      `user_info` / `identity_context` block arrives as `role: "user"` and
 *      cleans down to nothing; the real question rides along in a separate
 *      `<user_query>`.
 *   2. After compacting a long conversation the app injects a continuation
 *      prompt that reads like a request but has no user behind it.
 *   3. The app was renamed (WorkBuddy → WorkBuddy AI) and so was its data
 *      directory, so one platform reads both - a rename must not look like
 *      data loss.
 *
 * Build: npm run test:workbuddy
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { WorkBuddyAdapter } from '../src/adapters/workbuddy';
import { cleanPrompt } from '../src/core/clean';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { DEFAULT_SETTINGS } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

const CTX = { clean: { redact: true }, maxFileMb: 1024 };

/** A user turn as the app sends it: reminder block plus the real question. */
function userTurn(text: string, cwd: string, ts: number): string {
	return JSON.stringify({
		type: 'message',
		role: 'user',
		timestamp: ts,
		cwd,
		content: [
			{ type: 'input_text', text: '<system-reminder data-role="additional-data">\n<current_time>\nnow\n</current_time>\n</system-reminder>\n<user_query>' + text + '</user_query>' },
		],
	});
}

/** The per-turn context injection: user-role, but not typing. */
function contextTurn(cwd: string, ts: number): string {
	return JSON.stringify({
		type: 'message',
		role: 'user',
		timestamp: ts,
		cwd,
		content: [{ type: 'input_text', text: '<system-reminder data-role="user-context">\n<user_info>\nOS Version: darwin\n</user_info>\n</system-reminder>' }],
	});
}

function assistantTurn(text: string, cwd: string, ts: number): string {
	return JSON.stringify({
		type: 'message',
		role: 'assistant',
		timestamp: ts,
		cwd,
		content: [{ type: 'output_text', text }],
	});
}

function otherEvents(ts: number): string[] {
	return [
		JSON.stringify({ type: 'session-meta', sessionId: 's', timestamp: ts }),
		JSON.stringify({ type: 'reasoning', timestamp: ts, rawContent: 'thinking' }),
		JSON.stringify({ type: 'function_call', timestamp: ts, name: 'Bash', arguments: '{}' }),
		JSON.stringify({ type: 'file-history-snapshot', timestamp: ts, snapshot: {} }),
	];
}

function makeInstall(root: string, slug: string, id: string, lines: string[]): void {
	const dir = path.join(root, 'projects', slug);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`, 'utf8');
}

function settingsFor(root: string) {
	return {
		...DEFAULT_SETTINGS,
		workbuddyRoot: root,
		enableCodex: false,
		enableClaudeCode: false,
		enableAntigravity: false,
		enableCursor: false,
	};
}

// ---------------------------------------------------------------------------

function testInjectedTextIsNotAPrompt(): void {
	console.log('\n=== 注入内容不算提问');

	const context = '<system-reminder data-role="user-context">\n<user_info>\nOS Version: darwin\n</user_info>\n</system-reminder>';
	check('纯上下文注入被丢弃', cleanPrompt(context, { redact: true }).dropped);

	const withQuery = context.replace('</system-reminder>', '</system-reminder>\n<user_query>真正的问题</user_query>');
	const cleaned = cleanPrompt(withQuery, { redact: true });
	check('上下文之后的问题保留', !cleaned.dropped && cleaned.text.trim() === '真正的问题', cleaned.text.trim());

	const continuation = 'Please continue with the conversation based on the summarized context above. Maintain the same level of detail and helpfulness as before the summarization.';
	check('压缩后的续写提示被丢弃', cleanPrompt(continuation, { redact: true }).dropped);

	// A prompt that merely mentions the phrase must survive.
	const nearMiss = '请解释 Please continue with the conversation 这句话的语法';
	check('只是提到该句子的提问保留', !cleanPrompt(nearMiss, { redact: true }).dropped);
}

async function testParseShape(): Promise<void> {
	console.log('\n=== 解析：只收用户提问');
	const base = mkdtempSync(path.join(os.tmpdir(), 'prompthub-wb-'));
	const root = path.join(base, 'wb-ai');
	try {
		makeInstall(root, 'Users-example-project-demo', 'aaaaaaaa-0000-0000-0000-000000000001', [
			...otherEvents(1_700_000_000_000),
			contextTurn('/Users/example/project/demo', 1_700_000_001_000),
			userTurn('第一条', '/Users/example/project/demo', 1_700_000_002_000),
			assistantTurn('回答一', '/Users/example/project/demo', 1_700_000_003_000),
			userTurn('第二条', '/Users/example/project/demo', 1_700_000_004_000),
			userTurn('第一条', '/Users/example/project/demo', 1_700_000_005_000), // repeat
		]);

		const adapter = new WorkBuddyAdapter();
		const files = await adapter.listSources(root);
		check('列出一个会话文件', files.length === 1, `${files.length}`);

		const parsed = await adapter.parse(files[0], CTX);
		check('会话 id 用文件名', parsed?.sessionId === 'aaaaaaaa-0000-0000-0000-000000000001', parsed?.sessionId);
		check('只收用户提问', parsed?.prompts.length === 2, `${parsed?.prompts.length}`);
		check('上下文注入被排除', !parsed?.prompts.some((p) => p.text.includes('OS Version')));
		check('助手回复被排除', !parsed?.prompts.some((p) => p.text.includes('回答')));
		check('会话内去重', parsed?.prompts.filter((p) => p.text === '第一条').length === 1);
		check('项目路径来自 cwd', parsed?.projectPath === '/Users/example/project/demo', parsed?.projectPath);
		check('顺序与时间一致', parsed?.prompts.map((p) => p.text).join('|') === '第一条|第二条', parsed?.prompts.map((p) => p.text).join('|'));
		check('使用真实时间戳', parsed?.prompts[0].createdAt === 1_700_000_002_000, `${parsed?.prompts[0].createdAt}`);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

async function testBothRootsAreRead(): Promise<void> {
	console.log('\n=== 改名前后两个目录都读');
	const base = mkdtempSync(path.join(os.tmpdir(), 'prompthub-wb2-'));
	const newRoot = path.join(base, 'wb-ai');
	const oldRoot = path.join(base, 'wb');
	try {
		makeInstall(newRoot, 'Users-example-project-demo', 'bbbbbbbb-0000-0000-0000-000000000001', [
			userTurn('新版的一条', '/Users/example/project/demo', 1_700_000_010_000),
		]);
		makeInstall(oldRoot, 'Users-example-WorkBuddy-2026-11-30-13-45-51', 'cccccccc-0000-0000-0000-000000000001', [
			userTurn('旧版的一条', '/Users/example/WorkBuddy/2026-11-30-13-45-51', 1_700_000_020_000),
		]);

		const adapter = new WorkBuddyAdapter();
		const files = await adapter.listSources(newRoot);
		check('两个目录的文件都列出', files.length === 2, `${files.length}`);
		check('available 认任一目录存在', await adapter.available(newRoot));

		// Pointing at the old directory must find the new one just the same.
		const reversed = await adapter.listSources(oldRoot);
		check('反向指向也读到两个', reversed.length === 2, `${reversed.length}`);

		const { report } = await runSync(emptyIndex(), settingsFor(newRoot), [new WorkBuddyAdapter()]);
		check('同步收录两个会话', report.sessions === 2, `${report.sessions}`);
		check('两个会话的指令都在', report.prompts === 2, `${report.prompts}`);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

async function testScratchWorkspaceGroupsUnderParent(): Promise<void> {
	console.log('\n=== 临时工作区归并到父目录');
	const base = mkdtempSync(path.join(os.tmpdir(), 'prompthub-wb3-'));
	const root = path.join(base, 'wb-ai');
	try {
		makeInstall(root, 'Users-example-WorkBuddy AI-2026-11-23-13-14-44', 'dddddddd-0000-0000-0000-000000000001', [
			userTurn('做一份 PPT', '/Users/example/WorkBuddy AI/2026-11-23-13-14-44', 1_700_000_030_000),
		]);
		const adapter = new WorkBuddyAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		// The folder is a per-task scratch dir; the parent is the real name.
		check('项目路径上移到父目录', parsed?.projectPath === '/Users/example/WorkBuddy AI', parsed?.projectPath);
		check('名称取父目录', path.basename(parsed!.projectPath) === 'WorkBuddy AI');
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

async function testEndToEnd(): Promise<void> {
	console.log('\n=== 接入同步管线');
	const base = mkdtempSync(path.join(os.tmpdir(), 'prompthub-wb4-'));
	const root = path.join(base, 'wb-ai');
	try {
		makeInstall(root, 'Users-example-project-demo', 'eeeeeeee-0000-0000-0000-000000000001', [
			contextTurn('/Users/example/project/demo', 1_700_000_040_000),
			userTurn('一', '/Users/example/project/demo', 1_700_000_041_000),
			assistantTurn('a', '/Users/example/project/demo', 1_700_000_042_000),
			userTurn('二', '/Users/example/project/demo', 1_700_000_043_000),
		]);
		const settings = settingsFor(root);
		const first = await runSync(emptyIndex(), settings, [new WorkBuddyAdapter()]);
		check('一个会话', first.report.sessions === 1, `${first.report.sessions}`);
		check('两条指令', first.report.prompts === 2, `${first.report.prompts}`);
		check('无失败', first.report.failures.length === 0, first.report.failures.map((f) => f.reason).join(','));
		check('平台标记正确', Object.values(first.index.sessions)[0].platform === 'workbuddy');

		const second = await runSync(first.index, settings, [new WorkBuddyAdapter()]);
		check('二次同步无变更', second.report.changedFiles === 0, `${second.report.changedFiles}`);
		check('二次同步不重复收录', second.index.prompts.length === 2, `${second.index.prompts.length}`);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

async function testRealDataIfPresent(): Promise<void> {
	if (process.argv.includes('--fixtures-only')) return;
	console.log('\n=== 本机真实数据（存在时）');
	const adapter = new WorkBuddyAdapter();
	if (!(await adapter.available(adapter.defaultRoot()))) {
		console.log('  跳过：没有 ~/.workbuddy-ai 或 ~/.workbuddy');
		return;
	}
	const files = await adapter.listSources(adapter.defaultRoot());
	let prompts = 0;
	let withProject = 0;
	let sessions = 0;
	for (const file of files) {
		const parsed = await adapter.parse(file, CTX);
		if (!parsed) continue;
		sessions += 1;
		prompts += parsed.prompts.length;
		if (parsed.projectPath) withProject += 1;
		// No injected context may survive as a prompt.
		for (const p of parsed.prompts) {
			if (p.text.includes('<system-reminder') || p.text.startsWith('Please continue with the conversation')) {
				check(`注入内容泄漏：${parsed.sessionId.slice(0, 8)}`, false, p.text.slice(0, 50));
			}
		}
	}
	check('读到会话', sessions > 0, `${sessions}`);
	check('读到指令', prompts > 0, `${prompts}`);
	console.log(`  会话 ${sessions}，指令 ${prompts}，其中有项目路径的 ${withProject} 个`);
}

async function main(): Promise<void> {
	testInjectedTextIsNotAPrompt();
	await testParseShape();
	await testBothRootsAreRead();
	await testScratchWorkspaceGroupsUnderParent();
	await testEndToEnd();
	await testRealDataIfPresent();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main().catch((err) => {
	console.error(err);
	process.exit(1);
});
