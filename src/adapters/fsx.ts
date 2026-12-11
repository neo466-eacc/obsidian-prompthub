import { createReadStream, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { Decompress } from 'fzstd';

/** Recursively collect files matching a predicate. Depth-capped, symlink-safe. */
export async function walkFiles(
	dir: string,
	match: (name: string) => boolean,
	maxDepth = 8,
): Promise<string[]> {
	const out: string[] = [];

	async function visit(current: string, depth: number): Promise<void> {
		if (depth > maxDepth) throw new Error(`扫描超过目录深度上限：${current}`);
		// A partial listing must never look like a successful empty scan.
		const entries = await fsp.readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (entry.name.startsWith('.')) continue;
				await visit(full, depth + 1);
			} else if (entry.isFile() && match(entry.name)) {
				out.push(full);
			}
		}
	}

	await visit(dir, 0);
	out.sort();
	return out;
}

export async function exists(target: string): Promise<boolean> {
	try {
		await fsp.access(target);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw err;
	}
}

const MAX_LINE_CHARS = 8 * 1024 * 1024;

/**
 * Stream lines out of a source file.
 *
 * Codex compresses closed rollouts with zstd, and a 48 MB archive can expand
 * past 512 MB - beyond V8's maximum string length. So both paths stream:
 * plain files through readline, compressed files through fzstd's incremental
 * decompressor with a rolling text tail. Peak memory stays bounded by chunk
 * size instead of file size.
 */
export async function forEachLine(file: string, cb: (line: string) => void): Promise<void> {
	await forEachLineMatching(file, [], cb);
}

/**
 * Find every line containing one of the markers, as raw bytes.
 *
 * The point is to avoid JSON.parse on lines we cannot possibly want. A rollout
 * spends most of its bytes on tool output and reasoning - in one real 530 MB
 * session, 496 of 120,395 lines were user messages, but the other 119,899
 * lines held 99.8% of the bytes. Parsing those costs seconds; scanning raw
 * bytes for a substring costs a fraction of that.
 *
 * Markers are matched on raw bytes. Key/value markers search their rare value
 * and validate the preceding key, accepting whitespace around the colon. The values
 * (`user`, `session_meta`, ...) are ASCII, independent of the other UTF-8 text.
 */
export async function forEachLineMatching(
	file: string,
	markers: string[],
	cb: (line: string) => void,
): Promise<void> {
	const needles = markers.map((m) => {
		const pair = /^("[^"]+"):(.+)$/.exec(m);
		return { exact: Buffer.from(m), key: pair ? Buffer.from(pair[1]) : null, value: pair ? Buffer.from(pair[2]) : null };
	});
	const whitespace = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
	const matches = (line: Buffer, needle: typeof needles[number]): boolean => {
		if (!needle.key || !needle.value) return line.includes(needle.exact);
		// Values are rare in tool output; search once, then validate the key backwards.
		// This avoids scanning huge irrelevant lines twice to support spaced JSON.
		for (let at = line.indexOf(needle.value); at !== -1; at = line.indexOf(needle.value, at + 1)) {
			let pos = at - 1;
			while (whitespace(line[pos])) pos--;
			if (line[pos--] !== 0x3a) continue;
			while (whitespace(line[pos])) pos--;
			const keyStart: number = pos + 1 - needle.key.length;
			if (keyStart >= 0 && line.subarray(keyStart, pos + 1).equals(needle.key)) return true;
		}
		return false;
	};
	const decoder = new TextDecoder('utf-8');

	/** Split the rolling buffer on \n and hand matching lines to `cb`. */
	const drain = (buf: Buffer, flush: boolean): Buffer => {
		let start = 0;
		for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, start)) {
			const line = buf.subarray(start, i);
			start = i + 1;
			if (line.length > MAX_LINE_CHARS) throw new Error('JSONL 单行超过安全读取上限');
			if (!needles.length) {
				if (line.length) { const text = decoder.decode(line); if (text.trim()) cb(text); }
				continue;
			}
			if (!line.length) continue;
			if (line.indexOf(0x22) === -1) continue;
			for (const needle of needles) {
				if (matches(line, needle)) {
					cb(decoder.decode(line));
					break;
				}
			}
		}
		if (!flush && buf.length - start > MAX_LINE_CHARS) {
			throw new Error(`单行超过 ${MAX_LINE_CHARS} 字节，停止解析以避免静默截断：${file}`);
		}
		return buf.subarray(start);
	};

	let carry: Buffer = Buffer.alloc(0);
	const push = (chunk: Uint8Array) => {
		// Zero-copy view: fzstd's output buffer is consumed synchronously here and
		// never retained past the call.
		const slice = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
		if (carry.length) {
			carry = drain(Buffer.concat([carry, slice]), false);
			return;
		}
		// Fast path: no leftover line from the previous chunk, so the scan runs
		// directly over the decompressor's output with no copy at all. The only
		// thing carried over is the unfinished tail, and that is a subarray.
		carry = drain(slice, false);
	};

	if (file.endsWith('.zst')) {
		const inflate = new Decompress(push);
		const stream = createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
		for await (const chunk of stream) inflate.push(chunk as Buffer, false);
		inflate.push(new Uint8Array(0), true);
	} else {
		const stream = createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
		for await (const chunk of stream) push(chunk as Buffer);
	}

	// A final line without a trailing newline still counts.
	if (carry.length) drain(Buffer.concat([carry, Buffer.from('\n')]), true);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function safeJsonParse(line: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) ? value : null;
	} catch {
		return null;
	}
}

/** Never advance a successful file cursor past malformed candidate records. */
export function parseJsonLine(line: string): Record<string, unknown> {
	const record = safeJsonParse(line);
	if (!record) throw new Error('无效 JSONL 记录，保留已有资产并等待源文件修复或写入完成');
	return record;
}

/** Collect text from an Anthropic-style content array. */
export function joinContentParts(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === 'string') {
			parts.push(part);
			continue;
		}
		if (!part || typeof part !== 'object') continue;
		const p = part as Record<string, unknown>;
		const type = typeof p.type === 'string' ? p.type : '';
		if (type === 'text' || type === 'input_text' || type === 'output_text') {
			if (typeof p.text === 'string') parts.push(p.text);
		}
	}
	return parts.join('\n');
}

export function parseTimestamp(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) {
		const ms = value < 1e12 ? value * 1000 : value;
		return Math.abs(ms) <= 8.64e15 ? ms : 0;
	}
	if (typeof value === 'string') {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) return ms;
	}
	return 0;
}
