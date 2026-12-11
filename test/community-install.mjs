/** Exercise the actual production bundle with only community-install assets. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-community-'));
let pool;
try {
	for (const file of ['main.js', 'manifest.json', 'styles.css']) await fs.copyFile(path.join(root, file), path.join(dir, file));
	await assert.rejects(fs.access(path.join(dir, 'parse-worker.js')));
	const originalLoad = Module._load;
	class Plugin { constructor(app, manifest) { this.app = app; this.manifest = manifest; } }
	let PromptHub;
	try {
		Module._load = function (id, ...args) {
			if (id === 'obsidian') return { Plugin, ItemView: class {}, Modal: class {}, PluginSettingTab: class {}, Notice: class {} };
			return originalLoad.call(this, id, ...args);
		};
		PromptHub = createRequire(import.meta.url)(path.join(dir, 'main.js')).default;
	} finally { Module._load = originalLoad; }
	const plugin = new PromptHub({}, {});
	plugin.refreshPool();
	await plugin.operations.run(async () => {});
	pool = plugin.pool;
	assert.ok(pool);
	const source = path.join(dir, '中文 空格.jsonl');
	const raw = [JSON.stringify({ type: 'session_meta', payload: { id: 'community', cwd: '/test' } }),
		JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'community install worker works' } })].join('\n');
	await fs.writeFile(source, raw);
	const parsed = await pool.parse({ file: source, platform: 'codex' }, { clean: { redact: true }, maxFileMb: 1 });
	assert.equal(parsed.sessionId, 'community');
	assert.equal(parsed.prompts[0].text, 'community install worker works');
	assert.equal(pool.enabled, true);
	assert.equal(await fs.readFile(source, 'utf8'), raw);
	console.log('PASS community three-file install parses in a worker without a sidecar');
} finally {
	await pool?.dispose();
	await fs.rm(dir, { recursive: true, force: true });
}
