/** Deterministic cold start, warm restart and failed-mirror recovery. No personal vaults. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexAdapter } from '../src/adapters/codex';
import { runSync } from '../src/core/sync';
import { writeMirror } from '../src/core/markdown';
import { IndexStore, emptyIndex } from '../src/core/store';
import { DEFAULT_SETTINGS, disableAllPlatforms } from '../src/types';

async function main() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-startup-'));
	try {
		const root = path.join(dir, 'codex'), source = path.join(root, 'sessions', 'rollout-startup.jsonl');
		await fs.mkdir(path.dirname(source), { recursive: true });
		const row = (message: string) => JSON.stringify({ type: 'event_msg', timestamp: 1700000000000, payload: { type: 'user_message', message } });
		await fs.writeFile(source, JSON.stringify({ type: 'session_meta', payload: { id: 'startup', cwd: '/demo' } }) + '\n' + row('启动归档测试') + '\n');
		const settings = { ...disableAllPlatforms(DEFAULT_SETTINGS), enableCodex: true, codexRoot: root };
		const files = new Map<string, string>(); let attemptedWrites = 0, failWrites = false;
		const adapter = { exists: async (p: string) => files.has(p), mkdir: async () => {}, read: async (p: string) => files.get(p)!,
			write: async (p: string, text: string) => { attemptedWrites++; if (failWrites) throw new Error('fixture write failure'); files.set(p, text); } };
		const storage = path.join(dir, 'index');
		const cold = await runSync(emptyIndex(), settings, [new CodexAdapter()]);
		const first = await writeMirror(adapter, cold.index, settings);
		assert.equal(cold.report.failures.length, 0); assert.equal(first.errors.length, 0); assert.equal(first.written, 1);
		await new IndexStore(storage).save(cold.index);

		attemptedWrites = 0;
		const loaded = await new IndexStore(storage).load();
		const warm = await runSync(loaded, settings, [new CodexAdapter()]);
		const unchanged = await writeMirror(adapter, warm.index, settings);
		assert.equal(warm.report.changedFiles, 0); assert.equal(warm.report.failures.length, 0);
		assert.equal(unchanged.errors.length, 0); assert.equal(unchanged.unchanged, 1); assert.equal(attemptedWrites, 0);
		assert.equal(warm.index.prompts.length, 1);

		await fs.appendFile(source, row('新增指令仍需归档') + '\n');
		await runSync(loaded, settings, [new CodexAdapter()]); failWrites = true;
		const failed = await writeMirror(adapter, loaded, settings);
		assert.equal(failed.errors.length, 1); assert.equal(failed.written, 0);
		await new IndexStore(storage).save(loaded);
		const recovered = await new IndexStore(storage).load();
		assert.ok(recovered.pendingMirrors?.['codex:startup']); assert.equal(recovered.prompts.length, 2);
		failWrites = false;
		const retry = await writeMirror(adapter, recovered, settings);
		assert.equal(retry.errors.length, 0); assert.equal(retry.written, 1); assert.deepEqual(recovered.pendingMirrors, {});
		assert.ok([...files.values()][0].includes('新增指令仍需归档'));
		console.log('PASS cold start, zero-write warm restart, persisted mirror failure and recovery');
	} finally { await fs.rm(dir, { recursive: true, force: true }); }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
