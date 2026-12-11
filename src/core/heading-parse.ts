/**
 * Minimal ATX heading scanner.
 *
 * Used by the outline rail as a fallback when `metadataCache` has nothing for
 * the active file - which happens for notes that were only just opened, or
 * whose metadata went stale after an external sync. Relying on the cache alone
 * made the outline look like it "only works in some folders".
 *
 * Kept free of Obsidian imports so it can be unit tested directly.
 */

export interface HeadingRow {
	text: string;
	level: number;
	line: number;
}

/**
 * Pick `count` items spread evenly across the list, keeping both ends.
 *
 * Used when a note has far more headings than the rail can draw: showing the
 * first N would cluster every tick at the top and misrepresent the note, while
 * even sampling keeps the ticks distributed the way the headings are.
 */
export function sampleEvenly<T>(items: T[], count: number): T[] {
	if (count <= 0 || items.length === 0) return [];
	if (items.length <= count) return items.slice();
	if (count === 1) return [items[0]];

	const step = (items.length - 1) / (count - 1);
	return Array.from({ length: count }, (_, i) => items[Math.round(i * step)]);
}

/**
 * Skips fenced code blocks, because a `##` inside a prompt body is prompt text,
 * not a heading. PromptHub notes are full of those.
 */
export function parseHeadingsFromText(text: string): HeadingRow[] {
	const rows: HeadingRow[] = [];
	const lines = text.split('\n');
	let inFence = false;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];

		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;

		// CommonMark allows up to three leading spaces, and requires a space after
		// the hashes; `#tag` is not a heading.
		const match = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
		if (match) {
			rows.push({ text: match[2], level: match[1].length, line: i });
		}
	}

	return rows;
}
