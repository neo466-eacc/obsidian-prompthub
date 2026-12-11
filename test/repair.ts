/**
 * Regression tests for the two defects found in v0.9.0.
 *
 * 1. **Torn index.** Sessions were merged from concurrent tasks while the first
 *    batch was being written, so a saved index could contain sessions whose
 *    prompts had never been flattened in. Their cursors survived, so every
 *    later sync called them "unchanged" and skipped them - 62 sessions and
 *    380 prompts were lost on a real vault. `runSync` must now repair that on
 *    sight, and must never create it again.
 *
 * 2. **Pool deadlock.** `spawn()` put a worker on the idle list *and* handed it
 *    a job, and a crashed worker was only removed from the idle list once. A
 *    job posted to a terminated worker is silently discarded, so its promise
 *    never settled and the drain loop waited forever. The pool must never hand
 *    a job to a busy or dead worker, and must give up on a job that never
 *    comes back.
 *
 * Build: npm run test:repair
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';

import { CodexAdapter } from '../src/adapters/codex';
import { ParsePool } from '../src/adapters/parse-pool';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { DEFAULT_SETTINGS, type IndexData } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function makeFixture(count: number): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-repair-'));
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
	return { ...DEFAULT_SETTINGS, codexRoot: root, enableClaudeCode: false, enableAntigravity: false };
}

// ---------------------------------------------------------------------------
// 1. Torn index
// ---------------------------------------------------------------------------

async function testTornIndexIsRepaired(): Promise<void> {
	console.log('\n=== 撕裂索引自愈');
	const root = makeFixture(20);
	try {
		const clean = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()]);
		check('基线完整', clean.index.prompts.length === 20, `${clean.index.prompts.length} 条`);

		// Damage it exactly the way the old build did: keep every session and
		// every cursor, drop the prompts of the first 8 sessions.
		const damaged: IndexData = JSON.parse(JSON.stringify(clean.index));
		const victimKeys = Object.keys(damaged.sessions).slice(0, 8);
		const victims = new Set(victimKeys);
		damaged.prompts = damaged.prompts.filter((p) => !victims.has(`${p.platform}:${p.sessionId}`));
		for (const key of victimKeys) damaged.sessions[key].promptCount = 1;

		const stranded = victimKeys.filter((k) => damaged.cursors[damaged.sessions[k].sourceFile]);
		check('构造出被游标锁死的会话', stranded.length === 8, `${stranded.length} 个`);

		const { index, report } = await runSync(damaged, settingsFor(root), [new CodexAdapter()]);
		check('识别出不一致并报告', report.repairedSessions === 8, `${report.repairedSessions} 个`);
		check('指令被重新解析回来', index.prompts.length === 20, `${index.prompts.length} 条`);

		const stillEmpty = victimKeys.filter((k) => !(index.prompts ?? []).some((p) => `${p.platform}:${p.sessionId}` === k));
		check('受害会话全部恢复', stillEmpty.length === 0, `${stillEmpty.length} 个仍为空`);

		// And it must not keep re-parsing: the counts are reconciled, so a second
		// run has nothing to repair.
		const second = await runSync(index, settingsFor(root), [new CodexAdapter()]);
		check('二次同步不再重复修复', second.report.repairedSessions === 0, `${second.report.repairedSessions}`);
		check('二次同步无变更', second.report.changedFiles === 0, `${second.report.changedFiles}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testPartialSessionIsRepaired(): Promise<void> {
	console.log('\n=== 半写入会话同样修复');
	const root = makeFixture(6);
	try {
		const clean = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()]);
		const damaged: IndexData = JSON.parse(JSON.stringify(clean.index));
		const key = Object.keys(damaged.sessions)[0];
		// Claim two prompts, store one - the half-written shape.
		damaged.sessions[key].promptCount = 2;
		damaged.prompts = damaged.prompts.filter((p) => `${p.platform}:${p.sessionId}` !== key);

		const { index, report } = await runSync(damaged, settingsFor(root), [new CodexAdapter()]);
		check('按缺口而非是否为空判定', report.repairedSessions === 1, `${report.repairedSessions}`);
		check('指令补齐', index.prompts.length === 6, `${index.prompts.length} 条`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testNoTornWriteDuringPartial(): Promise<void> {
	console.log('\n=== 首屏写入期间索引不被并发修改');
	const root = makeFixture(70);
	try {
		let snapshotAtFlush: IndexData | null = null;
		let violations = 0;

		// `runSync` mutates the index it is given, so the callback has to close
		// over that same object - not over the result, which does not exist yet.
		const target = emptyIndex();

		const { index } = await runSync(target, settingsFor(root), [new CodexAdapter()], undefined, async () => {
			// The host serialises the index here. Anything that mutates it while
			// this awaits is exactly the bug: take a copy now, let the event loop
			// turn, then compare.
			const before = JSON.stringify(target.sessions);
			const promptsBefore = target.prompts.length;
			await new Promise((resolve) => setTimeout(resolve, 30));
			if (JSON.stringify(target.sessions) !== before) violations += 1;
			if (target.prompts.length !== promptsBefore) violations += 1;
			snapshotAtFlush = JSON.parse(JSON.stringify(target)) as IndexData;
		});

		check('写入期间索引零改动', violations === 0, `${violations} 次`);
		check('最终结果完整', index.prompts.length === 70, `${index.prompts.length} 条`);

		// The saved snapshot must be self-consistent: every session it contains
		// has to have its prompts in the same snapshot.
		if (snapshotAtFlush) {
			const snap = snapshotAtFlush as IndexData;
			const held = new Set(snap.prompts.map((p) => `${p.platform}:${p.sessionId}`));
			const torn = Object.entries(snap.sessions).filter(([k, s]) => (s.promptCount ?? 0) > 0 && !held.has(k));
			check('落盘快照自洽', torn.length === 0, `${torn.length} 个会话缺指令`);
		} else {
			check('落盘快照自洽', false, '未触发首屏');
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testMultiFileSessionCombines(): Promise<void> {
	console.log('\n=== 同一会话跨文件不丢指令');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-combine-'));
	try {
		const id = '00000000-0000-0000-0000-0000000000ff';
		const dir = path.join(root, 'sessions', '2026', '12', '10');
		mkdirSync(dir, { recursive: true });

		const meta = {
			timestamp: '2026-12-09T02:00:00Z',
			type: 'session_meta',
			payload: { id, cwd: '/Users/example/project/demo' },
		};
		const first = [
			meta,
			{ timestamp: '2026-12-09T02:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: '第一条' } },
		];
		const second = [
			meta,
			{ timestamp: '2026-12-09T03:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: '第二条' } },
		];
		writeFileSync(path.join(dir, `rollout-2026-12-09T02-00-00-${id}.jsonl`), `${first.map((r) => JSON.stringify(r)).join('\n')}\n`);
		writeFileSync(path.join(dir, `rollout-2026-12-09T03-00-00-${id}.jsonl`), `${second.map((r) => JSON.stringify(r)).join('\n')}\n`);

		const { index } = await runSync(emptyIndex(), settingsFor(root), [new CodexAdapter()]);
		const key = `codex:${id}`;
		const prompts = index.prompts.filter((p) => `${p.platform}:${p.sessionId}` === key);
		check('两个文件的指令都在', prompts.length === 2, `${prompts.length} 条`);
		check('会话计数与实际一致', index.sessions[key]?.promptCount === prompts.length);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// 2. Pool
// ---------------------------------------------------------------------------

/**
 * A worker that reports the peak number of jobs it ran at the same time, and
 * dies on demand. `hold` keeps a job in flight long enough for an overlap to
 * be observable.
 */
