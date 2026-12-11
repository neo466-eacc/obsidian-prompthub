import type { ParsedSession } from './types';

/**
 * Merge parsed sessions that turn out to be the same conversation.
 *
 * One conversation can reach the index from more than one place: a rotated
 * rollout, a transcript split across files, or a file that changed while its
 * sibling did not. Prompts are concatenated, de-duplicated by text, and ordered
 * by time so the merged session looks exactly like one parsed in a single pass.
 *
 * This lives outside `registry.ts` on purpose. `registry` instantiates the
 * three concrete adapters, and importing it pulls all of them - plus the SQLite
 * reader and the decompression layer - into whatever asked for this one pure
 * function. `core/sync.ts` needs the merge, not the adapters.
 */
export function combineParsed(parts: ParsedSession[]): ParsedSession | null {
	if (parts.length === 0) return null;
	if (parts.length === 1) return parts[0];

	const first = parts[0];
	const seen = new Set<string>();
	const prompts: ParsedSession['prompts'] = [];
	for (const part of parts) {
		for (const prompt of part.prompts) {
			if (seen.has(prompt.text)) continue;
			seen.add(prompt.text);
			prompts.push(prompt);
		}
	}
	prompts.sort((a, b) => a.createdAt - b.createdAt);

	const starts = parts.map((p) => p.startedAt).filter((t) => t > 0);
	return {
		...first,
		startedAt: starts.length ? Math.min(...starts) : first.startedAt,
		prompts,
		provider: first.provider ?? parts.find((p) => p.provider)?.provider,
		providerSource: first.providerSource ?? parts.find((p) => p.providerSource)?.providerSource,
		model: first.model ?? parts.find((p) => p.model)?.model,
		stats: {
			lines: parts.reduce((s, p) => s + p.stats.lines, 0),
			accepted: parts.reduce((s, p) => s + p.stats.accepted, 0),
			rejected: parts.reduce((s, p) => s + p.stats.rejected, 0),
			rejectReasons: {},
		},
	};
}
