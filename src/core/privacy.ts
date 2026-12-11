import type { IndexData, PromptRecord } from '../types';
import { deriveTitle, redactSecrets } from './clean';
import { promptId } from './hash';

/** Reapply privacy to collected assets, even when their sources no longer exist. */
export function redactIndex(index: IndexData, minChars: number): boolean {
	let changed = false;
	const buckets = new Map<string, PromptRecord[]>();
	for (const prompt of index.prompts) {
		const key = `${prompt.platform}:${prompt.sessionId}`;
		const bucket = buckets.get(key) ?? [];
		bucket.push(prompt);
		buckets.set(key, bucket);
	}
	// Locators (sourceFile, projectPath, session IDs, cursor keys) must remain
	// exact for re-reading and grouping. Scrub labels, never mutate file targets.
	for (const prompt of index.prompts) {
		const label = redactSecrets(prompt.projectName);
		if (label !== prompt.projectName) { prompt.projectName = label; changed = true; }
	}
	const prompts: PromptRecord[] = [];
	for (const [key, bucket] of buckets) {
		const needsRedaction = bucket.some((p) => redactSecrets(p.text) !== p.text);
		if (!needsRedaction) { prompts.push(...bucket); continue; }
		changed = true;
		const seen = new Set<string>();
		const records: PromptRecord[] = [];
		for (const prompt of [...bucket].sort((a, b) => a.seq - b.seq)) {
			const text = redactSecrets(prompt.text);
			if (seen.has(text)) continue;
			seen.add(text);
			records.push({ ...prompt, text, id: promptId(prompt.platform, prompt.sessionId, text),
				seq: records.length + 1, short: text.length < minChars });
		}
		prompts.push(...records);
		const session = index.sessions[key];
		if (session) {
			session.title = deriveTitle(records[0].text);
			session.promptCount = records.length;
			session.updatedAt = Date.now();
		}
	}
	if (changed) index.prompts = prompts;
	for (const session of Object.values(index.sessions)) {
		for (const field of ['title', 'projectName', 'provider', 'model'] as const) {
			const value = session[field];
			if (typeof value !== 'string') continue;
			const redacted = redactSecrets(value);
			if (redacted !== value) { session[field] = redacted; changed = true; }
		}
	}
	for (const [key, reason] of Object.entries(index.pendingMirrors ?? {})) {
		const redacted = redactSecrets(reason);
		if (reason !== redacted) { index.pendingMirrors![key] = redacted; changed = true; }
	}
	return changed;
}

/** Backups point at the scrubbed filenames, without retaining the old title in a path. */
export function redactBackup(index: IndexData, minChars: number): void {
	redactIndex(index, minChars);
	for (const key of Object.keys(index.mirror)) index.mirror[key] = redactedMirrorPath(index.mirror[key]);
	for (const session of Object.values(index.sessions)) {
		if (session.mirrorPath) session.mirrorPath = redactedMirrorPath(session.mirrorPath);
	}
}

/** A redaction marker must also be a legal filename on Windows. */
export function redactedMirrorPath(path: string): string {
	const redacted = redactSecrets(path);
	return redacted === path ? path : redacted.replace(/\*/g, '_');
}
