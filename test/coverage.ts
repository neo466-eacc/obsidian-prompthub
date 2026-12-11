/**
 * Coverage (v0.5.1): nothing gets left behind.
 *
 * The invariant under test: every prompt the user actually typed is reachable,
 * even when the conversation file it belonged to was deleted. Claude Code keeps
 * a global `history.jsonl` whose entries outlive the per-project session files,
 * and a file-only adapter silently drops all of them.
 *
 * Build: npm run test:coverage
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ClaudeCodeAdapter, parsePastedContents } from '../src/adapters/claude';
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

function testPasted(): void {
	console.log('\n=== pastedContents 还原');
	const raw =
		"{'1': {'id': 1, 'type': 'text', 'content': '帮我安装 guizang-ppt-skill 这个 Claude Code 技能', 'timestamp': '1'}}";
	check('从 Python repr 取出内容', parsePastedContents(raw) === '帮我安装 guizang-ppt-skill 这个 Claude Code 技能');
	check('多块拼接', parsePastedContents("{'1': {'content': 'A'}, '2': {'content': 'B'}}") === 'A\n\nB');
	check('空对象安全', parsePastedContents('{}') === '');
	check('转义换行还原', parsePastedContents("{'1': {'content': 'a\\nb'}}") === 'a\nb');
	check('空串安全', parsePastedContents('') === '');
}

function testNoise(): void {
	console.log('\n=== 占位符过滤');
	for (const text of ['[Pasted text #1 +5 lines]', '[Pasted text #1]', '[Image #2]', '/context', '/exit']) {
		check(`过滤 ${text}`, cleanPrompt(text, { redact: false }).dropped);
	}
	check('真实内容不过滤', !cleanPrompt('帮我改一下这个函数', { redact: false }).dropped);
}

/** A fake Claude install with one live session and one history-only session. */
function makeFixture(): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-cov-'));
	const live = 'aaaaaaaa-1111-2222-3333-444444444444';
	const dead = 'bbbbbbbb-1111-2222-3333-444444444444';

	const projDir = path.join(root, 'projects', '-Users-example-project-live');
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		path.join(projDir, `${live}.jsonl`),
		`${JSON.stringify({
			type: 'user',
			sessionId: live,
			cwd: '/Users/example/project/live',
			timestamp: '2026-12-01T00:00:00Z',
			origin: { kind: 'human' },
			message: { role: 'user', content: '磁盘上的指令' },
		})}\n`,
		'utf8',
	);

	const history = [
		// Live session: must be skipped, the conversation file is richer.
		{ display: '磁盘上的指令', pastedContents: '{}', timestamp: '1796000000000', project: '/Users/example/project/live', sessionId: live },
		// Dead session: only history knows about it.
		{ display: '已删除会话的指令一', pastedContents: '{}', timestamp: '1796000100000', project: '/Users/example/project/gone', sessionId: dead },
		{ display: '已删除会话的指令二', pastedContents: '{}', timestamp: '1796000200000', project: '/Users/example/project/gone', sessionId: dead },
		// Noise in the same dead session.
		{ display: '/context', pastedContents: '{}', timestamp: '1796000300000', project: '/Users/example/project/gone', sessionId: dead },
		// Placeholder whose payload must be recovered.
		{
			display: '[Pasted text #1 +5 lines]',
			pastedContents: "{'1': {'id': 1, 'type': 'text', 'content': '粘贴的真实内容', 'timestamp': '1'}}",
			timestamp: '1796000400000',
			project: '/Users/example/project/gone',
			sessionId: dead,
		},
	];
	writeFileSync(path.join(root, 'history.jsonl'), `${history.map((h) => JSON.stringify(h)).join('\n')}\n`, 'utf8');
	return root;
}

