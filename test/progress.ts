/**
 * Progress + first-screen (v0.6.0).
 *
 * Two invariants:
 *   1. The bar has an honest denominator - it must know the total before it
 *      starts, and it must only move forward.
 *   2. Batching is a display optimisation, never a correctness one: splitting
 *      the parse must produce exactly the same index as doing it in one go.
 *
 * Build: npm run test:progress
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CodexAdapter } from '../src/adapters/codex';
import { emptyIndex } from '../src/core/store';
import { runSync, type SyncProgress } from '../src/core/sync';
import { DEFAULT_SETTINGS } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

/** A Codex-shaped install with `count` rollouts, one prompt each. */
function makeFixture(count: number): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-prog-'));
	for (let i = 0; i < count; i += 1) {
		const id = `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
		const day = String(10 + (i % 10)).padStart(2, '0');
		const dir = path.join(root, 'sessions', '2026', '12', day);
		mkdirSync(dir, { recursive: true });
		const rows = [
			{
				timestamp: '2026-12-09T02:00:00Z',
				type: 'session_meta',
				payload: { id, cwd: '/Users/example/project/demo', model_provider: 'custom' },
			},
			{
				timestamp: '2026-12-09T02:00:02Z',
				type: 'event_msg',
				payload: { type: 'user_message', message: `第 ${i} 个会话的指令` },
			},
		];
		writeFileSync(
			path.join(dir, `rollout-2026-12-09T02-00-00-${id}.jsonl`),
			`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
			'utf8',
		);
	}
	return root;
}

function settingsFor(root: string) {
	return {
		...DEFAULT_SETTINGS,
		codexRoot: root,
		enableClaudeCode: false,
		enableAntigravity: false,
	};
}

async function testProgress(): Promise<void> {
	console.log('\n=== 进度上报');
	const root = makeFixture(70);
	try {
		const events: SyncProgress[] = [];
		let partialCalls = 0;
		let partialKeys = 0;

		const { index, report } = await runSync(
			emptyIndex(),
			settingsFor(root),
			[new CodexAdapter()],
			(p) => events.push({ ...p }),
			async (keys) => {
				partialCalls += 1;
				partialKeys = keys.length;
			},
		);

		check('解析全部文件', report.sessions === 70, `${report.sessions}`);
		check('首屏回调只触发一次', partialCalls === 1, `${partialCalls} 次`);
		check('首屏批次不超过上限', partialKeys <= 60 && partialKeys > 0, `${partialKeys} 个`);
		check('首屏后剩余文件仍被解析', index.prompts.length === 70, `${index.prompts.length} 条`);

		const known = events.filter((e) => e.total > 0);
		check('规划阶段后才给出分母', known.length > 0 && events[0].total === 0);
		check('分母等于文件总数', known.every((e) => e.total === 70), `total=${known[0]?.total}`);
		check('最终到达 100%', known[known.length - 1].done === 70, `${known[known.length - 1].done}`);

		let monotonic = true;
		let previous = -1;
		for (const event of known) {
			if (event.done < previous) monotonic = false;
			previous = event.done;
		}
		check('进度单调递增', monotonic);
		check('进度事件足够密', known.length >= 10, `${known.length} 次`);

		// Second run: everything unchanged, so nothing should be parsed and the
		// bar should already be full instead of counting up.
		const secondEvents: SyncProgress[] = [];
		let secondPartial = 0;
		const second = await runSync(
			index,
			settingsFor(root),
			[new CodexAdapter()],
			(p) => secondEvents.push({ ...p }),
			async () => {
				secondPartial += 1;
			},
		);
		check('二次同步无变更', second.report.changedFiles === 0, `${second.report.changedFiles}`);
		check('二次同步不触发首屏', secondPartial === 0);
		check('未变文件直接计入完成', secondEvents.some((e) => e.total === 70 && e.done === 70));
		check('二次同步不重复收录', second.index.prompts.length === 70, `${second.index.prompts.length}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testSmallSetNoBatching(): Promise<void> {
	console.log('\n=== 小数据集不分批');
	const root = makeFixture(10);
	try {
		let partialCalls = 0;
		const { index } = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()], undefined, async () => {
			partialCalls += 1;
		});
		check('少于下限时不触发首屏', partialCalls === 0, `${partialCalls} 次`);
		check('会话完整', index.prompts.length === 10, `${index.prompts.length} 条`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testBatchingEquivalence(): Promise<void> {
	console.log('\n=== 分批与不分批结果一致');
	const root = makeFixture(70);
	try {
		const batched = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()], undefined, async () => {});
		// Same data, but with the first-batch hook absent: no early flush at all.
		const single = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()]);
		check(
			'会话数一致',
			Object.keys(batched.index.sessions).length === Object.keys(single.index.sessions).length,
			`${Object.keys(batched.index.sessions).length} vs ${Object.keys(single.index.sessions).length}`,
		);
		check(
			'指令数一致',
			batched.index.prompts.length === single.index.prompts.length,
			`${batched.index.prompts.length} vs ${single.index.prompts.length}`,
		);
		check('无失效标记', Object.values(batched.index.sessions).every((s) => !s.orphaned));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	await testProgress();
	await testSmallSetNoBatching();
	await testBatchingEquivalence();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main();
