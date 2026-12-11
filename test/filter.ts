/**
 * Line pre-filter tests.
 *
 * The pre-filter decides which lines are ever JSON-parsed, so a false negative
 * silently loses prompts - the exact failure this plugin must never have. These
 * tests pin the contract on synthetic files: matching is on raw bytes, lines are
 * split across chunk boundaries, and a line without a trailing newline still
 * counts.
 */
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { forEachLine } from '../src/adapters/fsx';

import { forEachLineMatching } from '../src/adapters/fsx';

let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

let dir = '';

async function write(name: string, content: string): Promise<string> {
	const file = path.join(dir, name);
	await fsp.writeFile(file, content, 'utf8');
	return file;
}

async function collect(file: string, markers: string[]): Promise<string[]> {
	const out: string[] = [];
	await forEachLineMatching(file, markers, (line) => out.push(line));
	return out;
}

async function testBasic(): Promise<void> {
	console.log('\n=== 基本过滤');
	const file = await write(
		'basic.jsonl',
		[
			'{"type":"session_meta","payload":{"id":"s1"}}',
			'{"type":"response_item","payload":{"type":"reasoning","text":"thinking"}}',
			'{"type":"response_item","payload":{"type":"message","role":"user","content":"hi"}}',
			'{"type":"event_msg","payload":{"type":"token_count"}}',
		].join('\n') + '\n',
	);

	const all = await collect(file, ['"role":"user"']);
	check('只返回含标记的行', all.length === 1, `${all.length}`);
	check('返回内容完整', all[0].includes('"content":"hi"'));

	const multi = await collect(file, ['"type":"session_meta"', '"role":"user"']);
	check('多个标记取并集', multi.length === 2, `${multi.length}`);
	check('保持文件顺序', multi[0].includes('session_meta') && multi[1].includes('"hi"'));

	const none = await collect(file, ['"type":"nope"']);
	check('无命中返回空', none.length === 0);
}

async function testEdgeCases(): Promise<void> {
	console.log('\n=== 边界');
	const noTrailing = await write(
		'no-trailing.jsonl',
		'{"type":"a"}\n{"role":"user","content":"last"}',
	);
	const rows = await collect(noTrailing, ['"role":"user"']);
	check('无尾换行的最后一行也算', rows.length === 1 && rows[0].includes('last'));

	const empty = await write('empty.jsonl', '');
	check('空文件不报错', (await collect(empty, ['"role":"user"'])).length === 0);

	const blanks = await write('blanks.jsonl', '\n\n{"role":"user"}\n\n');
	check('空行被跳过', (await collect(blanks, ['"role":"user"'])).length === 1);

	// A marker split across two chunks must still be found: the reader carries
	// the unfinished tail forward, so this exercises the carry path.
	const longLine = 'x'.repeat(5 * 1024 * 1024);
	const split = await write('split.jsonl', `{"pad":"${longLine}"}\n{"role":"user"}\n`);
	const splitRows = await collect(split, ['"role":"user"']);
	check('超长行之后的匹配不丢', splitRows.length === 1, `${splitRows.length}`);

	// The marker itself straddling the 4 MB read boundary.
	const pad = 'y'.repeat(4 * 1024 * 1024 - 10);
	const straddle = await write('straddle.jsonl', `{"pad":"${pad}","role":"user"}\n`);
	check('标记跨块仍能命中', (await collect(straddle, ['"role":"user"'])).length === 1);

	const utf8 = await write('utf8.jsonl', `{"role":"user","content":"中文提示词 ✓"}\n`);
	const decoded = await collect(utf8, ['"role":"user"']);
	check('UTF-8 正确解码', decoded[0].includes('中文提示词 ✓'));
}

