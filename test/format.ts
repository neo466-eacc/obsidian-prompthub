/**
 * Note format (v0.3.0).
 *
 * The invariant under test: Obsidian's outline shows instructions, not
 * timestamps. A heading must read as the prompt itself, while the exact prompt
 * text is still preserved verbatim inside a fence - the heading is a label,
 * the fence is the asset.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { promptHeading } from '../src/core/clean';
import { parseTimestamp } from '../src/adapters/fsx';
import { writeMirror } from '../src/core/markdown';
import { emptyIndex } from '../src/core/store';
import { DEFAULT_SETTINGS } from '../src/types';
import type { PromptRecord } from '../src/types';
import { load as loadYaml } from 'js-yaml';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

class MockAdapter {
	constructor(private readonly base: string) {}
	private abs(p: string) {
		return path.join(this.base, p);
	}
	async exists(p: string) {
		return existsSync(this.abs(p));
	}
	async read(p: string) {
		return readFileSync(this.abs(p), 'utf8');
	}
	async write(p: string, data: string) {
		const target = this.abs(p);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, data, 'utf8');
	}
	async mkdir(p: string) {
		mkdirSync(this.abs(p), { recursive: true });
	}
	async remove(p: string) {
		rmSync(this.abs(p));
	}
}

/** Headings Obsidian would actually render: everything outside code fences. */
function headings(markdown: string): string[] {
	const out: string[] = [];
	let fence: string | null = null;
	for (const line of markdown.split('\n')) {
		const open = line.match(/^(`{3,}|~{3,})/);
		if (open) {
			if (!fence) {
				fence = open[1];
				continue;
			}
			if (line.trim() === fence) {
				fence = null;
				continue;
			}
		}
		if (fence) continue;
		const heading = line.match(/^(#{1,6})\s+(.*)$/);
		if (heading) out.push(`${heading[1]} ${heading[2]}`);
	}
	return out;
}

function testHeading(): void {
	console.log('\n=== 标题提取');

	const cases: Array<[string, string, string]> = [
		['plain', '帮我重构 sync.ts 的游标逻辑', '帮我重构 sync.ts 的游标逻辑'],
		['atx heading', '## 分析需求\n后面是正文', '分析需求'],
		['inline code', '把 `api_key` 换成环境变量', '把 api_key 换成环境变量'],
		['link', '看 [这个链接](https://example.com) 再决定', '看 这个链接 再决定'],
		['wikilink', '参考 [[双链|别名]] 的写法', '参考 别名 的写法'],
		['bold', '**加粗** 的内容', '加粗 的内容'],
		['bullet', '- 第一项\n- 第二项', '第一项'],
		['quote', '> 引用开头\n> 第二行', '引用开头'],
		['ordered', '1. 第一步\n2. 第二步', '第一步'],
		['fence first', '```ts\nconst a = 1\n```', 'const a = 1'],
		['empty', '\n\n   \n', ''],
		['trailing hash', '修复 bug ##', '修复 bug'],
	];

	for (const [label, input, expected] of cases) {
		const actual = promptHeading(input);
		check(label, actual === expected, `${JSON.stringify(actual)}`);
	}

	// Arithmetic and identifiers must survive: only word-boundary italics go.
	const keep = '2*3*4 和 api_key_name 都别动';
	check('保留 * 与下划线', promptHeading(keep) === keep, JSON.stringify(promptHeading(keep)));

	const long = promptHeading('一'.repeat(120));
	check('超长截断', long.endsWith('…') && long.length === 61, `len=${long.length}`);

	// A heading must never smuggle block syntax back into the document.
	check('不含标题符号', !promptHeading('#### 四级标题').includes('#'));
}

function makePrompt(seq: number, text: string, createdAt: number): PromptRecord {
	return {
		id: `p${seq}`,
		platform: 'codex',
		sessionId: 'fmt-1',
		projectPath: '/tmp/fmt',
		projectName: 'fmt',
		text,
		createdAt,
		seq,
		short: text.length < DEFAULT_SETTINGS.minPromptChars,
	};
}

async function testNoteFormat(): Promise<void> {
	console.log('\n=== 笔记结构');

	const vault = path.join(os.tmpdir(), `ph-format-${Date.now()}`);
	mkdirSync(vault, { recursive: true });
	const adapter = new MockAdapter(vault);

	const index = emptyIndex();
	const key = 'codex:fmt-1';
	const startedAt = Date.parse('2026-12-09T05:45:00.000Z');
	index.sessions[key] = {
		id: key,
		platform: 'codex',
		sessionId: 'fmt-1',
		title: '帮我重构 sync.ts 的游标逻辑',
		projectPath: '/tmp/fmt',
		projectName: 'fmt',
		startedAt,
		endedAt: startedAt + 600_000,
		promptCount: 3,
		sourceFile: '/tmp/fmt/rollout.jsonl',
		updatedAt: Date.now(),
	};

	const bodyWithHeading = '## 这不是标题\n```ts\nconst a = 1\n```';
	index.prompts.push(
		makePrompt(1, '帮我重构 sync.ts 的游标逻辑\n第二行细节', startedAt),
		makePrompt(2, bodyWithHeading, startedAt + 60_000),
		makePrompt(3, '继续', startedAt + 120_000),
	);

	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	const notePath = index.mirror[key];
	const content = await adapter.read(notePath);
	const found = headings(content);

	// The note title lives in the filename (Obsidian renders it as the inline
	// title); an H1 carrying the same text as `## 1.` right below it was the
	// third copy of one sentence.
	check('正文没有一级标题', !found.some((h) => h.startsWith('# ')), found.find((h) => h.startsWith('# ')) ?? '');
	check('H2 是第一条指令', found[0] === '## 1. 帮我重构 sync.ts 的游标逻辑', found[0]);
	check('H2 是第二条指令', found[1] === '## 2. 这不是标题', found[1]);
	check('H2 是第三条指令', found[2] === '## 3. 继续', found[2]);
	check('标题总数正确', found.length === 3, `count=${found.length}`);
	check('文件名仍带会话标题', notePath.includes('帮我重构 sync.ts 的游标逻辑'), notePath.split('/').pop());

	// The old format put the timestamp in the heading - that is the bug.
	const timeHeading = found.some((h) => /^#{2}\s+\d+\.\s+\d{4}-\d{2}-\d{2}/.test(h));
	check('标题里没有时间戳', !timeHeading);
	check('时间仍然保留在正文', /\*2026-\d{2}-\d{2} \d{2}:\d{2}\*/.test(content));

	// Fidelity: the exact prompt text must survive, including its own headings.
	check('多行正文完整', content.includes('第二行细节'));
	check('代码块完整', content.includes('const a = 1'));
	check('正文内的标题未逃逸', content.includes('```ts\n## 这不是标题') || content.includes('## 这不是标题\n```ts'));

	// Fences longer than twelve characters must remain literal asset text.
	for (const length of [12, 13, 128]) {
		const raw = `example\n${'`'.repeat(length)}\n## injected heading\n![image](https://example.invalid/image)\n${'`'.repeat(length)}\nend`;
		index.prompts = [makePrompt(1, raw, startedAt)];
		await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
		const rendered = await adapter.read(notePath);
		check(`长围栏 ${length} 保持原文`, rendered.includes(`${'`'.repeat(length + 1)}text\n${raw}\n${'`'.repeat(length + 1)}`));
		check(`长围栏 ${length} 不允许正文标题逃逸`, headings(rendered).length === 1);
	}
	index.prompts = [makePrompt(1, '帮我重构 sync.ts 的游标逻辑\n第二行细节', startedAt), makePrompt(2, bodyWithHeading, startedAt + 60_000), makePrompt(3, '继续', startedAt + 120_000)];
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });

	const session = index.sessions[key]; const original = { ...session };
	const malicious = 'id\n---\n![audit](https://example.invalid/meta.png)\n`[[embed]]`\u0085\u2028\u2029';
	Object.assign(session, { sessionId: malicious, projectName: malicious, projectPath: malicious,
		provider: '![audit](https://example.invalid/provider.png)', model: malicious, sourceFile: malicious });
	const aliased = '![alias](https://example.invalid/alias.png) ` code';
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub', providerAliases: `${session.provider}=${aliased}` });
	const escaped = await adapter.read(index.mirror[key]);
	const split = escaped.split('\n---\n');
	check('元数据不产生额外 frontmatter 分隔符', split.length === 2);
	const frontmatter = loadYaml(split[0].slice(4)) as Record<string, string>;
	check('YAML 元数据原样往返，换行和控制字符安全编码', frontmatter.session_id === malicious && frontmatter.model === malicious && frontmatter.project_path === malicious);
	const prose = split[1].split('\n').filter((line) => line.startsWith('> ')).join('\n');
	// Strip matching inline-code runs, then inspect the remaining rendered prose.
	const outsideCode = prose.replace(/(`+)([\s\S]*?)\1(?!`)/g, '');
	check('元数据和供应商别名均不能激活图片或双链', !outsideCode.includes('![') && !outsideCode.includes('[['));
	check('元数据不注入正文标题', headings(escaped).length === 3);
	delete session.provider; delete session.model;
	Object.assign(session, original);
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });

	const originalStart = index.sessions[key].startedAt;
	index.sessions[key].startedAt = 1e99; index.sessions[key].orphanedAt = -1e99;
	const invalid = await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	check('异常日期安全降级，不中断镜像', invalid.errors.length === 0 && invalid.written === 1);
	check('超出日期范围的时间戳被拒绝', parseTimestamp(1e99) === 0 && parseTimestamp(-1e99) === 0);
	index.sessions[key].startedAt = originalStart; delete index.sessions[key].orphanedAt;
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	const before = content;
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	const after = await adapter.read(notePath);
	check('二次渲染幂等', before === after);

	rmSync(vault, { recursive: true, force: true });
}

async function main() {
	testHeading();
	await testNoteFormat();
	console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
	if (failures > 0) process.exit(1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
