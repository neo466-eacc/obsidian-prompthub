/**
 * opencode adapter (v0.9.9).
 *
 * This is the only source where one file holds many sessions, so the tests
 * concentrate on the two things that shape can break:
 *
 *   1. **Session identity.** Sessions are addressed as `<db>#<sessionId>`
 *      virtual paths. If two sessions ever shared a plain path, `runSync`'s
 *      file-to-session map would mark all but one of them orphaned on the next
 *      sync - silently, and only for this platform.
 *   2. **Per-session change detection.** The cursor compares the session's own
 *      `time_updated`, not the database's size or mtime. Comparing the file
 *      would re-parse every session whenever any one of them wrote.
 *
 * Fixtures are built with Node's built-in `node:sqlite`, which is experimental;
 * when it is unavailable the fixture cases are skipped rather than failed.
 *
 * Build: npm run test:opencode
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { OpencodeAdapter } from '../src/adapters/opencode';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { DEFAULT_SETTINGS } from '../src/types';

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
	if (!ok) failures += 1;
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

const CTX = { clean: { redact: true }, maxFileMb: 1024 };

/** The subset of opencode's schema the adapter reads, same column names. */
const DDL = `
CREATE TABLE project (
	id text PRIMARY KEY,
	worktree text NOT NULL,
	name text,
	time_created integer NOT NULL,
	time_updated integer NOT NULL
);
CREATE TABLE session (
	id text PRIMARY KEY,
	project_id text NOT NULL,
	parent_id text,
	directory text NOT NULL,
	title text NOT NULL,
	time_created integer NOT NULL,
	time_updated integer NOT NULL
);
CREATE TABLE message (
	id text PRIMARY KEY,
	session_id text NOT NULL,
	time_created integer NOT NULL,
	data text NOT NULL
);
CREATE TABLE part (
	id text PRIMARY KEY,
	message_id text NOT NULL,
	session_id text NOT NULL,
	time_created integer NOT NULL,
	data text NOT NULL
);
`;

type Sqlite = {
	exec(sql: string): void;
	prepare(sql: string): { run(...args: unknown[]): unknown };
	close(): void;
};

async function openSqlite(file: string): Promise<Sqlite | null> {
	try {
		const mod = await import('node:sqlite');
		const db = new (mod as unknown as { DatabaseSync: new (p: string) => Sqlite }).DatabaseSync(file);
		return db;
	} catch (err) {
		if (process.argv.includes('--fixtures-only')) throw new Error('node:sqlite is required for fixture validation', { cause: err });
		return null;
	}
}

interface Fixture {
	projectId: string;
	sessionId: string;
	parentId: string | null;
	directory: string;
	created: number;
	updated: number;
	/** [role, text] - text may be an array for a multi-part message. */
	messages: Array<{ role: string; text: string | string[]; at: number; extraParts?: Array<{ type: string; text?: string }> }>;
}

function seed(db: Sqlite, projects: Array<{ id: string; worktree: string }>, sessions: Fixture[]): void {
	for (const project of projects) {
		db.prepare('insert into project (id, worktree, name, time_created, time_updated) values (?,?,?,?,?)')
			.run(project.id, project.worktree, null, 1_700_000_000_000, 1_700_000_000_000);
	}
	let seq = 0;
	for (const session of sessions) {
		db.prepare('insert into session (id, project_id, parent_id, directory, title, time_created, time_updated) values (?,?,?,?,?,?,?)')
			.run(session.sessionId, session.projectId, session.parentId, session.directory, 't', session.created, session.updated);
		for (const message of session.messages) {
			seq += 1;
			const messageId = `msg_${String(seq).padStart(3, '0')}`;
			db.prepare('insert into message (id, session_id, time_created, data) values (?,?,?,?)')
				.run(messageId, session.sessionId, message.at, JSON.stringify({ role: message.role, time: { created: message.at } }));
			const texts = Array.isArray(message.text) ? message.text : [message.text];
			texts.forEach((text, index) => {
				db.prepare('insert into part (id, message_id, session_id, time_created, data) values (?,?,?,?,?)')
					.run(`prt_${String(seq).padStart(3, '0')}_${index}`, messageId, session.sessionId, message.at + index,
						JSON.stringify({ type: 'text', text }));
			});
			for (const [index, extra] of (message.extraParts ?? []).entries()) {
				db.prepare('insert into part (id, message_id, session_id, time_created, data) values (?,?,?,?,?)')
					.run(`prt_${String(seq).padStart(3, '0')}_x${index}`, messageId, session.sessionId, message.at + 100 + index,
						JSON.stringify(extra));
			}
		}
	}
}

