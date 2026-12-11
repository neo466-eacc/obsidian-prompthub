/**
 * Standalone parser harness - runs outside Obsidian against real local data.
 * Build: npx esbuild test/entry.ts --bundle --platform=node --format=cjs --outfile=test/dist/entry.cjs
 * Run:   node test/dist/entry.cjs
 */
import { allAdapters } from '../src/adapters/registry';
import { cleanPrompt } from '../src/core/clean';

const ctx = { clean: { redact: true }, maxFileMb: 1024 };

async function main() {
	const verbose = process.argv.includes('--verbose');

	for (const adapter of allAdapters()) {
		const root = adapter.defaultRoot();
		const ok = await adapter.available(root);
		console.log(`\n=== ${adapter.label}  root=${root}  available=${ok}`);
		if (!ok) continue;

		const files = await adapter.listSources(root);
		console.log(`    source files: ${files.length}`);

		let totalPrompts = 0;
		let totalLines = 0;
		let accepted = 0;
		let rejected = 0;
		const reasons: Record<string, number> = {};
		const projects = new Map<string, number>();
		let failures = 0;
		const samples: string[] = [];

		for (const file of files) {
			let parsed;
			try {
				parsed = await adapter.parse(file, ctx);
			} catch (err) {
				failures += 1;
				if (verbose) console.log(`    FAIL ${file}: ${(err as Error).message}`);
				continue;
			}
			if (!parsed) {
				failures += 1;
				continue;
			}
			totalPrompts += parsed.prompts.length;
			totalLines += parsed.stats.lines;
			accepted += parsed.stats.accepted;
			rejected += parsed.stats.rejected;
			for (const [k, v] of Object.entries(parsed.stats.rejectReasons)) {
				reasons[k] = (reasons[k] ?? 0) + v;
			}
			const label = parsed.projectLabel || parsed.projectPath || 'unknown';
			projects.set(label, (projects.get(label) ?? 0) + parsed.prompts.length);

			if (verbose && parsed.prompts.length > 0 && samples.length < 6) {
				const p = parsed.prompts[0];
				samples.push(`      [${label}] ${p.text.slice(0, 90).replace(/\n/g, ' | ')}`);
			}
		}

		console.log(`    lines=${totalLines}  accepted=${accepted}  rejected=${rejected}  prompts=${totalPrompts}  parseFailures=${failures}`);
		console.log(`    reject reasons: ${JSON.stringify(reasons)}`);
		console.log(`    projects: ${projects.size}`);
		for (const [k, v] of [...projects.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
			console.log(`      - ${k}: ${v}`);
		}
		if (samples.length) {
			console.log('    samples:');
			for (const s of samples) console.log(s);
		}
	}

	// Focused cleaning assertions against known-real wrapper shapes.
	console.log('\n=== cleaning checks');
	const cases: Array<[string, boolean]> = [
		['<ide_opened_file>The user opened the file /a/b.md in the IDE.</ide_opened_file>帮我重构一下索引层', false],
		['<ide_selection>The user selected lines 1-2 from /a.md</ide_selection>继续', false],
		['# AGENTS.md instructions for /Users/example/x\n\n<INSTRUCTIONS>\nhello\n</INSTRUCTIONS>', true],
		['/context', true],
		['/model', true],
		['[Pasted text #1 +5 lines]', true],
		['<system-reminder>internal note</system-reminder>', true],
		['继续', false],
		['<recommended_plugins>Here is a list of plugins that are available', true],
		['<div class="x">粘贴的代码片段</div>', false],
		['把 api_key = "abcdefghijklmnopqrst" 换成环境变量', false],
	];

	let pass = 0;
	for (const [input, shouldDrop] of cases) {
		const r = cleanPrompt(input, { redact: true });
		const ok = r.dropped === shouldDrop;
		if (ok) pass += 1;
		console.log(`  ${ok ? 'PASS' : 'FAIL'}  drop=${r.dropped}  ${JSON.stringify(input.slice(0, 46))} -> ${JSON.stringify(r.text.slice(0, 60))}`);
	}
	console.log(`  ${pass}/${cases.length} passed`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