async function testFixture(): Promise<void> {
	console.log('\n=== 历史会话补充');
	const root = makeFixture();
	try {
		const adapter = new ClaudeCodeAdapter();
		const extras = await adapter.extraSessions(root, CTX);

		check('只补回磁盘上没有的会话', extras.length === 1, `${extras.length} 个`);
		check('会话 id 正确', extras[0]?.sessionId === 'bbbbbbbb-1111-2222-3333-444444444444');
		check('项目路径来自 history', extras[0]?.projectPath === '/Users/example/project/gone');
		check('磁盘会话未被重复收录', !extras.some((s) => s.sessionId === 'aaaaaaaa-1111-2222-3333-444444444444'));

		const texts = extras[0].prompts.map((p) => p.text);
		check('指令数正确（噪声已剔除）', texts.length === 3, `实际 ${texts.length}：${texts.join(' | ')}`);
		check('按时间排序', extras[0].prompts[0].text === '已删除会话的指令一');
		check('占位符被还原', texts.includes('粘贴的真实内容'));
		check('斜杠命令未收录', !texts.includes('/context'));

		// End to end: the recovered sessions must survive a second sync without
		// duplicating, which is what makes them safe to re-read every time.
		const settings = { ...DEFAULT_SETTINGS, enableCodex: false, enableAntigravity: false, claudeRoot: root };
		const first = await runSync(emptyIndex(), settings, [adapter]);
		const second = await runSync(first.index, settings, [adapter]);
		check('首次同步收录两个会话', Object.keys(first.index.sessions).length === 2, `${Object.keys(first.index.sessions).length} 个`);
		check('二次同步不重复', second.index.prompts.length === first.index.prompts.length, `${first.index.prompts.length} → ${second.index.prompts.length}`);
		check('补充会话未被标记失效', Object.values(second.index.sessions).every((s) => !s.orphaned));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testRealCoverage(): Promise<void> {
	console.log('\n=== 真实数据覆盖');
	const adapter = new ClaudeCodeAdapter();
	const root = adapter.defaultRoot();
	const historyFile = path.join(root, 'history.jsonl');
	if (!existsSync(historyFile)) {
		console.log('  跳过：本机没有 Claude 历史文件');
		return;
	}

	const files = await adapter.listSources(root);
	const onDisk = new Set(files.map((f) => path.basename(f).replace(/\.jsonl$/, '')));
	const extras = await adapter.extraSessions(root, CTX);
	const extraIds = new Set(extras.map((s) => s.sessionId));

	check('补充会话与磁盘会话无交集', [...extraIds].every((id) => !onDisk.has(id)), `磁盘 ${onDisk.size} / 补充 ${extraIds.size}`);

	// Every session the history mentions must be reachable through one source
	// or the other - that is the whole point. A session can legitimately be
	// absent when every entry it has is noise (a session containing only /exit
	// leaves nothing to collect), so those are checked separately rather than
	// counted as gaps.
	const bySession = new Map<string, string[]>();
	for (const line of readFileSync(historyFile, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line);
			if (typeof record.sessionId !== 'string') continue;
			const display = typeof record.display === 'string' ? record.display : '';
			const pasted = typeof record.pastedContents === 'string' ? record.pastedContents : '';
			const restored = /^\[Pasted text #\d+/i.test(display.trim()) ? parsePastedContents(pasted) : display;
			const bucket = bySession.get(record.sessionId) ?? [];
			bucket.push(restored);
			bySession.set(record.sessionId, bucket);
		} catch {
			/* ignore */
		}
	}

	const uncovered = [...bySession.keys()].filter((id) => !onDisk.has(id) && !extraIds.has(id));
	const unexplained = uncovered.filter((id) =>
		(bySession.get(id) ?? []).some((text) => text.trim() && !cleanPrompt(text, { redact: false }).dropped),
	);

	check(
		'无有效指令被遗漏',
		unexplained.length === 0,
		`未覆盖 ${uncovered.length} 个会话（其中含有效指令的 ${unexplained.length} 个）/ 共 ${bySession.size}`,
	);
	// The unexplained set must be exactly the all-noise sessions, otherwise the
	// assertion above would pass for the wrong reason.
	check('未覆盖的都是纯噪声会话', uncovered.length > 0 && unexplained.length === 0, `${uncovered.length} 个`);

	const recovered = extras.reduce((sum, s) => sum + s.prompts.length, 0);
	console.log(`  磁盘 ${onDisk.size} 会话 + 补充 ${extraIds.size} 会话 / ${recovered} 条指令`);
}

async function main(): Promise<void> {
	testPasted();
	testNoise();
	await testFixture();
	await testRealCoverage();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main();