function settingsFor(root: string) {
	return {
		...DEFAULT_SETTINGS,
		opencodeRoot: root,
		enableCodex: false,
		enableClaudeCode: false,
		enableAntigravity: false,
		enableCursor: false,
		enableWorkbuddy: false,
	};
}

/** Two top-level sessions, one child session, two projects. */
const SESSIONS: Fixture[] = [
	{
		projectId: 'p1', sessionId: 'ses_top_a', parentId: null, directory: '/Users/me/project/alpha',
		created: 1_700_000_100_000, updated: 1_700_000_400_000,
		messages: [
			{ role: 'user', text: '第一条提问', at: 1_700_000_101_000 },
			{ role: 'assistant', text: '回答', at: 1_700_000_102_000 },
			{ role: 'user', text: ['多段提问的上半句', '下半句'], at: 1_700_000_103_000 },
		],
	},
	{
		projectId: 'p1', sessionId: 'ses_top_b', parentId: null, directory: '/Users/me/project/beta',
		created: 1_700_000_200_000, updated: 1_700_000_500_000,
		messages: [{ role: 'user', text: '另一个会话', at: 1_700_000_201_000 }],
	},
	{
		// A subagent conversation: delegated instructions, not user intent.
		projectId: 'p1', sessionId: 'ses_child', parentId: 'ses_top_a', directory: '/Users/me/project/alpha',
		created: 1_700_000_300_000, updated: 1_700_000_600_000,
		messages: [{ role: 'user', text: '子代理收到的委派', at: 1_700_000_301_000 }],
	},
];

