import { PLATFORM_LABEL, type IndexData, type PlatformId, type PromptRecord, type SessionRecord } from '../types';

export type PlatformFilter = 'all' | PlatformId;
export interface ProjectGroup {
	key: string;
	name: string;
	projectPath: string;
	sessions: Array<{ session: SessionRecord; prompts: PromptRecord[] }>;
	promptCount: number;
	lastActive: number;
}

/** One selectable platform filter, with the number of prompts behind it. */
export interface PlatformFilterItem {
	id: PlatformFilter;
	label: string;
	count: number;
}

/**
 * What the filter row should render.
 *
 * The sidebar is a fixed-width column, so a row of chips costs width in
 * proportion to how many platforms exist - and that number only grows. Past a
 * few platforms the row stops fitting and the last chip gets clipped, so the
 * row is swapped for a single button that opens a menu: from then on the width
 * is constant no matter how many adapters are added.
 */
export type PlatformFilterModel =
	| { kind: 'chips'; items: PlatformFilterItem[] }
	| { kind: 'menu'; items: PlatformFilterItem[] };

/**
 * Beyond this many platforms the chip row no longer fits a default sidebar.
 *
 * Measured with the counts removed from the chips: `全部 / Codex / Claude Code
 * / Antigravity` is roughly 280px, which fits a ~300px sidebar; adding a fifth
 * chip pushes it past 380px. The constant is about width, not a preference.
 */
export const CHIP_ROW_MAX_PLATFORMS = 3;

/**
 * Prompt count per platform, in a single pass.
 *
 * This used to run one `filter` per platform, which is O(platforms x prompts).
 * With 3000+ prompts and a repaint on every keystroke in the search box, that
 * was four full scans per character typed.
 *
 * Prompts whose platform is not in `order` still count toward `all` - they are
 * in the index, so the total must include them even though no chip exists.
 */
export function countPromptsByPlatform(index: IndexData, order: PlatformId[]): Map<PlatformFilter, number> {
	const counts = new Map<PlatformFilter, number>();
	counts.set('all', index.prompts.length);
	for (const id of order) counts.set(id, 0);
	for (const prompt of index.prompts) {
		const current = counts.get(prompt.platform);
		if (current !== undefined) counts.set(prompt.platform, current + 1);
	}
	return counts;
}

/** Build the filter row model. Pure: no DOM, no Obsidian, no mutation. */
export function buildPlatformFilter(index: IndexData, order: PlatformId[]): PlatformFilterModel {
	const counts = countPromptsByPlatform(index, order);
	const items: PlatformFilterItem[] = [
		{ id: 'all', label: '全部', count: counts.get('all') ?? 0 },
		...order.map((id) => ({ id, label: PLATFORM_LABEL[id] ?? id, count: counts.get(id) ?? 0 })),
	];
	return order.length > CHIP_ROW_MAX_PLATFORMS ? { kind: 'menu', items } : { kind: 'chips', items };
}

export function filterPrompts(index: IndexData, platform: PlatformFilter, query: string): PromptRecord[] {
	const needle = query.trim().toLowerCase();
	return index.prompts.filter((p) => (platform === 'all' || p.platform === platform) &&
		(!needle || p.text.toLowerCase().includes(needle)) && !!index.sessions[`${p.platform}:${p.sessionId}`]);
}

/** Pure selectors: no Obsidian, DOM, plugin instance or mutation of the source index. */
export function buildProjectGroups(index: IndexData, platform: PlatformFilter, query: string): ProjectGroup[] {
	const groups = new Map<string, ProjectGroup>();
	const bySession = new Map<string, PromptRecord[]>();
	for (const prompt of filterPrompts(index, platform, query)) {
		const key = `${prompt.platform}:${prompt.sessionId}`;
		const bucket = bySession.get(key) ?? [];
		bucket.push(prompt);
		bySession.set(key, bucket);
	}
	for (const [key, prompts] of bySession) {
		const session = index.sessions[key];
		const groupKey = session.projectPath || `name:${session.projectName}`;
		let group = groups.get(groupKey);
		if (!group) {
			group = { key: groupKey, name: session.projectName, projectPath: session.projectPath,
				sessions: [], promptCount: 0, lastActive: 0 };
			groups.set(groupKey, group);
		}
		prompts.sort((a, b) => a.seq - b.seq);
		group.sessions.push({ session, prompts });
		group.promptCount += prompts.length;
		group.lastActive = Math.max(group.lastActive, session.endedAt || session.startedAt);
	}
	const list = [...groups.values()].sort((a, b) => b.lastActive - a.lastActive);
	for (const group of list) group.sessions.sort((a, b) =>
		(b.session.endedAt || b.session.startedAt) - (a.session.endedAt || a.session.startedAt));
	return list;
}

export function recentPrompts(index: IndexData, platform: PlatformFilter, query: string, limit: number): PromptRecord[] {
	const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
	return filterPrompts(index, platform, query).sort((a, b) => b.createdAt - a.createdAt).slice(0, max);
}
