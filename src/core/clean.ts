/**
 * Cleaning layer.
 *
 * This is the part that decides whether PromptHub is useful or useless. Both
 * Codex and Claude Code inject a lot of infrastructure text into the "user"
 * role: IDE context, environment snapshots, AGENTS.md dumps, system reminders.
 * Those records look like prompts but carry no human intent.
 *
 * Strategy is two-tier on purpose:
 *   - DROP   the whole message when it is pure infrastructure
 *   - STRIP  a wrapper but keep the remainder, because both agents *prepend*
 *            wrappers to the real question (verified against real data:
 *            "<ide_opened_file>...</ide_opened_file>1、《龙族》第一卷主线是...")
 */

/** Whole message is infrastructure - discard it. */
const DROP_PREFIXES = [
	'# AGENTS.md instructions for ',
	'<environment_context>',
	'<user_instructions>',
	'<local-command-stdout>',
	'<command-name>',
	'<command-message>',
	'<task-notification>',
];

/** Remove these blocks including their inner content. */
const STRIP_BLOCK_TAGS = [
	'ide_opened_file',
	'ide_selection',
	'ide_diagnostics',
	'system-reminder',
	'INSTRUCTIONS',
	'command-args',
	// Cursor prepends the send time to some turns:
	//   <timestamp>Monday, Apr 27, 2026, 10:29 AM (UTC+8)</timestamp>
	//   <user_query>...</user_query>
	// Left in, it becomes the first line of the prompt and therefore the
	// session title. The adapter reads it before cleaning, so nothing is lost.
	'timestamp',
	// Antigravity appends machine-written context after the real prompt:
	//   <USER_REQUEST>...</USER_REQUEST>
	//   <ADDITIONAL_METADATA>The current local time is: ...</ADDITIONAL_METADATA>
	//   <USER_SETTINGS_CHANGE>The user changed setting ...</USER_SETTINGS_CHANGE>
	'ADDITIONAL_METADATA',
	'USER_SETTINGS_CHANGE',
];

/**
 * Tags that only wrap the real prompt - keep the inner text, drop the tags.
 * Cursor wraps every human turn in <user_query>, so removing the block would
 * delete the prompt itself. Antigravity does the same with <USER_REQUEST>.
 */
const UNWRAP_TAGS = ['user_query', 'USER_REQUEST'];

