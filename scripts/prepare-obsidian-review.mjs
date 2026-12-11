import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Older official scanners read the newer rule's cache as strings and crash. */
export async function prepareObsidianReview(root = process.cwd()) {
	const cache = path.join(root, 'node_modules', '.cache', 'eslint-plugin-obsidianmd', 'since-map.json');
	try {
		// Generated cache only. No rules, declarations or source files are changed.
		await fs.unlink(cache);
		return true;
	} catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	console.log(await prepareObsidianReview() ? 'Cleared generated Obsidian API cache for a fresh review.' : 'Obsidian API cache is already clean.');
}
