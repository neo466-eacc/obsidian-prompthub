import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const artifact = (file) => path.join(root, file === 'parse-worker.js' ? 'dist' : '', file);
const json = (file) => JSON.parse(readFileSync(artifact(file), 'utf8'));
const manifest = json('manifest.json');
const pkg = json('package.json');
const lock = json('package-lock.json');
assert.equal(manifest.id, 'prompthub');
assert.equal(pkg.version, manifest.version);
assert.equal(lock.version, pkg.version);
assert.equal(lock.packages[''].version, pkg.version);
assert.equal(json('versions.json')[pkg.version], manifest.minAppVersion);
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
for (const [version, minimum] of Object.entries(json('versions.json'))) {
	assert.match(version, /^\d+\.\d+\.\d+$/);
	assert.match(minimum, /^\d+\.\d+\.\d+$/);
}

const files = ['main.js', 'parse-worker.js', 'manifest.json', 'styles.css', 'LICENSE', 'THIRD_PARTY_LICENSES.md'].sort();
assert.deepEqual(readdirSync(path.join(root, 'release/prompthub')).sort(), files);
for (const file of files) {
	assert.ok(statSync(path.join(root, 'release/prompthub', file)).size > 0);
	assert.deepEqual(readFileSync(artifact(file)), readFileSync(path.join(root, 'release/prompthub', file)));
}
const zip = path.join(root, 'release', `prompthub-${manifest.version}.zip`);
const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').filter((p) => !p.endsWith('/')).sort();
assert.deepEqual(entries, files.map((file) => `prompthub/${file}`).sort());
for (const file of files) assert.deepEqual(execFileSync('unzip', ['-p', zip, `prompthub/${file}`]), readFileSync(artifact(file)));
assert.ok(!readFileSync(artifact('parse-worker.js'), 'utf8').includes('require("obsidian")'));
// Verify architecture using a non-writing bundle: core sync must not pull platform implementations or Obsidian.
const result = await build({ absWorkingDir: root, entryPoints: ['src/core/sync.ts'], bundle: true, platform: 'node',
	format: 'cjs', write: false, metafile: true, external: ['obsidian'], logLevel: 'silent' });
const inputs = Object.keys(result.metafile.inputs);
assert.ok(!inputs.some((p) => /adapters\/(registry|codex|claude|antigravity|cursor|workbuddy|opencode|parse-pool)\.ts$/.test(p)), inputs.join('\n'));
assert.ok(!result.outputFiles[0].text.includes('require("obsidian")'));
for (const file of ['main.js', 'parse-worker.js']) {
	const bundle = readFileSync(artifact(file), 'utf8');
	assert.ok(bundle.includes('Copyright (c) 2026 Neo'), `${file}: project copyright missing`);
	assert.ok(bundle.includes('Copyright (c) 2020 Arjun Barrett'), `${file}: fzstd attribution missing`);
	assert.ok(bundle.includes('The above copyright notice and this permission notice shall be included'), `${file}: MIT notice missing`);
}
await import('./community-install.mjs');
console.log(`全部通过：v${pkg.version} 版本一致、四文件完整、ZIP 内容一致、worker 独立、核心依赖边界`);
