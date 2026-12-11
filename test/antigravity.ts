/**
 * Antigravity adapter (v0.4.0).
 *
 * The invariant under test: only what the human typed is collected. Antigravity
 * writes the assistant answer, every tool call and the stream-abort notice into
 * the same JSONL, and one of those notices ("The stream was interrupted. Please
 * continue the task you were working on.") reads exactly like a prompt. If the
 * `source` filter regresses, the library silently fills with agent text.
 *
 * Build: npm run test:antigravity
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AntigravityAdapter, extractUserRequest, fileUriToPath } from '../src/adapters/antigravity';
import { readTableSafe } from '../src/adapters/sqlite';
import { cleanPrompt } from '../src/core/clean';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function testUriToPath(): void {
	console.log('\n=== workspace URI 转换');
	check('macOS 绝对路径', fileUriToPath('file:///Users/example/project/neo/sample-project') === '/Users/example/project/neo/sample-project');
	check('百分号编码还原', fileUriToPath('file:///Users/example/my%20repo') === '/Users/example/my repo');
	check('非 file 协议原样返回', fileUriToPath('/already/a/path') === '/already/a/path');
	check('空串安全', fileUriToPath('') === '');
}

function testExtract(): void {
	console.log('\n=== <USER_REQUEST> 抽取');
	const wrapped = '<USER_REQUEST>\n真正的提问\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x\n</ADDITIONAL_METADATA>';
	check('抽出包裹内的文本', extractUserRequest(wrapped).trim() === '真正的提问');
	check('保留多行内容', extractUserRequest('<USER_REQUEST>\n第一行\n第二行\n</USER_REQUEST>').includes('第二行'));
	check('无包裹时原样返回', extractUserRequest('裸文本') === '裸文本');
}

function testClean(): void {
	console.log('\n=== 清洗');
	const raw = '<USER_REQUEST>\n帮我重构 sync.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06T13:24:16+08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).\n</USER_SETTINGS_CHANGE>';
	const result = cleanPrompt(raw, { redact: true });
	check('未被丢弃', !result.dropped);
	check('保留真实提问', result.text === '帮我重构 sync.ts', JSON.stringify(result.text));
	check('时间元数据已剥离', !result.text.includes('current local time'));
	check('设置变更已剥离', !result.text.includes('Model Selection'));

	const multi = cleanPrompt('<USER_REQUEST>\n读一下 a.ts\n再看 b.ts\n</USER_REQUEST>', { redact: true });
	check('多行提问完整保留', multi.text === '读一下 a.ts\n再看 b.ts', JSON.stringify(multi.text));
}

/** Build a throwaway Antigravity-shaped installation. */
function makeFixture(): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-agy-'));
	const logs = path.join(root, 'brain', '11111111-2222-3333-4444-555555555555', '.system_generated', 'logs');
	mkdirSync(logs, { recursive: true });

	const steps = [
		{
			step_index: 0,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			created_at: '2026-12-01T10:00:00Z',
			content:
				'<USER_REQUEST>\n第一个真实提问\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T18:00:00+08:00.\n</ADDITIONAL_METADATA>',
		},
		{ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z', content: '这是模型的回答，绝不能收录' },
		{ step_index: 2, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-01T10:00:06Z', content: '{"tool":"read_file","path":"/tmp/x"}' },
		{
			step_index: 3,
			source: 'SYSTEM',
			type: 'ERROR_MESSAGE',
			created_at: '2026-12-01T10:00:07Z',
			content: 'Error: The stream was interrupted. Please continue the task you were working on.',
		},
		{
			step_index: 4,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			created_at: '2026-12-01T10:05:00Z',
			content: '<USER_REQUEST>\n第二个真实提问\n</USER_REQUEST>',
		},
		{ step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-01T10:06:00Z', content: '<USER_REQUEST>\n   \n</USER_REQUEST>' },
		{ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:07:00Z', content: '' },
	];

	writeFileSync(path.join(logs, 'transcript.jsonl'), `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
	return root;
}

async function testFixture(): Promise<void> {
	console.log('\n=== 合成 transcript');
	const root = makeFixture();
	try {
		const adapter = new AntigravityAdapter();
		check('目录被识别为可用', await adapter.available(root));

		const files = await adapter.listSources(root);
		check('找到 transcript（点目录下也能扫到）', files.length === 1, `files=${files.length}`);

		const parsed = await adapter.parse(files[0], { clean: { redact: true }, maxFileMb: 1024 });
		if (!parsed) {
			check('解析成功', false);
			return;
		}

		check('只收录用户指令', parsed.prompts.length === 2, `实际 ${parsed.prompts.length} 条`);
		const texts = parsed.prompts.map((p) => p.text);
		check('第一条内容正确', texts[0] === '第一个真实提问', JSON.stringify(texts[0]));
		check('第二条内容正确', texts[1] === '第二个真实提问', JSON.stringify(texts[1]));
		check('不含模型回答', !texts.some((t) => t.includes('模型的回答')));
		check('不含工具调用', !texts.some((t) => t.includes('read_file')));
		check('不含中断提示', !texts.some((t) => t.includes('stream was interrupted')));
		check('空提问被剔除', !texts.some((t) => t.trim() === ''));
		check('sessionId 取自目录名', parsed.sessionId === '11111111-2222-3333-4444-555555555555');
		check('无 workspace 时给出标签', parsed.projectPath === '' && parsed.projectLabel === '未分类项目');
		check('时间戳被解析', parsed.prompts[0].createdAt === Date.parse('2026-12-01T10:00:00Z'));
		check('模型/系统步骤计入 rejected', parsed.stats.rejected >= 4, `rejected=${parsed.stats.rejected}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testSqlite(): Promise<void> {
	console.log('\n=== SQLite 读取');
	const missing = await readTableSafe(path.join(os.tmpdir(), 'definitely-not-here.db'), 'conversation_summaries');
	check('文件不存在时返回空数组', Array.isArray(missing) && missing.length === 0);

	const dbPath = path.join(os.homedir(), '.gemini/antigravity/conversation_summaries.db');
	const rows = await readTableSafe(dbPath, 'conversation_summaries');
	if (rows.length === 0) {
		console.log('  跳过：本机没有 Antigravity 会话索引');
		return;
	}
	check('读到会话行', rows.length > 0, `${rows.length} 行`);
	check('列名解析正确', typeof rows[0].conversation_id === 'string' && 'workspace_uris' in rows[0]);
	const withWorkspace = rows.filter((r) => typeof r.workspace_uris === 'string' && r.workspace_uris.startsWith('['));
	check('workspace_uris 是 JSON 数组', withWorkspace.length > 0, `${withWorkspace.length}/${rows.length}`);
	check('不存在表返回空', (await readTableSafe(dbPath, 'no_such_table')).length === 0);
}

async function testRealData(): Promise<void> {
	console.log('\n=== 真实数据');
	const adapter = new AntigravityAdapter();
	const root = adapter.defaultRoot();
	if (!(await adapter.available(root))) {
		console.log('  跳过：本机未安装 Antigravity');
		return;
	}

	const files = await adapter.listSources(root);
	await adapter.prepare(root);

	let prompts = 0;
	let sessions = 0;
	let leaked = 0;
	for (const file of files) {
		const parsed = await adapter.parse(file, { clean: { redact: true }, maxFileMb: 1024 });
		if (!parsed || parsed.prompts.length === 0) continue;
		sessions += 1;
		prompts += parsed.prompts.length;
		for (const prompt of parsed.prompts) {
			if (prompt.text.includes('current local time')) leaked += 1;
			if (prompt.text.includes('USER_REQUEST')) leaked += 1;
			if (prompt.text.startsWith('Error: The stream was interrupted')) leaked += 1;
		}
	}

	check('至少解析出一个会话', sessions > 0, `${sessions} 会话 / ${prompts} 指令`);
	check('无机器文本泄漏', leaked === 0, `leaked=${leaked}`);
}

async function main(): Promise<void> {
	testUriToPath();
	testExtract();
	testClean();
	await testFixture();
	await testSqlite();
	await testRealData();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main();