const PROBE = `
const { parentPort } = require('node:worker_threads');
let concurrent = 0;
let peak = 0;
parentPort.on('message', (msg) => {
  if (msg.file === 'boom') { process.exit(1); }
  concurrent += 1;
  peak = Math.max(peak, concurrent);
  setTimeout(() => {
    concurrent -= 1;
    parentPort.postMessage({ type: 'result', id: msg.id, ok: true, parsed: { peak } });
  }, 40);
});
parentPort.postMessage({ type: 'ready' });
`;

async function testPoolNeverDoubleBooks(): Promise<void> {
	console.log('\n=== 池不会把任务派给忙碌 worker');
	const dir = mkdtempSync(path.join(os.tmpdir(), 'prompthub-pool-'));
	const script = path.join(dir, 'probe.cjs');
	writeFileSync(script, PROBE, 'utf8');
	try {
		const pool = new ParsePool(script, 4);
		const jobs = Array.from({ length: 24 }, (_, i) =>
			pool.parse({ file: `f${i}`, platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 }),
		);
		const results = await Promise.all(jobs);
		const peaks = results.map((r) => (r as unknown as { peak: number }).peak);
		const worst = Math.max(...peaks);
		check('单个 worker 从不并行跑两个任务', worst === 1, `峰值 ${worst}`);
		check('所有任务都有结果', results.length === 24, `${results.length}`);
		await pool.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function testPoolSurvivesWorkerCrash(): Promise<void> {
	console.log('\n=== worker 崩溃不会让同步挂死');
	const dir = mkdtempSync(path.join(os.tmpdir(), 'prompthub-crash-'));
	const script = path.join(dir, 'probe.cjs');
	writeFileSync(script, PROBE, 'utf8');
	try {
		const pool = new ParsePool(script, 3);
		// Attach the handler immediately: the worker dies fast, and a rejection
		// with no listener yet is an unhandled rejection, not a test failure.
		const crashing = pool
			.parse({ file: 'boom', platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 })
			.then(() => 'resolved' as const)
			.catch(() => 'rejected' as const);
		const healthy = Array.from({ length: 6 }, (_, i) =>
			pool.parse({ file: `f${i}`, platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 }),
		);

		const settled = await Promise.race([
			Promise.allSettled(healthy).then((r) => r),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
		]);
		check('崩溃后其余任务仍全部有结论', settled !== null, settled === null ? '挂起' : `${settled.length} 个`);
		if (settled) {
			const rejected = settled.filter((s) => s.status === 'rejected').length;
			check('崩溃不波及全部任务', rejected < 6, `${rejected} 个被拒`);
		}

		const crashOutcome = await Promise.race([
			crashing,
			new Promise<string>((resolve) => setTimeout(() => resolve('HUNG'), 3000)),
		]);
		check('崩溃的任务本身也有结论', crashOutcome !== 'HUNG', crashOutcome);
		await pool.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function testPoolRejectsOnDeadWorker(): Promise<void> {
	console.log('\n=== 死 worker 上的任务必定有结论');
	const dir = mkdtempSync(path.join(os.tmpdir(), 'prompthub-dead-'));
	const script = path.join(dir, 'probe.cjs');
	writeFileSync(script, PROBE, 'utf8');
	try {
		const pool = new ParsePool(script, 2);
		// Warm the pool, then kill every worker behind its back.
		await pool.parse({ file: 'warm', platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 });
		const internals = pool as unknown as { slots: Array<{ worker: Worker }> };
		for (const slot of internals.slots) void slot.worker.terminate();

		// Anything queued now must settle - reject or resolve, never hang.
		const outcome = await Promise.race([
			pool
				.parse({ file: 'after-death', platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 })
				.then(() => 'resolved')
				.catch(() => 'rejected'),
			new Promise<string>((resolve) => setTimeout(() => resolve('HUNG'), 3000)),
		]);
		check('任务有结论而非挂起', outcome !== 'HUNG', outcome);
		await pool.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function testDisposeSettlesEverything(): Promise<void> {
	console.log('\n=== dispose 结算所有在途任务');
	const dir = mkdtempSync(path.join(os.tmpdir(), 'prompthub-dispose-'));
	const script = path.join(dir, 'probe.cjs');
	writeFileSync(script, PROBE, 'utf8');
	try {
		const pool = new ParsePool(script, 2);
		const jobs = Array.from({ length: 8 }, (_, i) =>
			pool.parse({ file: `f${i}`, platform: 'codex' }, { clean: { redact: false }, maxFileMb: 1 }).catch(() => 'rejected'),
		);
		await pool.dispose();
		const outcome = await Promise.race([
			Promise.all(jobs).then(() => 'settled'),
			new Promise<string>((resolve) => setTimeout(() => resolve('HUNG'), 3000)),
		]);
		check('dispose 后没有悬空 promise', outcome === 'settled', outcome);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function testWatchdogSettles(): Promise<void> {
	console.log('\n=== 超时结算、迟到消息与卸载');
	const pool = new ParsePool('/unused', 1);
	const internal = pool as any;
	let terminated = 0;
	const slot = { worker: { postMessage() {}, terminate: async () => { terminated++; return 0; } }, inflight: 0, alive: true };
	internal.spawn = () => { internal.slots.push(slot); return slot; };
	const options = { clean: { redact: false }, maxFileMb: 1 };
	const timed = pool.parse({ file: 'stall', platform: 'codex' }, options).then(() => 'resolved', (err) => err.message);
	const queued = pool.parse({ file: 'queued', platform: 'codex' }, options).then(() => 'resolved', (err) => err.message);
	const [id, entry] = [...internal.inflight.entries()][0] as [number, any];
	internal.onJobTimeout(id, slot);
	const outcome = await Promise.race([Promise.all([timed, queued]), new Promise<string>((r) => setImmediate(() => r('HUNG')))]);
	assert.notEqual(outcome, 'HUNG');
	assert.ok(Array.isArray(outcome) && outcome.every((message) => message.includes('timed out')));
	assert.equal(entry.pending.timer, null);
	assert.equal(internal.inflight.size, 0);
	assert.equal(internal.queue.length, 0);
	assert.equal(internal.slots.length, 0);
	assert.equal(internal.idle.length, 0);
	internal.onMessage(slot, { id, type: 'result', ok: true, parsed: {} });
	internal.onSlotFailure(slot, new Error('late exit'));
	assert.equal(terminated, 1);
	await pool.dispose();
	check('超时任务与排队任务均拒绝，迟到消息不复活槽，卸载可完成', true);

	const healthyPool = new ParsePool('/unused', 2);
	const state = healthyPool as any;
	state.spawn = () => { const s = { worker: { postMessage() {}, terminate: async () => 0 }, inflight: 0, alive: true }; state.slots.push(s); return s; };
	const bad = healthyPool.parse({ file: 'bad', platform: 'codex' }, options).catch(() => null);
	const good = healthyPool.parse({ file: 'good', platform: 'codex' }, options);
	const entries = [...state.inflight.entries()] as Array<[number, any]>;
	state.onJobTimeout(entries[0][0], entries[0][1].slot);
	assert.equal(state.inflight.size, 1);
	state.onMessage(entries[1][1].slot, { id: entries[1][0], type: 'result', ok: true, parsed: { prompts: [] } });
	assert.equal(await bad, null);
	assert.deepEqual(await good, { prompts: [] });
	await healthyPool.dispose();
	check('超时不波及健康 worker', true);
}

async function main(): Promise<void> {
	await testTornIndexIsRepaired();
	await testPartialSessionIsRepaired();
	await testNoTornWriteDuringPartial();
	await testMultiFileSessionCombines();
	await testPoolNeverDoubleBooks();
	await testPoolSurvivesWorkerCrash();
	await testPoolRejectsOnDeadWorker();
	await testDisposeSettlesEverything();
	await testWatchdogSettles();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main().catch((err) => {
	console.error(err);
	process.exit(1);
});
