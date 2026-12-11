import { AntigravityAdapter } from './antigravity';
import { ClaudeCodeAdapter } from './claude';
import { CodexAdapter } from './codex';
import { CursorAdapter } from './cursor';
import { WorkBuddyAdapter } from './workbuddy';
import { OpencodeAdapter } from './opencode';
import type { Adapter } from './types';
import type { PlatformId } from '../types';

/**
 * The adapters this build ships with.
 *
 * Adding a platform means adding an adapter and an entry in
 * `PLATFORM_SETTINGS` - nothing here, and nothing in the sync loop.
 */
const ADAPTERS: Adapter[] = [
	new CodexAdapter(),
	new ClaudeCodeAdapter(),
	new AntigravityAdapter(),
	new CursorAdapter(),
	new WorkBuddyAdapter(),
	new OpencodeAdapter(),
];

export function allAdapters(): Adapter[] {
	return ADAPTERS;
}

export function getAdapter(id: PlatformId): Adapter | undefined {
	return ADAPTERS.find((a) => a.id === id);
}

export type { Adapter, ParsedSession, ParseContext, ParseStats } from './types';
