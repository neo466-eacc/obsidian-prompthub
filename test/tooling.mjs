/** Keep the scanner's Node restriction checks effective with the patched matcher. */
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';
import nodePlugin from 'eslint-plugin-n';

const lint = new ESLint({ overrideConfigFile: true, overrideConfig: [{
	files: ['**/*.js'], plugins: { n: nodePlugin }, rules: {
		'n/no-restricted-import': ['error', [{ name: ['node:*', '!node:path'] }]],
	},
}] });
for (const [source, count] of [
	['import fs from "node:fs";', 1],
	['import path from "node:path";', 0],
	['import fs from "fs";', 0],
]) {
	const [result] = await lint.lintText(source, { filePath: 'matcher-check.js' });
	assert.equal(result.errorCount, count);
	if (count) assert.equal(result.messages[0].ruleId, 'n/no-restricted-import');
}
console.log('PASS patched development matcher retains positive and negative glob restrictions');

// CI stays fixture-only and cannot create a release or write repository contents.
const { readFileSync } = await import('node:fs');
const { default: yaml } = await import('js-yaml');
const workflow = yaml.load(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
assert.equal(workflow.permissions.contents, 'read');
assert.deepEqual(workflow.jobs.fixtures.strategy.matrix.os, ['ubuntu-latest', 'windows-latest', 'macos-latest']);
for (const job of Object.values(workflow.jobs)) {
	for (const step of job.steps) {
		if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
		assert.notEqual(step.with?.mode, 'release');
		if (step.run) assert.ok(!/^npm (?:test|run test:real)$/.test(step.run));
	}
}
assert.equal(workflow.jobs.obsidian.steps[1].with['scanner-lint'], 'true');
assert.equal(workflow.jobs.obsidian.steps[1].with.strict, 'true');
console.log('PASS CI uses pinned actions, read-only permissions, fixtures and PR-only scanning');

assert.ok(workflow.jobs.package.steps.some((step) => step.run === 'npm run package'));
const buildConfig = readFileSync(new URL('../esbuild.config.mjs', import.meta.url), 'utf8');
assert.ok(buildConfig.includes("outfile: 'dist/parse-worker.js'"));
console.log('PASS CI validates community-install artifacts and keeps generated worker outside source scanning');

const configuredLint = new ESLint();
assert.equal(await configuredLint.isPathIgnored('dist/parse-worker.js'), true);
assert.equal(await configuredLint.isPathIgnored('src/core/parse-worker.ts'), false);
console.log('PASS generated diagnostics are excluded while worker source remains linted');

// npm 11 needs these nested resolutions represented in a v3 lockfile to accept npm ci.
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
for (const parent of ['@eslint/config-array', '@eslint/eslintrc', '@typescript-eslint/typescript-estree']) {
	for (const child of ['minimatch', 'brace-expansion', 'balanced-match']) {
		const entry = lock.packages[`node_modules/${parent}/node_modules/${child}`];
		assert.ok(entry?.version && entry.integrity, `Missing install resolution: ${parent}/${child}`);
	}
}
console.log('PASS lockfile records complete nested matcher resolutions for npm ci');

// Different official rule versions share this generated cache but not its schema.
const { promises: fs } = await import('node:fs');
const { default: os } = await import('node:os');
const { default: path } = await import('node:path');
const { prepareObsidianReview } = await import('../scripts/prepare-obsidian-review.mjs');
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'prompthub-review-cache-'));
try {
	const folder = path.join(sandbox, 'node_modules/.cache/eslint-plugin-obsidianmd');
	await fs.mkdir(folder, { recursive: true });
	const cache = path.join(folder, 'since-map.json'), unrelated = path.join(folder, 'keep.txt');
	await fs.writeFile(cache, JSON.stringify({ format: 2, entries: [['Workspace.getMostRecentLeaf', [[1, '0.15.0']]]] }));
	await fs.writeFile(unrelated, 'preserve');
	assert.equal(await prepareObsidianReview(sandbox), true);
	assert.equal(await prepareObsidianReview(sandbox), false);
	assert.equal(await fs.readFile(unrelated, 'utf8'), 'preserve');
} finally { await fs.rm(sandbox, { recursive: true, force: true }); }
console.log('PASS review preparation removes only the incompatible generated cache, without suppressing rules');
