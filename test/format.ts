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

	check('默认保留完整长标题，由视图按宽度省略', promptHeading('一'.repeat(120)) === '一'.repeat(120));
	const mixed = '中文 English mixed title 😀 '.repeat(12);
	check('中英文混排标题不再按固定字数截断', promptHeading(mixed) === mixed.trim());
	const long = promptHeading('一'.repeat(120), 24);
	check('超长截断到 24 字', long.endsWith('…') && long.length === 25, `len=${long.length}`);
	check('恰好 24 字不加省略号', promptHeading('一'.repeat(24)) === '一'.repeat(24));
	check('显式截断不破坏 emoji', promptHeading(`${'一'.repeat(23)}😀后续`, 24) === `${'一'.repeat(23)}😀…`);
	check('24 个 emoji 不提前截断', promptHeading('😀'.repeat(24)) === '😀'.repeat(24));

	// A heading must never smuggle block syntax back into the document.
	check('不含标题符号', !promptHeading('#### 四级标题').includes('#'));

	// Long absolute paths are collapsed to their basename in the heading only.
	const posixPath = '阅读 /workspace/project/docs/REFERENCE_PLAN.md，了解后续工作内容。';
	check('标题里长路径收敛为文件名', promptHeading(posixPath, 60) === '阅读 REFERENCE_PLAN.md，了解后续工作内容。', promptHeading(posixPath, 60));
	check('长路径收敛后默认保留完整标签', promptHeading(posixPath) === '阅读 REFERENCE_PLAN.md，了解后续工作内容。');
	const winPath = '参考 /Users/example，生成到“F:\\opt\\REFERENCE_REVIEW”目录下';
	check('标题里 Windows 路径收敛', promptHeading(winPath, 60) === '参考 /Users/example，生成到“REFERENCE_REVIEW”目录下', promptHeading(winPath, 60));
	check('短路径与相对路径不动', promptHeading('看 /tmp 和 src/core/markdown.ts', 60) === '看 /tmp 和 src/core/markdown.ts');
	check('方括号内的绝对路径也可收敛', promptHeading('参考 [/tmp/project/docs/specification.md]', 60) === '参考 [specification.md]');
	check('URL 不被当作路径', promptHeading('打开 https://example.com/a/b/c 看看', 60) === '打开 https://example.com/a/b/c 看看');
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
	const properties = loadYaml(content.split('\n---\n')[0].slice(4)) as Record<string, unknown>;
	check('生成笔记通过专用 cssclasses 限定单行样式', JSON.stringify(properties.cssclasses) === '["prompthub-note"]');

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

	// Layout: heading (short label), italic date, same-text code fence.
	const section1 = content.split('## 2.')[0];
	check('指令包在代码块里', section1.includes('```text\n帮我重构 sync.ts 的游标逻辑\n第二行细节\n```'), section1);
	check('短指令也保留同文代码块', content.includes('```text\n继续\n```'));
	check('日期紧跟标题', /\*2026-\d{2}-\d{2} \d{2}:\d{2}\*\n\n```/.test(content));
	const date = new Date(startedAt);
	const localDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
	check('标题、斜体日期、同文代码块严格按顺序排列', content.includes(`## 1. 帮我重构 sync.ts 的游标逻辑\n\n*${localDate}*\n\n\`\`\`\`text\n${index.prompts[0].text}\n\`\`\`\`\n`));

	// Existing tracked notes upgrade in place without changing source prompts.
	const originalPrompts = JSON.stringify(index.prompts);
	await adapter.write(notePath, '## 1. 旧格式\n\n```text\n旧正文\n```\n\n*旧日期*\n');
	const upgraded = await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	check('已有笔记原位更新为新版排版', upgraded.written === 1 && index.mirror[key] === notePath && await adapter.read(notePath) === content);
	check('重新排版不改变索引中的原始提示词', JSON.stringify(index.prompts) === originalPrompts);
	const longPrompt = '请 review this implementation 并保留中文 English 和 emoji 😀 的完整标题，不再按二十四字截断';
	index.prompts = [makePrompt(1, longPrompt, startedAt)];
	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	const fullHeading = await adapter.read(notePath);
	check('Markdown 中保留完整长标题及同文代码块', headings(fullHeading)[0] === `## 1. ${longPrompt}` && fullHeading.includes(`\`\`\`text\n${longPrompt}\n\`\`\``));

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
