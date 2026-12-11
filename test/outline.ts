/**
 * Outline fallback parser (v0.7.1).
 *
 * The rail reads headings from metadataCache, but that cache is populated
 * asynchronously and can be empty for a note that was only just opened - which
 * looked like "the outline only works in the PromptHub folder". The fallback
 * parses the buffer directly, so every note works regardless of cache state.
 *
 * The invariant that matters: a `##` inside a prompt's code block is prompt
 * text, not a heading. PromptHub notes are full of those.
 *
 * Build: npm run test:outline
 */
import { parseHeadingsFromText, sampleEvenly } from '../src/core/heading-parse';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function testBasic(): void {
	console.log('\n=== 基本解析');
	const rows = parseHeadingsFromText('# 一级\n\n正文\n\n## 二级\n\n### 三级\n');
	check('数量', rows.length === 3, `${rows.length}`);
	check('层级正确', rows.map((r) => r.level).join(',') === '1,2,3');
	check('文本正确', rows[1].text === '二级');
	check('行号正确', rows[1].line === 4, `${rows[1].line}`);
	check('空文本', parseHeadingsFromText('').length === 0);
	check('无标题文本', parseHeadingsFromText('只有正文\n第二行').length === 0);
}

function testFence(): void {
	console.log('\n=== 代码块内的井号不算标题');
	const text = [
		'## 真标题',
		'```text',
		'## 这是指令正文里的井号',
		'# 也不是标题',
		'```',
		'## 另一个真标题',
	].join('\n');
	const rows = parseHeadingsFromText(text);
	check('只认代码块外的标题', rows.length === 2, `${rows.length}`);
	check('第一行是代码块前的', rows[0].text === '真标题');
	check('第二行是代码块后的', rows[1].text === '另一个真标题');

	const tildes = ['## A', '~~~', '## B', '~~~', '## C'].join('\n');
	check('~~~ 同样跳过', parseHeadingsFromText(tildes).length === 2);
}

function testEdgeCases(): void {
	console.log('\n=== 边界');
	check('无空格不算标题', parseHeadingsFromText('#标题').length === 0);
	check('行尾闭合标记被剥离', parseHeadingsFromText('## 标题 ##')[0]?.text === '标题');
	check('七级不算', parseHeadingsFromText('####### 太深').length === 0);
	check('缩进标题可识别', parseHeadingsFromText('  ## 缩进')[0]?.text === '缩进');
	check('无结尾换行', parseHeadingsFromText('## 最后一行').length === 1);
}

function testRealisticNote(): void {
	console.log('\n=== 模拟 PromptHub 笔记');
	const note = [
		'---',
		'prompthub: true',
		'platform: codex',
		'---',
		'',
		'# sample 项目会话',
		'',
		'> [!info] 由 PromptHub 自动生成',
		'',
		'## 1. 帮我重构 sync.ts 的游标逻辑',
		'',
		'```text',
		'帮我重构 sync.ts 的游标逻辑',
		'## 这是指令里的第二行',
		'```',
		'',
		'## 2. 参考 sampleengine 中的计算流程',
		'',
		'```text',
		'参考 sampleengine 中的计算流程',
		'```',
	].join('\n');

	const rows = parseHeadingsFromText(note);
	check('识别 3 个标题', rows.length === 3, `${rows.length}`);
	check('标题文本不含井号', rows.every((r) => !r.text.startsWith('#')));
	check('指令正文未被误判', !rows.some((r) => r.text.includes('第二行')));
	check('编号保留', rows[1].text.startsWith('1. '), rows[1].text);
}

function testSampling(): void {
	console.log('\n=== 刻度取样');
	const items = Array.from({ length: 425 }, (_, i) => i);

	check('少于上限时原样返回', sampleEvenly(items.slice(0, 10), 15).length === 10);
	check('超过上限时截到上限', sampleEvenly(items, 15).length === 15);
	check('保留首项', sampleEvenly(items, 15)[0] === 0);
	check('保留末项', sampleEvenly(items, 15)[14] === 424);
	check('分布递增', sampleEvenly(items, 15).every((v, i, a) => i === 0 || v > a[i - 1]));
	check('上限为 1 时只取首个', sampleEvenly(items, 1).length === 1 && sampleEvenly(items, 1)[0] === 0);
	check('空数组安全', sampleEvenly([], 15).length === 0);
	check('上限为 0 安全', sampleEvenly(items, 0).length === 0);
}

function main(): void {
	testBasic();
	testFence();
	testEdgeCases();
	testRealisticNote();
	testSampling();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

main();