async function testWhitespace(): Promise<void> {
	console.log('\n=== JSON 空白兼容');
	const source = [
		'{"role": "user", "text": "中文"}',
		'{"role" \t: \t"user", "text": "制表符"}',
		'{"role":"assistant", "text":"user"}',
		'{"role": "user"}',
	].join('\r\n');
	const file = await write('whitespace.jsonl', source);
	const filtered = await collect(file, ['"role":"user"']);
	const full: string[] = [];
	await forEachLine(file, (line) => { if (JSON.parse(line).role === 'user') full.push(line); });
	assert.deepEqual(filtered.map((line) => JSON.parse(line)), full.map((line) => JSON.parse(line)));
	check('空格、制表符、CRLF、无尾换行与全量解析一致', true);
	const huge = await write('huge.jsonl', 'x'.repeat(9 * 1024 * 1024));
	await assert.rejects(collect(huge, ['"role":"user"']), /单行/);
	check('超限行明确报错而非静默截断', true);
}

async function testZstd(): Promise<void> {
	console.log('\n=== zstd 压缩文件');
	// A real .zst needs a real compressor. Build one from fzstd's own fixture
	// path: write plain text, compress with the system tool when present.
	const plain = [
		'{"type":"session_meta","payload":{"id":"z1"}}',
		'{"type":"response_item","payload":{"type":"message","role":"user","content":"压缩里的指令"}}',
		'{"type":"event_msg","payload":{"type":"token_count"}}',
	].join('\n') + '\n';
	const src = await write('zsrc.jsonl', plain);
	const zst = `${src}.zst`;

	let compressed = false;
	try {
		const { execFileSync } = await import('node:child_process');
		execFileSync('zstd', ['-q', '-f', src, '-o', zst]);
		compressed = true;
	} catch {
		console.log('  系统无 zstd，使用标准 raw-block 帧验证解压路径');
	}
	// A valid Zstandard frame with a raw block: deterministic, no compressor needed.
	const body = Buffer.from(plain);
	const header = Buffer.alloc(12);
	header.set([0x28, 0xb5, 0x2f, 0xfd, 0xa0]);
	header.writeUInt32LE(body.length, 5);
	header.writeUIntLE((body.length << 3) | 1, 9, 3);
	const fallback = `${src}.raw.zst`;
	await fsp.writeFile(fallback, Buffer.concat([header, body]));
	for (const file of compressed ? [zst, fallback] : [fallback]) {
		const rows = await collect(file, ['"role":"user"', '"type":"session_meta"']);
		check('压缩文件过滤结果与明文一致', rows.length === 2, `${rows.length}`);
		check('压缩文件内容正确', rows.some((r) => r.includes('压缩里的指令')));
	}
}

async function testLineLimit(): Promise<void> {
	const oversized = Buffer.from(JSON.stringify({ role: 'user', text: 'x'.repeat(8 * 1024 * 1024) }) + '\n');
	const file = path.join(dir, 'oversized.jsonl'); await fsp.writeFile(file, oversized);
	const header = Buffer.alloc(9); header.set([0x28, 0xb5, 0x2f, 0xfd, 0xa0]); header.writeUInt32LE(oversized.length, 5);
	const blocks = [header];
	for (let start = 0; start < oversized.length; start += 128 * 1024) {
		const body = oversized.subarray(start, Math.min(start + 128 * 1024, oversized.length));
		const prefix = Buffer.alloc(3); prefix.writeUIntLE((body.length << 3) | (start + body.length === oversized.length ? 1 : 0), 0, 3);
		blocks.push(prefix, body);
	}
	const archive = file + '.zst'; await fsp.writeFile(archive, Buffer.concat(blocks));
	for (const source of [file, archive]) {
		await assert.rejects(forEachLineMatching(source, ['"role":"user"'], () => { throw new Error('oversized callback must not run'); }), /单行/);
		await assert.rejects(forEachLine(source, () => { throw new Error('oversized callback must not run'); }), /单行/);
	}
	const noNewline = await write('oversized-tail.jsonl', oversized.subarray(0, -1).toString());
	await assert.rejects(forEachLine(noNewline, () => {}), /单行/);
	check('明文和压缩路径在完整行及未完成尾行均执行相同大小限制', true);
}

async function main(): Promise<void> {
	dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'prompthub-filter-'));
	await testBasic();
	await testEdgeCases();
	await testWhitespace();
	await testZstd();
	await testLineLimit();

	await fsp.rm(dir, { recursive: true, force: true });

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main().catch((err) => { console.error(err); process.exitCode = 1; });