async function withFixture(run: (root: string, db: Sqlite) => Promise<void>): Promise<void> {
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc-'));
	const db = await openSqlite(path.join(root, 'opencode.db'));
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		seed(db, [{ id: 'p1', worktree: '/Users/me/project' }, { id: 'global', worktree: '/' }], SESSIONS);
		await run(root, db);
	} finally {
		try { db.close(); } catch { /* already closed */ }
		rmSync(root, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------

async function testListSources(): Promise<void> {
	console.log('\n=== 列出会话：虚拟路径、跳过子会话');
	await withFixture(async (root) => {
		const adapter = new OpencodeAdapter();
		const files = await adapter.listSources(root);
		check('两个顶层会话', files.length === 2, `${files.length}`);
		check('路径是 db#会话', files.every((f) => f.startsWith(path.join(root, 'opencode.db') + '#')), files[0]);
		check('子会话被排除', !files.some((f) => f.endsWith('#ses_child')));
		check('会话 id 正确', files.map((f) => f.split('#')[1]).sort().join(',') === 'ses_top_a,ses_top_b');
	});
}

async function testParse(): Promise<void> {
	console.log('\n=== 解析：只收用户文本');
	await withFixture(async (root) => {
		const adapter = new OpencodeAdapter();
		const files = await adapter.listSources(root);
		const fileA = files.find((f) => f.endsWith('#ses_top_a'))!;
		const parsed = await adapter.parse(fileA, CTX);

		check('两条用户指令', parsed?.prompts.length === 2, `${parsed?.prompts.length}`);
		check('助手回复被排除', !parsed?.prompts.some((p) => p.text.includes('回答')));
		check('多段消息拼接', parsed?.prompts[1].text === '多段提问的上半句\n下半句', JSON.stringify(parsed?.prompts[1].text));
		check('顺序与时间一致', parsed?.prompts.map((p) => p.text).join('|') === '第一条提问|多段提问的上半句\n下半句');
		check('项目路径取 session.directory', parsed?.projectPath === '/Users/me/project/alpha', parsed?.projectPath);
		check('时间用 message.time_created', parsed?.prompts[0].createdAt === 1_700_000_101_000, `${parsed?.prompts[0].createdAt}`);
	});
}

async function testNonTextPartsIgnored(): Promise<void> {
	console.log('\n=== 非文本 part 不进正文');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc2-'));
	const db = await openSqlite(path.join(root, 'opencode.db'));
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		seed(db, [{ id: 'p1', worktree: '/Users/me/project' }], [{
			projectId: 'p1', sessionId: 'ses_parts', parentId: null, directory: '/Users/me/project/x',
			created: 1_700_000_000_000, updated: 1_700_000_100_000,
			messages: [{
				role: 'user', text: '真实提问', at: 1_700_000_001_000,
				extraParts: [
					{ type: 'tool', text: '不应该出现的工具输出' },
					{ type: 'file', text: '不应该出现的文件内容' },
				],
			}],
		}]);
		db.close();

		const adapter = new OpencodeAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		check('只有文本 part', parsed?.prompts.length === 1, `${parsed?.prompts.length}`);
		check('正文干净', parsed?.prompts[0].text === '真实提问', JSON.stringify(parsed?.prompts[0].text));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testGlobalProjectPath(): Promise<void> {
	console.log('\n=== global 项目的 "/" 不算项目路径');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc3-'));
	const db = await openSqlite(path.join(root, 'opencode.db'));
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		seed(db, [{ id: 'global', worktree: '/' }], [{
			projectId: 'global', sessionId: 'ses_global', parentId: null, directory: '/tmp/scratch',
			created: 1_700_000_000_000, updated: 1_700_000_100_000,
			messages: [{ role: 'user', text: '临时会话的提问', at: 1_700_000_001_000 }],
		}]);
		db.close();

		const adapter = new OpencodeAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		// session.directory wins over the global worktree.
		check('用 session.directory 而非 /', parsed?.projectPath === '/tmp/scratch', parsed?.projectPath);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testPerSessionCursor(): Promise<void> {
	console.log('\n=== 游标按会话而不是按文件');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc4-'));
	const dbPath = path.join(root, 'opencode.db');
	const db = await openSqlite(dbPath);
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		seed(db, [{ id: 'p1', worktree: '/Users/me/project' }], SESSIONS);
		const settings = settingsFor(root);

		const first = await runSync(emptyIndex(), settings, [new OpencodeAdapter()]);
		check('首次两个会话', first.report.sessions === 2, `${first.report.sessions}`);
		check('首次三条指令', first.report.prompts === 3, `${first.report.prompts}`);

		// Touch one session only. If the cursor keyed off the file, both would
		// re-parse; keyed off time_updated, only this one does.
		db.prepare('update session set time_updated = ? where id = ?').run(1_700_000_900_000, 'ses_top_b');
		db.prepare('insert into message (id, session_id, time_created, data) values (?,?,?,?)')
			.run('msg_new', 'ses_top_b', 1_700_000_901_000, JSON.stringify({ role: 'user' }));
		db.prepare('insert into part (id, message_id, session_id, time_created, data) values (?,?,?,?,?)')
			.run('prt_new', 'msg_new', 'ses_top_b', 1_700_000_901_000, JSON.stringify({ type: 'text', text: '新增的一条' }));
		db.close();

		const second = await runSync(first.index, settings, [new OpencodeAdapter()]);
		check('只有变动的会话重解析', second.report.changedFiles === 1, `${second.report.changedFiles}`);
		check('新指令被收录', second.report.prompts === 4, `${second.report.prompts}`);
		check('未变会话的指令还在', second.index.prompts.filter((p) => p.sessionId === 'ses_top_a').length === 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testEndToEnd(): Promise<void> {
	console.log('\n=== 接入同步管线');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc5-'));
	const db = await openSqlite(path.join(root, 'opencode.db'));
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		seed(db, [{ id: 'p1', worktree: '/Users/me/project' }], SESSIONS);
		db.close();

		const settings = settingsFor(root);
		const first = await runSync(emptyIndex(), settings, [new OpencodeAdapter()]);
		check('平台标记正确', Object.values(first.index.sessions).every((s) => s.platform === 'opencode'));
		check('sourceFile 是虚拟路径',
			Object.values(first.index.sessions).every((s) => s.sourceFile.includes('#ses_')),
			Object.values(first.index.sessions)[0]?.sourceFile);
		check('无失败', first.report.failures.length === 0, first.report.failures.map((f) => f.reason).join(','));

		// Re-syncing an unchanged database must be a no-op.
		const second = await runSync(first.index, settings, [new OpencodeAdapter()]);
		check('二次同步无变更', second.report.changedFiles === 0, `${second.report.changedFiles}`);
		check('二次同步不重复收录', second.index.prompts.length === first.index.prompts.length);

		// Removing a session from the database must orphan it, not delete it.
		const db2 = await openSqlite(path.join(root, 'opencode.db'));
		db2?.prepare('delete from session where id = ?').run('ses_top_b');
		db2?.close();
		const third = await runSync(second.index, settings, [new OpencodeAdapter()]);
		const orphan = Object.values(third.index.sessions).find((s) => s.sessionId === 'ses_top_b');
		check('消失的会话被标记失效而非删除', orphan?.orphaned === true, String(orphan?.orphaned));
		check('失效会话的指令仍保留', third.index.prompts.some((p) => p.sessionId === 'ses_top_b'));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

async function testWalIsReplayed(): Promise<void> {
	console.log('\n=== WAL 里的提交必须可见');
	const root = mkdtempSync(path.join(os.tmpdir(), 'prompthub-oc-wal-'));
	const dbPath = path.join(root, 'opencode.db');
	const db = await openSqlite(dbPath);
	if (!db) {
		console.log('  跳过：node:sqlite 不可用');
		rmSync(root, { recursive: true, force: true });
		return;
	}
	try {
		db.exec(DDL);
		// Keep every write in the log instead of folding it into the main file,
		// which is exactly the state a database is in while its app is running.
		db.exec('PRAGMA journal_mode = WAL');
		db.exec('PRAGMA wal_autocheckpoint = 0');
		seed(db, [{ id: 'p1', worktree: '/Users/me/project' }], [{
			projectId: 'p1', sessionId: 'ses_wal', parentId: null, directory: '/Users/me/project/wal',
			created: 1_700_000_000_000, updated: 1_700_000_100_000,
			messages: [
				{ role: 'user', text: '只存在于 WAL 的提问', at: 1_700_000_001_000 },
				{ role: 'user', text: '第二条', at: 1_700_000_002_000 },
			],
		}]);

		// The main file alone must not have them: copy it out without the log.
		const mainOnly = path.join(root, 'main-only.db');
		copyFileSync(dbPath, mainOnly);
		const { SqliteFile } = await import('../src/adapters/sqlite');
		const withoutWal = await SqliteFile.open(mainOnly);
		check('主文件里确实没有这些行', (await withoutWal.tableRows('message')).length === 0,
			`${(await withoutWal.tableRows('message')).length}`);
		await withoutWal.close();
		rmSync(mainOnly, { force: true });

		// With the log, the same reader must see them.
		const adapter = new OpencodeAdapter();
		const files = await adapter.listSources(root);
		check('会话来自 WAL', files.length === 1, `${files.length}`);
		const parsed = await adapter.parse(files[0], CTX);
		check('指令来自 WAL', parsed?.prompts.length === 2, `${parsed?.prompts.length}`);
		check('正文正确', parsed?.prompts[0].text === '只存在于 WAL 的提问', parsed?.prompts[0].text);
	} finally {
		try { db.close(); } catch { /* already closed */ }
		rmSync(root, { recursive: true, force: true });
	}
}

async function testLiveWalCache(): Promise<void> {
	console.log('\n=== 同一适配器连续读取 WAL、checkpoint 与数据库切换');
	await withFixture(async (root, db) => {
		db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
		const dbPath = path.join(root, 'opencode.db');
		const adapter = new OpencodeAdapter();
		const first = await runSync(emptyIndex(), settingsFor(root), [adapter]);
		const prior = statSync(dbPath);
		for (let i = 1; i <= 2; i++) {
			db.prepare('insert into message values (?,?,?,?)').run(`live${i}`, 'ses_top_b', 1_700_001_000_000 + i, JSON.stringify({ role: 'user' }));
			db.prepare('insert into part values (?,?,?,?,?)').run(`part${i}`, `live${i}`, 'ses_top_b', 1_700_001_000_000 + i, JSON.stringify({ type: 'text', text: `WAL 新指令 ${i}` }));
			db.prepare('update session set time_updated=? where id=?').run(1_700_001_000_000 + i, 'ses_top_b');
			const next = await runSync(first.index, settingsFor(root), [adapter]);
			assert.equal(next.report.changedFiles, 1);
			assert.equal(next.index.prompts.length, 3 + i);
			assert.equal(next.report.failures.length, 0);
			const now = statSync(dbPath);
			assert.equal(now.size, prior.size); assert.equal(now.mtimeMs, prior.mtimeMs);
		}
		const noChange = await runSync(first.index, settingsFor(root), [adapter]);
		assert.equal(noChange.report.changedFiles, 0);
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		assert.equal((await adapter.parse(`${dbPath}#ses_top_b`, CTX))?.prompts.length, 3);
		// Even identical file bytes/size/mtime at another path must not alias the cache.
		const other = path.join(root, 'other.db');
		copyFileSync(dbPath, other);
		const { sqliteSourceKey } = await import('../src/adapters/sqlite');
		assert.notEqual(await sqliteSourceKey(dbPath), await sqliteSourceKey(other));
		check('WAL 连续追加被收录，无变更幂等，checkpoint 后结果保留，路径隔离', true);
	});
}

async function testSnapshotFailures(): Promise<void> {
	console.log('\n=== 不可读 WAL 与必需表缺失不得作为空库');
	await withFixture(async (root, db) => {
		const dbPath = path.join(root, 'opencode.db');
		db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
		const { promises: fs } = await import('node:fs');
		const original = fs.open;
		(fs as any).open = async (file: any, ...args: any[]) => {
			if (String(file) === `${dbPath}-wal`) throw Object.assign(new Error('simulated WAL denied'), { code: 'EACCES' });
			return (original as any)(file, ...args);
		};
		try {
			await assert.rejects(new OpencodeAdapter().listSources(root), /WAL denied/);
		} finally { fs.open = original; }
		db.exec('ALTER TABLE message RENAME TO missing_message');
		await assert.rejects(new OpencodeAdapter().listSources(root), /missing required table message/);
		check('WAL 权限错误和必需表缺失均报错', true);
	});
}

async function testParsedCursorWins(): Promise<void> {
	console.log('\n=== 解析快照游标不能被规划游标冒进');
	await withFixture(async (root) => {
		const adapter = new OpencodeAdapter();
		const [file] = await adapter.listSources(root);
		const parsed = await adapter.parse(file, CTX);
		assert.ok(parsed?.cursor);
		const originalCursor = adapter.cursorOf.bind(adapter);
		adapter.cursorOf = async (source) => ({ ...await originalCursor(source), mtimeMs: 9_999_999_999_999 });
		const pool = { concurrency: 1, parse: async (job: { file: string }) => adapter.parse(job.file, CTX) };
		const result = await runSync(emptyIndex(), settingsFor(root), [adapter], undefined, undefined, { pool: pool as any });
		assert.deepEqual(result.index.cursors[file], parsed.cursor);
		assert.notEqual(result.index.cursors[file].mtimeMs, 9_999_999_999_999);
		check('worker 返回快照游标优先于规划游标', true);
		adapter.cursorOf = originalCursor;
		// Model a previous build's advanced-but-incomplete index: no timestamp change.
		for (const cursor of Object.values(result.index.cursors)) cursor.size = 0;
		result.index.prompts = [];
		for (const session of Object.values(result.index.sessions)) session.promptCount = 0;
		const repaired = await runSync(result.index, settingsFor(root), [adapter]);
		assert.equal(repaired.report.changedFiles, 2);
		assert.equal(repaired.index.prompts.length, 3);
		assert.equal((await runSync(repaired.index, settingsFor(root), [adapter])).report.changedFiles, 0);
		check('旧格式游标一次性重解析，可恢复曾被锁住的指令', true);
	});
}

async function testRealDataIfPresent(): Promise<void> {
	if (process.argv.includes('--fixtures-only')) return;
	console.log('\n=== 本机真实数据（存在时）');
	const adapter = new OpencodeAdapter();
	if (!(await adapter.available(adapter.defaultRoot()))) {
		console.log('  跳过：没有 opencode.db');
		return;
	}
	const files = await adapter.listSources(adapter.defaultRoot());
	let prompts = 0;
	let sessions = 0;
	for (const file of files) {
		const parsed = await adapter.parse(file, CTX);
		if (!parsed) continue;
		sessions += 1;
		prompts += parsed.prompts.length;
	}
	console.log(`  会话 ${sessions}，指令 ${prompts}`);
	check('真实库可读', files.length > 0, `${files.length}`);
}

async function main(): Promise<void> {
	await testListSources();
	await testParse();
	await testNonTextPartsIgnored();
	await testGlobalProjectPath();
	await testPerSessionCursor();
	await testEndToEnd();
	await testWalIsReplayed();
	await testLiveWalCache();
	await testParsedCursorWins();
	await testSnapshotFailures();
	await testRealDataIfPresent();

	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	if (failures > 0) process.exitCode = 1;
}

void main().catch((err) => {
	console.error(err);
	process.exit(1);
});
