/**
 * End-to-end harness: real adapters + real index + a filesystem-backed vault
 * adapter, so the whole pipeline can be exercised outside Obsidian.
 */
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { allAdapters } from '../src/adapters/registry';
import { emptyIndex } from '../src/core/store';
import { runSync } from '../src/core/sync';
import { writeMirror } from '../src/core/markdown';
import { DEFAULT_SETTINGS } from '../src/types';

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

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

async function main() {
	const vault = path.join(os.tmpdir(), `prompthub-test-${Date.now()}`);
	mkdirSync(vault, { recursive: true });

	const settings = {
		...DEFAULT_SETTINGS,
		codexRoot: path.join(os.homedir(), '.codex'),
		claudeRoot: path.join(os.homedir(), '.claude'),
		outputFolder: 'PromptHub',
	};

	const adapter = new MockAdapter(vault);

	const t0 = Date.now();
	const { index, report } = await runSync(emptyIndex(), settings, allAdapters());
	const t1 = Date.now();
	const mirror = await writeMirror(adapter, index, settings);
	const t2 = Date.now();

	console.log('=== sync report');
	console.log(`  duration       ${report.durationMs} ms (wall ${t1 - t0} ms)`);
	console.log(`  sessions       ${report.sessions}`);
	console.log(`  prompts        ${report.prompts}`);
	console.log(`  changed files  ${report.changedFiles}`);
	console.log(`  failures       ${report.failures.length}`);
	for (const f of report.failures.slice(0, 5)) console.log(`    - ${path.basename(f.file)}: ${f.reason}`);
	for (const p of report.platforms) {
		console.log(`  ${p.label}: available=${p.available} files=${p.files} changed=${p.changed} prompts=${p.prompts}`);
	}

	console.log('\n=== mirror');
	console.log(`  written=${mirror.written} unchanged=${mirror.unchanged} removed=${mirror.removed} errors=${mirror.errors.length} (${t2 - t1} ms)`);
	for (const e of mirror.errors.slice(0, 3)) console.log(`    ! ${e}`);

	const files = walk(path.join(vault, 'PromptHub'));
	console.log(`  files on disk: ${files.length}`);
	const indexBytes = JSON.stringify(index).length;
	console.log(`  index.json size: ${(indexBytes / 1024).toFixed(0)} KB`);

	console.log('\n=== projects (top 6)');
	const byProject = new Map<string, number>();
	for (const p of index.prompts) byProject.set(p.projectName, (byProject.get(p.projectName) ?? 0) + 1);
	for (const [name, count] of [...byProject.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
		console.log(`  ${name}: ${count}`);
	}

	console.log('\n=== sample note');
	const sample = files.find((f) => f.includes('Codex')) ?? files[0];
	console.log(`  path: ${sample.replace(vault + '/', '')}`);
	const content = readFileSync(sample, 'utf8');
	console.log('  ---8<---');
	console.log(
		content
			.split('\n')
			.slice(0, 34)
			.map((l) => `  ${l}`)
			.join('\n'),
	);
	console.log('  ---8<---');

	// idempotency: a second sync must not rewrite anything
	const second = await runSync(index, settings, allAdapters());
	const mirror2 = await writeMirror(adapter, second.index, settings);
	console.log('\n=== idempotency');
	console.log(`  changed files on 2nd run: ${second.report.changedFiles}`);
	console.log(`  written=${mirror2.written} unchanged=${mirror2.unchanged} removed=${mirror2.removed}`);

	rmSync(vault, { recursive: true, force: true });
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
