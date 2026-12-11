/**
 * Unit tests for the phases around the parse loop.
 *
 * These functions were pulled out of `runSync` precisely so they could be
 * tested without an adapter, a filesystem or a worker pool. If a refactor is
 * only cosmetic, this file has no reason to exist - so it doubles as the check
 * that the extraction was real.
 *
 * Build: npm run test:phases
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { emptyIndex } from '../src/core/store';
import {
	groupPromptsBySession,
	markOrphans,
	pruneCursors,
	reconcilePromptCounts,
	repairTornIndex,
} from '../src/core/sync-phases';
import { DEFAULT_SETTINGS, type IndexData, type PromptRecord, type SessionRecord } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function prompt(platform: string, sessionId: string, text: string, seq = 1): PromptRecord {
	return {
		id: `${platform}:${sessionId}:${seq}`,
		platform: platform as PromptRecord['platform'],
		sessionId,
		projectPath: '',
		projectName: 'demo',
		text,
		createdAt: 1_700_000_000_000 + seq,
		seq,
		short: false,
	};
}

function session(platform: string, sessionId: string, sourceFile: string, promptCount: number): SessionRecord {
	return {
		id: `${platform}:${sessionId}`,
		platform: platform as SessionRecord['platform'],
		sessionId,
		title: 't',
		projectPath: '',
		projectName: 'demo',
		startedAt: 1_700_000_000_000,
		endedAt: 1_700_000_001_000,
		promptCount,
		sourceFile,
		updatedAt: 1_700_000_002_000,
	};
}

function indexWith(sessions: SessionRecord[], prompts: PromptRecord[], cursors: IndexData['cursors'] = {}): IndexData {
	const index = emptyIndex();
	for (const s of sessions) index.sessions[s.id] = s;
	index.prompts = prompts;
	index.cursors = cursors;
	return index;
}

// ---------------------------------------------------------------------------

function testGroupPromptsBySession(): void {
	console.log('\n=== 按会话分组');
	const index = indexWith(
		[session('codex', 'a', '/f/a', 2), session('codex', 'b', '/f/b', 1)],
		[prompt('codex', 'a', '一', 1), prompt('codex', 'b', '二', 1), prompt('codex', 'a', '三', 2)],
	);
	const grouped = groupPromptsBySession(index);

	check('每个会话一个桶', grouped.size === 2, `${grouped.size}`);
	check('顺序保持不变', grouped.get('codex:a')?.map((p) => p.text).join('') === '一三');
	check('空索引得到空表', groupPromptsBySession(emptyIndex()).size === 0);
}

function testRepairTornIndex(): void {
	console.log('\n=== 撕裂索引修复');

	// Fully written: nothing to do.
	const intact = indexWith(
		[session('codex', 'a', '/f/a', 2)],
		[prompt('codex', 'a', '一', 1), prompt('codex', 'a', '二', 2)],
		{ '/f/a': { size: 1, mtimeMs: 1, offset: 1 } },
	);
	check('完整会话不动', repairTornIndex(intact, groupPromptsBySession(intact)) === 0);
	check('完整会话保留游标', intact.cursors['/f/a'] !== undefined);

	// Empty session with a cursor: the exact shape the old race produced.
	const empty = indexWith([session('codex', 'a', '/f/a', 2)], [], { '/f/a': { size: 1, mtimeMs: 1, offset: 1 } });
	check('空会话被识别', repairTornIndex(empty, groupPromptsBySession(empty)) === 1);
	check('游标被删除', empty.cursors['/f/a'] === undefined);
	check('会话本身保留', empty.sessions['codex:a'] !== undefined);

	// Half-written: 2 claimed, 1 stored.
	const half = indexWith(
		[session('codex', 'a', '/f/a', 2)],
		[prompt('codex', 'a', '一', 1)],
		{ '/f/a': { size: 1, mtimeMs: 1, offset: 1 } },
	);
	check('半写入同样修复', repairTornIndex(half, groupPromptsBySession(half)) === 1);

	// A session that genuinely has zero prompts must not be touched.
	const zero = indexWith([session('codex', 'a', '/f/a', 0)], [], { '/f/a': { size: 1, mtimeMs: 1, offset: 1 } });
	check('声称 0 条的会话不动', repairTornIndex(zero, groupPromptsBySession(zero)) === 0);
	check('游标保留', zero.cursors['/f/a'] !== undefined);

	// No cursor to drop means nothing can be recovered - report 0, not 1.
	const noCursor = indexWith([session('codex', 'a', '/f/a', 2)], []);
	check('无游标时不算修复', repairTornIndex(noCursor, groupPromptsBySession(noCursor)) === 0);
}

function testReconcilePromptCounts(): void {
	console.log('\n=== 计数对齐');
	const index = indexWith(
		[session('codex', 'a', '/f/a', 9), session('codex', 'b', '/f/b', 0)],
		[prompt('codex', 'a', '一', 1)],
	);
	reconcilePromptCounts(index, groupPromptsBySession(index));
	check('多报的计数被压回实际值', index.sessions['codex:a'].promptCount === 1, `${index.sessions['codex:a'].promptCount}`);
	check('本来就是 0 的不动', index.sessions['codex:b'].promptCount === 0);

	// The point of reconciling: the next repair pass must find nothing.
	check('对齐后修复不再触发', repairTornIndex(index, groupPromptsBySession(index)) === 0);
}

function testMarkOrphans(): void {
	console.log('\n=== 失效标记');
	const index = indexWith(
		[
			session('codex', 'seen', '/f/seen', 1),
			session('codex', 'gone', '/f/gone', 1),
			session('claude-code', 'unscanned', '/f/other', 1),
		],
		[],
	);
	const seen = new Set(['codex:seen']);
	markOrphans(index, seen, new Set(['codex'] as IndexData['sessions'][string]['platform'][]));

	check('本轮见到的会话不标记', index.sessions['codex:seen'].orphaned === undefined);
	check('本轮没见到的被标记', index.sessions['codex:gone'].orphaned === true);
	check('标记带时间戳', typeof index.sessions['codex:gone'].orphanedAt === 'number');
	check('未扫描的平台完全不动', index.sessions['claude-code:unscanned'].orphaned === undefined);

	// Idempotent: a second pass must not move the timestamp.
	const first = index.sessions['codex:gone'].orphanedAt;
	markOrphans(index, seen, new Set(['codex'] as IndexData['sessions'][string]['platform'][]));
	check('重复标记不刷新时间戳', index.sessions['codex:gone'].orphanedAt === first);
}

function testPruneCursors(): void {
	for (const root of ['C:\\audit\\sessions', '\\\\server\\share\\sessions']) {
		const dead = `${root}\\gone.jsonl`, outside = `${root}-other\\kept.jsonl`;
		const index = emptyIndex();
		index.cursors[dead] = { size: 1, mtimeMs: 1, offset: 1 }; index.cursors[outside] = { size: 1, mtimeMs: 1, offset: 1 };
		index.sourceSessions = { [dead]: ['codex:dead'], [outside]: ['codex:kept'] };
		pruneCursors(index, new Set(), [root]);
		check(`Windows 根内删除游标 ${root}`, !index.cursors[dead] && !index.sourceSessions[dead]);
		check(`Windows 相邻目录保持 ${root}`, !!index.cursors[outside] && !!index.sourceSessions[outside]);
	}

	console.log('\n=== 游标修剪');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-cursors-'));
	try {
		const alive = path.join(root, 'alive.jsonl');
		writeFileSync(alive, '{}\n', 'utf8');
		const dead = path.join(root, 'dead.jsonl');

		const index = indexWith([], [], {
			[alive]: { size: 1, mtimeMs: 1, offset: 1 },
			[dead]: { size: 1, mtimeMs: 1, offset: 1 },
			'/elsewhere/other.jsonl': { size: 1, mtimeMs: 1, offset: 1 },
		});

		// `alive` is still listed this run, so it is never a prune candidate.
		pruneCursors(index, new Set([alive]), [root]);

		check('仍存在的文件保留游标', index.cursors[alive] !== undefined);
		check('已消失的文件游标被删', index.cursors[dead] === undefined);
		check('未扫描的根不受影响', index.cursors['/elsewhere/other.jsonl'] !== undefined);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function testPruneKeepsUnmountedRoots(): void {
	console.log('\n=== 未挂载的盘不丢游标');
	const index = indexWith([], [], {
		'/Volumes/Backup/sessions/a.jsonl': { size: 1, mtimeMs: 1, offset: 1 },
	});
	// The root was not scanned this run, so its cursors are untouchable even
	// though the file does not exist right now.
	pruneCursors(index, new Set(), ['/Users/example/.codex']);
	check('未扫描根的游标保留', index.cursors['/Volumes/Backup/sessions/a.jsonl'] !== undefined);
}

function main(): void {
	testGroupPromptsBySession();
	testRepairTornIndex();
	testReconcilePromptCounts();
	testMarkOrphans();
	testPruneCursors();
	testPruneKeepsUnmountedRoots();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main();
