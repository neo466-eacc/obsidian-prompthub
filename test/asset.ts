/**
 * Asset-library semantics (v0.2.1).
 *
 * The invariant under test: PromptHub never deletes collected prompts or notes
 * on its own. A conversation vanishing from the agent may only *mark* data as
 * orphaned; removal requires an explicit user command.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { allAdapters } from '../src/adapters/registry';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { writeMirror } from '../src/core/markdown';
import { DEFAULT_SETTINGS } from '../src/types';
import type { IndexData, SessionRecord } from '../src/types';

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

const INDEX_PATH = process.env.PROMPTHUB_TEST_INDEX ?? '';
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const countPlatform = (i: IndexData, p: string) => Object.values(i.sessions).filter((s) => s.platform === p).length;
const promptsOf = (i: IndexData, p: string) => i.prompts.filter((x) => x.platform === p).length;

async function testPlatformToggle(): Promise<void> {
	console.log('\n=== 关闭平台开关');
	if (!existsSync(INDEX_PATH)) {
		console.log('  跳过：找不到真实索引');
		return;
	}
	const base = JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as IndexData;
	const before = countPlatform(base, 'codex');

	const { index: after } = await runSync(
		clone(base),
		{ ...DEFAULT_SETTINGS, enableCodex: false },
		allAdapters(),
	);

	check('会话未被删除', countPlatform(after, 'codex') === before, `${before} → ${countPlatform(after, 'codex')}`);
	// Scoped to Codex on purpose: other platforms are scanned normally in the
	// same run and may legitimately add prompts, which says nothing about
	// whether disabling Codex destroyed Codex history.
	check(
		'指令未被删除',
		promptsOf(after, 'codex') === promptsOf(base, 'codex'),
		`${promptsOf(base, 'codex')} → ${promptsOf(after, 'codex')}`,
	);
	const orphaned = Object.values(after.sessions).filter((s) => s.orphaned).length;
	check('未被误标为失效', orphaned === 0, `orphaned=${orphaned}`);
}

async function testOrphanMarking(): Promise<void> {
	console.log('\n=== 源会话被删除');
	if (!existsSync(INDEX_PATH)) {
		console.log('  跳过：找不到真实索引');
		return;
	}
	const index = clone(JSON.parse(readFileSync(INDEX_PATH, 'utf8')) as IndexData);

	const ghostFile = path.join(
		os.homedir(),
		'.codex/sessions/2020/01/01/rollout-ghost-00000000-0000-0000-0000-000000000000.jsonl',
	);
	const key = 'codex:ghost-session';
	const ghost: SessionRecord = {
		id: key,
		platform: 'codex',
		sessionId: 'ghost-session',
		title: '幽灵会话',
		projectPath: '/tmp/demo',
		projectName: 'demo',
		startedAt: Date.now(),
		endedAt: Date.now(),
		promptCount: 1,
		sourceFile: ghostFile,
		updatedAt: Date.now(),
	};
	index.sessions[key] = ghost;
	index.prompts.push({
		id: 'ghost-prompt',
		platform: 'codex',
		sessionId: 'ghost-session',
		projectPath: '/tmp/demo',
		projectName: 'demo',
		text: '这条指令的源会话已经不存在了，但它应该留下来',
		createdAt: Date.now(),
		seq: 1,
		short: false,
	});

	const { index: after } = await runSync(index, { ...DEFAULT_SETTINGS }, allAdapters());
	check('会话仍存在', key in after.sessions);
	check('被标记为失效', after.sessions[key]?.orphaned === true);
	check('指令仍存在', after.prompts.some((p) => p.id === 'ghost-prompt'));

	const { index: again } = await runSync(clone(after), { ...DEFAULT_SETTINGS }, allAdapters());
	check('二次同步仍保留', key in again.sessions && again.sessions[key].orphaned === true);
}

async function testMirrorKeepsNotes(): Promise<void> {
	console.log('\n=== 镜像不自动删笔记');
	const vault = path.join(os.tmpdir(), `ph-asset-${Date.now()}`);
	mkdirSync(vault, { recursive: true });
	const adapter = new MockAdapter(vault);

	const notePath = 'PromptHub/Codex/demo/2026-01-01 旧会话 [abcdef].md';
	await adapter.write(notePath, '---\nprompthub: true\n---\n\n# 旧会话\n');

	const index = emptyIndex();
	index.mirror['codex:gone'] = notePath;

	const result = await writeMirror(adapter, index, {
		...DEFAULT_SETTINGS,
		outputFolder: 'PromptHub',
	});

	check('无主笔记仍在磁盘上', existsSync(path.join(vault, notePath)));
	check('未报告删除', result.removed === 0, `removed=${result.removed}`);
	check('mirror 映射被保留', index.mirror['codex:gone'] === notePath);

	rmSync(vault, { recursive: true, force: true });
}

async function testOrphanFrontmatter(): Promise<void> {
	console.log('\n=== 失效会话的笔记标记');
	const vault = path.join(os.tmpdir(), `ph-fm-${Date.now()}`);
	mkdirSync(vault, { recursive: true });
	const adapter = new MockAdapter(vault);

	const index = emptyIndex();
	const key = 'codex:orphan-1';
	index.sessions[key] = {
		id: key,
		platform: 'codex',
		sessionId: 'orphan-1',
		title: '被删除的会话',
		projectPath: '/tmp/demo',
		projectName: 'demo',
		startedAt: Date.now(),
		endedAt: Date.now(),
		promptCount: 1,
		sourceFile: '/tmp/demo/rollout.jsonl',
		orphaned: true,
		orphanedAt: Date.now(),
		updatedAt: Date.now(),
	};
	index.prompts.push({
		id: 'p1',
		platform: 'codex',
		sessionId: 'orphan-1',
		projectPath: '/tmp/demo',
		projectName: 'demo',
		text: '保留我',
		createdAt: Date.now(),
		seq: 1,
		short: false,
	});

	await writeMirror(adapter, index, { ...DEFAULT_SETTINGS, outputFolder: 'PromptHub' });
	const written = index.mirror[key];
	const content = await adapter.read(written);

	check('frontmatter 含 orphaned', /^orphaned: true$/m.test(content));
	check('正文含失效提示', content.includes('源会话已不存在'));
	check('指令正文保留', content.includes('保留我'));

	rmSync(vault, { recursive: true, force: true });
}

async function main() {
	await testPlatformToggle();
	await testOrphanMarking();
	await testMirrorKeepsNotes();
	await testOrphanFrontmatter();
	console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
	if (failures > 0) process.exit(1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
