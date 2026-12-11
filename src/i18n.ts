/**
 * Message language.
 *
 * Deliberately free of Obsidian imports: `core/` uses this for progress text,
 * and `core/` must stay loadable outside Obsidian. The host injects the real
 * language source once, in `main.ts`.
 *
 * Strings are written as Chinese/English pairs at the call site rather than as
 * keys into a table: there are a few dozen of them, the two versions read
 * better side by side, and a missing translation is a compile error instead of
 * a `[missing key]` at runtime.
 */

let pinned: string | null = null;
let resolver: (() => string) | null = null;

/**
 * Point the module at the host's language source.
 *
 * Obsidian's `getLanguage()` only exists since 1.8.7 while this plugin still
 * supports 1.7.2, so the caller passes a function that tolerates its absence.
 */
export function installLanguageResolver(fn: () => string): void {
	resolver = fn;
	pinned = null;
}

function detect(): string {
	if (resolver) {
		try {
			const code = resolver();
			if (code) return code;
		} catch {
			// The host could not answer; fall through.
		}
	}
	try {
		// The value Obsidian keeps for its own UI language.
		const stored = window.localStorage.getItem('language');
		if (stored) return stored;
	} catch {
		// No window (tests, or a headless load).
	}
	try {
		return navigator.language || 'en';
	} catch {
		return 'en';
	}
}

export function language(): string {
	if (pinned === null) pinned = detect();
	return pinned;
}

/** Pin the language instead of detecting it. For tests only. */
export function setLanguage(code: string | null): void {
	pinned = code;
}

export function isChinese(): boolean {
	return language().toLowerCase().startsWith('zh');
}

/** Pick the message for the current language. */
export function t(zh: string, en: string): string {
	return isChinese() ? zh : en;
}

/** The list separator for the current language. */
export function sep(): string {
	return isChinese() ? '，' : ', ';
}

/** The separator after the plugin name in a notice. */
export function colon(): string {
	return isChinese() ? '：' : ': ';
}
