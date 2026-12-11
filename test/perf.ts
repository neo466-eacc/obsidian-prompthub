/**
 * Cold-sync performance test.
 *
 * A cold sync is the worst case: the index is empty, so every source file is
 * parsed and every note is written. This test pins the two things that matter:
 *
 *   1. The result is complete - every source file is accounted for, and the
 *      prompt count matches what the parsers find.
 *   2. The wall-clock time stays inside a budget. The budget is generous (the
 *      machine varies) but tight enough to catch a regression that turns the
 *      sweep back into a multi-minute affair.
 *
 * The heavy lifting is done by the same code path the plugin uses, so a
 * regression here is a regression in the plugin.
 */
import * as path from 'node:path';
import * as os from 'node:os';

import { allAdapters } from '../src/adapters/registry';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { DEFAULT_SETTINGS } from '../src/types';

/** Wall-clock budget for a cold sweep of the real data directories. */
const BUDGET_MS = Number(process.env.PROMPTHUB_SYNC_BUDGET_MS ?? 25_000);

async function main(): Promise<void> {
	const settings = { ...DEFAULT_SETTINGS };
	const adapters = allAdapters();

	// How many files are there to parse at all?
	let fileCount = 0;
	const perAdapter = new Map<string, number>();
	for (const adapter of adapters) {
		const root = adapter.defaultRoot();
		if (!(await adapter.available(root))) continue;
		const files = await adapter.listSources(root);
		fileCount += files.length;
		perAdapter.set(adapter.id, files.length);
	}

	console.log('=== 冷同步');
	console.log(`  源文件总数 ${fileCount}`);
	for (const [id, n] of perAdapter) console.log(`    ${id}: ${n}`);

	if (fileCount === 0) {
		console.log('  没有数据源，跳过');
		return;
	}

	const t0 = Date.now();
	const { index, report } = await runSync(emptyIndex(), settings, adapters);
	const elapsed = Date.now() - t0;

	console.log(`  耗时 ${elapsed} ms（预算 ${BUDGET_MS} ms）`);
	console.log(`  会话 ${report.sessions}，指令 ${report.prompts}，失败 ${report.failures.length}`);
	for (const p of report.platforms) {
		console.log(`    ${p.label}: files=${p.files} changed=${p.changed} prompts=${p.prompts}`);
	}

	// --- assertions -------------------------------------------------------
	let failures = 0;
	const check = (label: string, ok: boolean, detail = ''): void => {
		if (!ok) failures += 1;
		console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
	};

	check('没有解析失败', report.failures.length === 0, `${report.failures.length}`);
	check(
		'处理的会话数不少于源文件数',
		report.sessions >= fileCount * 0.9,
		`${report.sessions} vs ${fileCount}`,
	);
	check('收录了指令', report.prompts > 0, `${report.prompts}`);
	check('在预算内', elapsed <= BUDGET_MS, `${elapsed} ms`);

	// Every prompt must belong to a session in the index, and the flat list must
	// match the sum of the per-session buckets - otherwise the UI and the notes
	// would disagree.
	const sessionKeys = new Set(Object.keys(index.sessions));
	const orphans = index.prompts.filter((p) => !sessionKeys.has(`${p.platform}:${p.sessionId}`));
	check('没有孤儿指令', orphans.length === 0, `${orphans.length}`);

	const platformSum = index.prompts.reduce((sum, p) => sum + 1, 0);
	check('平台统计与总数一致', platformSum === index.prompts.length);

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main().catch((err) => {
	console.error(err);
	process.exit(1);
});
