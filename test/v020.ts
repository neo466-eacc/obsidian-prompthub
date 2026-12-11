/**
 * v0.2.0 behaviour checks:
 *   1. watcher coalesces a burst of appends into one flush
 *   2. watcher stays silent when nothing happens
 *   3. orphaned cursors (source file gone) are pruned by sync
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { SourceWatcher } from '../src/core/watcher';
import { runSync } from '../src/core/sync';
import { allAdapters } from '../src/adapters/registry';
import { DEFAULT_SETTINGS } from '../src/types';
import type { IndexData } from '../src/types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

async function testDebounce(): Promise<void> {
	console.log('\n=== 监听器去抖');
	const dir = path.join(os.tmpdir(), `ph-watch-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'session.jsonl');
	writeFileSync(file, '');

	let flushes = 0;
	const watcher = new SourceWatcher([dir], () => {
		flushes += 1;
	}, 400, 3000);

	const t0 = Date.now();
	watcher.start();
	await sleep(150);

	// 12 rapid appends, like tool calls inside one turn
	for (let i = 0; i < 12; i += 1) {
		appendFileSync(file, `{"i":${i}}\n`);
		await sleep(40);
	}
	const burstEnd = Date.now() - t0;
	console.log(`  连续写入 12 次，耗时 ${burstEnd} ms`);

	await sleep(900);
	check('一批写入只触发 1 次 flush', flushes === 1, `实际 ${flushes} 次`);

	const before = flushes;
	await sleep(1200);
	check('空闲时不触发 flush', flushes === before, `新增 ${flushes - before} 次`);

	// a single isolated write should still flush
	appendFileSync(file, '{"late":true}\n');
	await sleep(900);
	check('后续单次写入仍能触发', flushes === before + 1, `实际新增 ${flushes - before}`);

	watcher.close();
	await sleep(200);
	const afterClose = flushes;
	appendFileSync(file, '{"closed":true}\n');
	await sleep(700);
	check('close 后不再触发', flushes === afterClose, `新增 ${flushes - afterClose}`);

	rmSync(dir, { recursive: true, force: true });
}

async function testCursorPrune(): Promise<void> {
	console.log('\n=== 游标清理');
	const indexPath = process.env.PROMPTHUB_TEST_INDEX ?? '';
	if (!existsSync(indexPath)) {
		console.log('  跳过：找不到真实索引');
		return;
	}

	const index: IndexData = JSON.parse(readFileSync(indexPath, 'utf8'));
	const ghostA = '/Users/example/.codex/sessions/2020/01/01/rollout-ghost.jsonl';
	const ghostB = path.join(os.tmpdir(), 'ph-ghost-existing.jsonl');
	writeFileSync(ghostB, '{}');

	index.cursors[ghostA] = { size: 100, mtimeMs: 1, offset: 100 };
	index.cursors[ghostB] = { size: 2, mtimeMs: 1, offset: 2 };
	const baseline = Object.keys(index.cursors).length;

	const { index: next } = await runSync(index, { ...DEFAULT_SETTINGS }, allAdapters());
	const after = Object.keys(next.cursors).length;

	check('不存在的文件游标被清理', !(ghostA in next.cursors));
	check('仍存在的文件游标被保留', ghostB in next.cursors);
	console.log(`  游标数 ${baseline} → ${after}`);

	rmSync(ghostB, { force: true });
}

async function main() {
	await testDebounce();
	await testCursorPrune();
	console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
	if (failures > 0) process.exit(1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