/** Standalone placeholder / command noise. */
const NOISE_EXACT = [
	/^\[Pasted text #\d+(?: \+\d+ lines?)?\]$/i,
	/^\[Image #\d+\]$/i,
	/^\[Pasted \d+ lines?\]$/i,
	/^\/[a-z][\w:-]*$/i,
	/^<[^>]+>$/,
	/**
	 * A bare file reference, which is what an `@`-mention becomes on the wire.
	 * Cursor sends it as a `user` message of its own, so without this the
	 * sidebar fills up with lines like
	 *   @/Users/me/.cursor/projects/…/terminals/1.txt:7-37
	 * The leading `@/` and the `:line-line` suffix keep this from matching a
	 * prompt that merely mentions a path.
	 */
	/^@\/[^\n]*:\d+(?:-\d+)?$/,
	/**
	 * The continuation prompt WorkBuddy injects after it compacts a long
	 * conversation. It arrives as a `user` message and reads like a request,
	 * but it is machine text with no user intent behind it.
	 */
	/^Please continue with the conversation based on the summarized context above\./i,
];

/**
 * A message that opens with a snake_case XML tag is an agent-injected block,
 * not something a human typed. Real examples found in local data:
 *   <recommended_plugins>, <user_instructions>, <environment_context>
 * The underscore requirement keeps pasted HTML such as `<div>` intact.
 */
const INJECTED_TAG_RE = /^<([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?:\s[^>]*)?>/;

export interface CleanOptions {
	redact: boolean;
}

export interface CleanResult {
	text: string;
	dropped: boolean;
	reason?: string;
}

function stripBlocks(input: string): string {
	let out = input;
	for (const tag of STRIP_BLOCK_TAGS) {
		const re = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'gi');
		out = out.replace(re, '');
	}
	for (const tag of UNWRAP_TAGS) {
		out = out.replace(new RegExp(`</?${tag}(?:\\s[^>]*)?>`, 'gi'), '');
	}
	// Self-closing / unterminated variants.
	out = out.replace(/<ide_[a-z_]+(?:\s[^>]*)?\/>/gi, '');
	return out;
}

function stripCodexRequestHeader(input: string): string {
	return input.replace(/^##\s*My request for Codex:\s*\n?/i, '');
}

export function normalizeWhitespace(input: string): string {
	return input
		.replace(/\r\n/g, '\n')
		.replace(/[ \t]+$/gm, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

const REDACT_RULES: Array<[RegExp, string]> = [
	[/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
	[/\bghp_[A-Za-z0-9]{20,}/g, 'ghp_***'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_***'],
	[/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, 'xox*-***'],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi, 'Bearer ***'],
	[
		/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		'-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY-----',
	],
	[/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)["']?[A-Za-z0-9._~+/=-]{16,}["']?/gi, '$1***'],
];

export function redactSecrets(input: string): string {
	let out = input;
	for (const [re, replacement] of REDACT_RULES) {
		out = out.replace(re, replacement);
	}
	return out;
}

/**
 * Turn one raw "user role" message into a stored prompt, or reject it.
 */
export function cleanPrompt(raw: string, options: CleanOptions): CleanResult {
	if (!raw || typeof raw !== 'string') {
		return { text: '', dropped: true, reason: 'empty' };
	}

	let text = raw.replace(/\r\n/g, '\n');

	const head = text.trimStart();
	for (const prefix of DROP_PREFIXES) {
		if (head.startsWith(prefix)) {
			return { text: '', dropped: true, reason: `wrapper:${prefix.slice(0, 24)}` };
		}
	}

	text = stripBlocks(text);
	text = stripCodexRequestHeader(text);
	text = normalizeWhitespace(text);

	if (!text) {
		return { text: '', dropped: true, reason: 'wrapper-only' };
	}

	// Checked after stripping: `<ide_opened_file>…</ide_opened_file>帮我改一下`
	// must survive, while a bare `<recommended_plugins>` block must not.
	const injected = INJECTED_TAG_RE.exec(text);
	if (injected) {
		return { text: '', dropped: true, reason: `injected:${injected[1]}` };
	}

	for (const re of NOISE_EXACT) {
		if (re.test(text)) {
			return { text: '', dropped: true, reason: 'noise' };
		}
	}

	// A message that is only a markdown heading from an injected file dump.
	if (/^#{1,3}\s*\S+\.md\b/.test(text) && text.length < 120) {
		return { text: '', dropped: true, reason: 'file-dump' };
	}

	if (options.redact) {
		text = redactSecrets(text);
	}

	return { text, dropped: false };
}

/** First meaningful line, used for session titles and filenames. */
export function deriveTitle(text: string, max = 60): string {
	const firstLine = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? 'Untitled';
	const stripped = firstLine.replace(/^[#>\-*\s]+/, '').replace(/\s+/g, ' ');
	return stripped.length > max ? `${stripped.slice(0, max)}…` : stripped;
}

/**
 * Neutralise inline markdown so the text can live inside a heading without
 * creating links, code spans or emphasis - and without leaking into the
 * outline as markup the user has to read around.
 */
function stripInlineMarkup(input: string): string {
	return input
		// ![[embed]] / [[target|alias]] -> alias ?? target
		.replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, target: string, alias?: string) => alias ?? target)
		// [text](url) -> text
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
		// `code` -> code
		.replace(/`+([^`]*)`+/g, '$1')
		// **bold** / __bold__ -> bold
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		// *italic* only at a word boundary, so 2*3*4 and api_key survive
		.replace(/(^|[\s(（,、])\*([^*\n]+)\*/g, '$1$2')
		// inline html
		.replace(/<\/?[a-zA-Z][^>]*>/g, '');
}

/**
 * Collapse long absolute paths to their basename so a heading stays readable.
 *
 * Only the heading is shortened - the body always keeps the full path. A path
 * is only touched when it is absolute, deep enough to be noise (at least two
 * separators) and long enough that it would otherwise crowd out the
 * instruction.
 */
const ABSOLUTE_PATH = /(^|[\s“”"'‘’(（[【：，、])((?:~\/|\/|[A-Za-z]:[\\/])[^\s，。；：、！？,;)\]）】》」』”’"'`]+)/g;

function shortenPaths(line: string): string {
	return line.replace(ABSOLUTE_PATH, (whole, lead: string, token: string) => {
		const parts = token.split(/[\\/]+/).filter(Boolean);
		if (parts.length < 3 || token.length <= 16) return whole;
		return `${lead}${parts[parts.length - 1]}`;
	});
}

/**
 * Heading text for one prompt. This is what Obsidian's outline pane renders,
 * so it must read as the instruction itself - a timestamp there is useless
 * because every entry looks identical.
 *
 * Unlike deriveTitle this never returns a placeholder: an empty string lets the
 * caller fall back to an ordinal ("指令 3"), which is more honest than "Untitled".
 */
export function promptHeading(text: string, max = Infinity): string {
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		// A prompt that opens with a fenced block: the fence marker itself is
		// meaningless as a heading, the first line inside it is not.
		if (/^(`{3,}|~{3,})/.test(line)) continue;

		const stripped = shortenPaths(
			stripInlineMarkup(
				line
					// leading block markers: heading, quote, bullet, ordered item, table cell
					.replace(/^(?:#{1,6}\s*|>\s*|[-*+]\s+|\d+[.)]\s+|\|\s*)+/, '')
					.trim(),
			),
		)
			// a trailing "#" would be read as a closed ATX heading
			.replace(/\s*#+\s*$/, '')
			.replace(/\s+/g, ' ')
			.trim();

		if (!stripped) continue;
		const characters = Array.from(stripped);
		return characters.length > max ? `${characters.slice(0, max).join('').trimEnd()}…` : stripped;
	}
	return '';
}

/** Replace old previews only when an intact source recovers their full text. */
export function recoversLegacyPrompt(previous: string, full: string): boolean {
	const prefixLength = 8000;
	const marker = /^\n\n…（已截断，原文 (\d+) 字符）$/.exec(previous.slice(prefixLength));
	return !!marker && full.length === Number(marker[1]) && full.startsWith(previous.slice(0, prefixLength));
}

/** Index the rare legacy previews; ordinary histories never require pairwise comparison. */
export function recoveredLegacyTexts(previous: string[], current: string[]): Set<string> {
	const candidates = new Map<number, Map<string, string>>();
	for (const text of previous) {
		if (text.length <= 8000) continue;
		const match = /^\n\n…（已截断，原文 (\d+) 字符）$/.exec(text.slice(8000));
		if (!match) continue;
		const length = Number(match[1]);
		const prefixes = candidates.get(length) ?? new Map<string, string>();
		prefixes.set(text.slice(0, 8000), text);
		candidates.set(length, prefixes);
	}
	const recovered = new Set<string>();
	if (!candidates.size) return recovered;
	for (const text of current) {
		const previousText = candidates.get(text.length)?.get(text.slice(0, 8000));
		if (previousText) recovered.add(previousText);
	}
	return recovered;
}
