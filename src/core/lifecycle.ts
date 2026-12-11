/** A reload evaluates a fresh bundle. Keep the handoff barrier on the host. */
const key = Symbol.for('prompthub.pending-shutdowns');
const fallback = new Map<string, Promise<void>>();
function shutdowns(): Map<string, Promise<void>> {
	if (typeof window === 'undefined') return fallback;
	const host = window as unknown as Window & { [name: symbol]: Map<string, Promise<void>> | undefined };
	return host[key] ??= new Map<string, Promise<void>>();
}

export function trackShutdown(path: string, operation: Promise<void>): Promise<void> {
	const state = shutdowns();
	const previous = state.get(path) ?? Promise.resolve();
	const pending = Promise.all([previous, operation]).then(() => {}).finally(() => {
		if (state.get(path) === pending) state.delete(path);
	});
	state.set(path, pending);
	return pending;
}

export async function waitForShutdown(path: string): Promise<void> {
	const state = shutdowns();
	// Capture the predecessor before this instance can publish its own drain.
	// Re-reading the map after an await can make a cancelled load await itself.
	await state.get(path);
}
