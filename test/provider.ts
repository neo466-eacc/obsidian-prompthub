/**
 * Provider attribution (v0.5.0).
 *
 * The invariant under test: a prompt is still attributed to the relay it was
 * sent through after cc-switch swaps providers. Codex records this natively;
 * Claude Code only leaks it in API error bodies, so those values must be marked
 * as inferred rather than presented as fact.
 *
 * Build: npm run test:provider
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { AntigravityAdapter } from '../src/adapters/antigravity';
import { ClaudeCodeAdapter, sniffRelayHost } from '../src/adapters/claude';
import { CodexAdapter } from '../src/adapters/codex';
import { IndexStore } from '../src/core/store';
import { INDEX_VERSION, parseProviderAliases, providerLabel } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function testAliases(): void {
	console.log('\n=== 供应商别名');
	const map = parseProviderAliases('custom=Example Gateway\nexample_ai = Example AI\n\n# 注释\n坏行');
	check('解析 key=name', map['custom'] === 'Example Gateway');
	check('容忍空格', map['example_ai'] === 'Example AI');
	check('跳过注释与坏行', Object.keys(map).length === 2, `keys=${Object.keys(map).length}`);
	check('别名命中', providerLabel('custom', map) === 'Example Gateway');
	check('大小写不敏感', providerLabel('CUSTOM', map) === 'Example Gateway');
	check('未配置时回落原值', providerLabel('codex_1', map) === 'codex_1');
	check('空配置不报错', providerLabel('x', parseProviderAliases('')) === 'x');
}

function testSniff(): void {
	console.log('\n=== Claude 中转站嗅探');
	const real =
		'{"error":{"code":502,"message":"origin","ray_id":"0000000000000001","timestamp":"2026-11-20T15:26:27Z","zone":"relay.example.invalid","cloudflare_error":true}}';
	check('从报错体取出域名', sniffRelayHost(real) === 'relay.example.invalid');
	check('无 ray_id 不命中', sniffRelayHost('{"zone":"example.com"}') === '');
	check('普通文本不命中', sniffRelayHost('我在配置 zone 参数') === '');
	check('空行安全', sniffRelayHost('') === '');
}

function writeJsonl(file: string, rows: unknown[]): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

async function testCodex(): Promise<void> {
	console.log('\n=== Codex 供应商（合成）');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-prov-codex-'));
	try {
		const dir = path.join(root, 'sessions', '2026', '12', '09');
		const file = path.join(dir, 'rollout-2026-12-09T10-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl');
		writeJsonl(file, [
			{
				timestamp: '2026-12-09T02:00:00Z',
				type: 'session_meta',
				payload: {
					id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
					cwd: '/Users/example/project/demo',
					model_provider: 'example_ai',
					timestamp: '2026-12-09T02:00:00Z',
				},
			},
			{
				timestamp: '2026-12-09T02:00:01Z',
				type: 'turn_context',
				payload: { model: 'gpt-5.5' },
			},
			{
				timestamp: '2026-12-09T02:00:02Z',
				type: 'event_msg',
				payload: { type: 'user_message', message: '帮我看下这个报错' },
			},
		]);

		const parsed = await new CodexAdapter().parse(file, { clean: { redact: true }, maxFileMb: 1024 });
		check('解析成功', !!parsed);
		check('provider 来自 session_meta', parsed?.provider === 'example_ai', String(parsed?.provider));
		check('provider 标记为 native', parsed?.providerSource === 'native');
		check('model 来自 turn_context', parsed?.model === 'gpt-5.5', String(parsed?.model));
		check('指令仍被收录', parsed?.prompts.length === 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testClaude(): Promise<void> {
	console.log('\n=== Claude Code（合成）');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-prov-claude-'));
	try {
		const dir = path.join(root, 'projects', '-Users-example-project-demo');
		const file = path.join(dir, '11111111-2222-3333-4444-555555555555.jsonl');
		writeJsonl(file, [
			{
				type: 'user',
				sessionId: '11111111-2222-3333-4444-555555555555',
				cwd: '/Users/example/project/demo',
				timestamp: '2026-12-09T03:00:00Z',
				origin: { kind: 'human' },
				message: { role: 'user', content: '继续' },
			},
			{
				type: 'system',
				timestamp: '2026-12-09T03:00:01Z',
				content:
					'API error: {"error":{"ray_id":"0000000000000002","zone":"relay.example.invalid","cloudflare_error":true}}',
			},
			{
				type: 'assistant',
				timestamp: '2026-12-09T03:00:02Z',
				message: { role: 'assistant', model: '<synthetic>', content: '被中断' },
			},
			{
				type: 'assistant',
				timestamp: '2026-12-09T03:00:03Z',
				message: { role: 'assistant', model: 'claude-opus-4-8', content: '好的' },
			},
		]);

		const parsed = await new ClaudeCodeAdapter().parse(file, { clean: { redact: true }, maxFileMb: 1024 });
		check('provider 从报错体推断', parsed?.provider === 'relay.example.invalid', String(parsed?.provider));
		check('provider 标记为 inferred', parsed?.providerSource === 'inferred');
		check('跳过 <synthetic> 取真实模型', parsed?.model === 'claude-opus-4-8', String(parsed?.model));
		check('指令仍被收录', parsed?.prompts.length === 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testAntigravity(): Promise<void> {
	console.log('\n=== Antigravity（合成）');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-prov-agy-'));
	try {
		const logs = path.join(root, 'brain', '99999999-8888-7777-6666-555555555555', '.system_generated', 'logs');
		writeJsonl(path.join(logs, 'transcript.jsonl'), [
			{
				step_index: 0,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				created_at: '2026-12-09T04:00:00Z',
				content: '<USER_REQUEST>\n看看这个\n</USER_REQUEST>',
			},
			{
				step_index: 1,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				created_at: '2026-12-09T04:00:05Z',
				model: 'gemini-4-hydrogen-high',
				content: '回答',
			},
		]);

		const adapter = new AntigravityAdapter();
		const files = await adapter.listSources(root);
		const parsed = await adapter.parse(files[0], { clean: { redact: true }, maxFileMb: 1024 });
		check('model 从模型步骤读取', parsed?.model === 'gemini-4-hydrogen-high', String(parsed?.model));
		check('Antigravity 不伪造 provider', parsed?.provider === undefined);
		check('指令仍被收录', parsed?.prompts.length === 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testRealData(): Promise<void> {
	console.log('\n=== 真实数据');
	for (const adapter of [new CodexAdapter(), new ClaudeCodeAdapter(), new AntigravityAdapter()]) {
		const root = adapter.defaultRoot();
		if (!(await adapter.available(root))) {
			console.log(`  跳过 ${adapter.label}：未安装`);
			continue;
		}
		const files = await adapter.listSources(root);
		let withProvider = 0;
		let withModel = 0;
		let total = 0;
		const providers = new Set<string>();
		for (const file of files.slice(0, 300)) {
			const parsed = await adapter.parse(file, { clean: { redact: true }, maxFileMb: 1024 });
			if (!parsed || parsed.prompts.length === 0) continue;
			total += 1;
			if (parsed.provider) {
				withProvider += 1;
				providers.add(parsed.provider);
			}
			if (parsed.model) withModel += 1;
		}
		console.log(
			`  ${adapter.label}: ${total} 会话，provider ${withProvider}，model ${withModel}，供应商 ${[...providers].slice(0, 6).join(', ') || '—'}`,
		);
		check(`${adapter.label} 至少一个会话有模型`, withModel > 0 || total === 0, `${withModel}/${total}`);
	}
}

async function testUpgrade(): Promise<void> {
	console.log('\n=== 索引升级（v1 → v2）');
	const dir = mkdtempSync(path.join(os.tmpdir(), 'prompthub-prov-store-'));
	try {
		const legacy = {
			version: 1,
			generatedAt: 1,
			sessions: {
				'codex:old-1': {
					id: 'codex:old-1',
					platform: 'codex',
					sessionId: 'old-1',
					title: '老会话',
					projectPath: '/p',
					projectName: 'p',
					startedAt: 1,
					endedAt: 2,
					promptCount: 1,
					sourceFile: '/gone/rollout-old.jsonl',
					orphaned: true,
					updatedAt: 3,
				},
			},
			prompts: [
				{
					id: 'x',
					platform: 'codex',
					sessionId: 'old-1',
					projectPath: '/p',
					projectName: 'p',
					text: '老指令',
					createdAt: 1,
					seq: 1,
					short: false,
				},
			],
			cursors: { '/gone/rollout-old.jsonl': { size: 10, mtimeMs: 5, offset: 10 } },
			mirror: { 'codex:old-1': 'PromptHub/Codex/p/old.md' },
		};
		writeFileSync(path.join(dir, 'index.json'), JSON.stringify(legacy), 'utf8');

		const loaded = await new IndexStore(dir).load();
		check('版本被提升', loaded.version === INDEX_VERSION, String(loaded.version));
		check('游标被清空（触发全量重扫）', Object.keys(loaded.cursors).length === 0);
		check('会话未丢失', !!loaded.sessions['codex:old-1']);
		check('失效标记保留', loaded.sessions['codex:old-1'].orphaned === true);
		check('指令未丢失', loaded.prompts.length === 1);
		check('笔记映射保留', loaded.mirror['codex:old-1'] === 'PromptHub/Codex/p/old.md');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	testAliases();
	testSniff();
	await testCodex();
	await testClaude();
	await testAntigravity();
	await testUpgrade();
	await testRealData();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main();
