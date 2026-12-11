import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';

/** File identity and WAL generation must both participate in cache invalidation. */
export async function sqliteSourceKey(file: string): Promise<string> {
	const stamp = async (target: string, optional = false): Promise<string> => {
		try {
			const s = await fsp.stat(target);
			return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
		} catch (err) {
			if (optional && (err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
			throw err;
		}
	};
	return `${path.resolve(file)}|${await stamp(file)}|${await stamp(`${file}-wal`, true)}`;
}

/**
 * Minimal read-only SQLite reader.
 *
 * Antigravity keeps its conversation index in `conversation_summaries.db`, and
 * the workspace path we need for project grouping lives only there - the plain
 * JSONL transcript does not carry it. Obsidian's bundled Node has no SQLite
 * module, and shelling out to the `sqlite3` CLI is not portable (it is absent on
 * Windows), so this file reads the file format directly.
 *
 * Scope is deliberately narrow: table b-trees, leaf + interior pages, overflow
 * chains, the record format, and WAL replay. No index b-trees, no writes.
 *
 * WAL replay is not optional. SQLite only checkpoints at ~1000 pages or on a
 * clean close, so recent committed writes can remain entirely in the WAL.
 * Reading only the main file would silently omit those committed records.
 */

/** Reader-owned memory budgets, independent of the source-file size limit. */
export const SQLITE_LIMITS = {
	pageCacheBytes: 8 * 1024 * 1024,
	payloadBytes: 16 * 1024 * 1024,
	walPages: 131072,
	traversalPages: 131072,
};

interface WalPages {
	/** Offsets only: page bodies are loaded on demand. */
	pages: Map<number, number>;
	databasePages: number;
}

async function readAt(handle: FileHandle, size: number, offset: number): Promise<Buffer> {
	const buffer = Buffer.allocUnsafe(size);
	let done = 0;
	while (done < size) {
		const { bytesRead } = await handle.read(buffer, done, size - done, offset + done);
		if (!bytesRead) throw new Error('sqlite: truncated file during read');
		done += bytesRead;
	}
	return buffer;
}

/** The checksum WAL frames carry, over 8-byte words. */
function walChecksum(
	buf: Buffer,
	start: number,
	end: number,
	s0: number,
	s1: number,
	bigEndian: boolean,
): [number, number] {
	for (let at = start; at + 8 <= end; at += 8) {
		const x0 = bigEndian ? buf.readUInt32BE(at) : buf.readUInt32LE(at);
		const x1 = bigEndian ? buf.readUInt32BE(at + 4) : buf.readUInt32LE(at + 4);
		s0 = (s0 + x0 + s1) >>> 0;
		s1 = (s1 + x1 + s0) >>> 0;
	}
	return [s0, s1];
}

/**
 * Read the write-ahead log and return the pages of its last committed
 * transaction, or null when there is nothing to replay.
 *
 * Frames are trusted only while their salt matches the header (a mismatch means
 * the WAL was reset and these frames belong to a previous generation) and their
 * checksum validates. Replay stops at the first bad frame, exactly as SQLite's
 * own recovery does, and then keeps only the prefix up to the last commit - a
 * trailing uncommitted transaction must not be visible.
 */
async function readWal(handle: FileHandle, pageSize: number): Promise<WalPages | null> {
	const size = (await handle.stat()).size;
	if (size < 56) return null;
	const header = await readAt(handle, 32, 0);
	const magic = header.readUInt32BE(0);
	if (magic !== 0x377f0682 && magic !== 0x377f0683) return null;
	const bigEndian = magic === 0x377f0683;
	if (header.readUInt32BE(8) !== pageSize) return null;
	const salt1 = header.readUInt32BE(16), salt2 = header.readUInt32BE(20);
	let [s0, s1] = walChecksum(header, 0, 24, 0, 0, bigEndian);
	if (s0 !== header.readUInt32BE(24) || s1 !== header.readUInt32BE(28)) return null;

	const frameSize = 24 + pageSize;
	const pages = new Map<number, number>(), pending = new Map<number, number>();
	let databasePages = 0, count = 0;
	for (let at = 32; at + frameSize <= size; at += frameSize) {
		const frame = await readAt(handle, frameSize, at);
		if (frame.readUInt32BE(8) !== salt1 || frame.readUInt32BE(12) !== salt2) break;
		[s0, s1] = walChecksum(frame, 0, 8, s0, s1, bigEndian);
		[s0, s1] = walChecksum(frame, 24, frameSize, s0, s1, bigEndian);
		if (s0 !== frame.readUInt32BE(16) || s1 !== frame.readUInt32BE(20)) break;
		const page = frame.readUInt32BE(0), committedSize = frame.readUInt32BE(4);
		if (!page) throw new Error('sqlite: invalid WAL page');
		pending.set(page, at + 24);
		if (pending.size > SQLITE_LIMITS.walPages || pages.size + pending.size > SQLITE_LIMITS.walPages * 2) {
			throw new Error('SQLite WAL 索引超过内存预算，保留资产并跳过读取');
		}
		if (committedSize) {
			for (const [number, offset] of pending) pages.set(number, offset);
			pending.clear();
			if (committedSize < databasePages) {
				for (const number of pages.keys()) if (number > committedSize) pages.delete(number);
			}
			databasePages = committedSize;
			if (pages.size > SQLITE_LIMITS.walPages) throw new Error('SQLite WAL 索引超过内存预算，保留资产并跳过读取');
		}
		if (++count % 128 === 0) await yieldToHost();
	}
	return databasePages ? { pages, databasePages } : null;
}

export type SqliteValue = string | number | bigint | Uint8Array | null;
export type SqliteRow = Record<string, SqliteValue>;

const MAGIC = 'SQLite format 3\u0000';

/** Hard cap so a corrupt page chain cannot loop forever. */
const MAX_OVERFLOW_PAGES = 4096;

class ByteReader {
	pos = 0;

	constructor(private readonly buf: Buffer) {}

	get remaining(): number {
		return this.buf.length - this.pos;
	}

	u8(): number {
		if (this.pos >= this.buf.length) throw new Error('sqlite: read past end');
		return this.buf[this.pos++];
	}

	u16(): number {
		const v = this.buf.readUInt16BE(this.pos);
		this.pos += 2;
		return v;
	}

	u32(): number {
		const v = this.buf.readUInt32BE(this.pos);
		this.pos += 4;
		return v;
	}

	bytes(n: number): Buffer {
		if (!Number.isSafeInteger(n) || n < 0 || this.pos + n > this.buf.length) throw new Error('sqlite: truncated payload');
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}

	/** SQLite varint: big-endian, 7 bits per byte, high bit means "continues". */
	varint(): number {
		let value = 0;
		for (let i = 0; i < 9; i += 1) {
			const byte = this.u8();
			if (i === 8) {
				// Ninth byte contributes all 8 bits.
				return value * 256 + byte;
			}
			value = value * 128 + (byte & 0x7f);
			if ((byte & 0x80) === 0) return value;
		}
		return value;
	}
}

/** Bound the main database plus committed/uncommitted WAL before allocating buffers. */
export async function assertSqliteBudget(file: string, maxFileMb: number): Promise<void> {
	let bytes = (await fsp.stat(file)).size;
	try { bytes += (await fsp.stat(`${file}-wal`)).size; }
	catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
	if (bytes > maxFileMb * 1024 * 1024) throw new Error('SQLite 与 WAL 超过文件大小限制，保留资产并跳过读取');
}

export class SqliteFile {
	private readonly cache = new Map<number, Buffer>();
	private closed = false;

	private constructor(
		private readonly source: string,
		private readonly sourceKey: string,
		private readonly main: FileHandle,
		private readonly walHandle: FileHandle | null,
		private readonly pageSize: number,
		private readonly usableSize: number,
		private readonly databasePages: number,
		private readonly wal: WalPages | null,
	) {}

	static async open(file: string, maxFileMb = Infinity): Promise<SqliteFile> {
		for (let attempt = 0; attempt < 3; attempt++) {
			await assertSqliteBudget(file, maxFileMb);
			const before = await sqliteSourceKey(file);
			let main: FileHandle | null = null, walHandle: FileHandle | null = null;
			try {
				main = await fsp.open(file, 'r');
				const header = await readAt(main, 100, 0);
				if (header.toString('latin1', 0, 16) !== MAGIC) throw new Error('sqlite: not a database');
				const raw = header.readUInt16BE(16), pageSize = raw === 1 ? 65536 : raw;
				if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) throw new Error(`sqlite: bad page size ${raw}`);
				const usableSize = pageSize - header.readUInt8(20);
				if (usableSize < 480) throw new Error('sqlite: invalid reserved space');
				try { walHandle = await fsp.open(`${file}-wal`, 'r'); }
				catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
				const wal = walHandle ? await readWal(walHandle, pageSize) : null;
				const pages = wal?.databasePages ?? Math.floor((await main.stat()).size / pageSize);
				if (before === await sqliteSourceKey(file)) {
					return new SqliteFile(file, before, main, walHandle, pageSize, usableSize, pages, wal);
				}
			} catch (err) {
				await Promise.all([main?.close(), walHandle?.close()]);
				throw err;
			}
			await Promise.all([main?.close(), walHandle?.close()]);
		}
		throw new Error('sqlite: database or WAL changed during read; retry sync');
	}

	/** Always close in a finally block; neither database nor WAL is ever opened writable. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.cache.clear();
		await Promise.all([this.main.close(), this.walHandle?.close()]);
	}

	get cachedBytes(): number { return this.cache.size * this.pageSize; }

	async assertUnchanged(): Promise<void> {
		if (this.closed) throw new Error('sqlite: reader closed');
		if (this.sourceKey !== await sqliteSourceKey(this.source)) throw new Error('sqlite: database or WAL changed during read; retry sync');
	}

	private async page(number: number): Promise<Buffer> {
		if (this.closed) throw new Error('sqlite: reader closed');
		if (!Number.isInteger(number) || number < 1 || number > this.databasePages) throw new Error(`sqlite: page ${number} out of range`);
		const cached = this.cache.get(number);
		if (cached) { this.cache.delete(number); this.cache.set(number, cached); return cached; }
		const offset = this.wal?.pages.get(number);
		const page = offset !== undefined && this.walHandle
			? await readAt(this.walHandle, this.pageSize, offset)
			: await readAt(this.main, this.pageSize, (number - 1) * this.pageSize);
		while ((this.cache.size + 1) * this.pageSize > SQLITE_LIMITS.pageCacheBytes) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		this.cache.set(number, page);
		return page;
	}

	/** Payload of a table-leaf cell, following the overflow chain when needed. */
	private async readPayload(page: Buffer, cellOffset: number): Promise<{ payload: Buffer; rowid: number }> {
		const reader = new ByteReader(page.subarray(cellOffset));
		const total = reader.varint();
		const rowid = reader.varint();
		if (!Number.isSafeInteger(total) || total < 0) throw new Error('sqlite: bad payload size');
		if (total > SQLITE_LIMITS.payloadBytes) throw new Error('SQLite 单条记录超过解码内存预算，保留资产并跳过读取');
		const localMax = this.usableSize - 35;

		if (total <= localMax) {
			return { payload: Buffer.from(reader.bytes(total)), rowid };
		}

		const minLocal = Math.floor(((this.usableSize - 12) * 32) / 255) - 23;
		let local = minLocal + ((total - minLocal) % (this.usableSize - 4));
		if (local > localMax) local = minLocal;

		const chunks: Buffer[] = [Buffer.from(reader.bytes(local))];
		let next = reader.u32();
		let guard = 0;
		let collected = local;
		const visited = new Set<number>();

		while (next !== 0 && guard < MAX_OVERFLOW_PAGES && collected < total) {
			if (visited.has(next)) throw new Error('sqlite: cyclic overflow chain');
			visited.add(next);
			guard += 1;
			const overflow = await this.page(next);
			next = overflow.readUInt32BE(0);
			const take = Math.min(this.usableSize - 4, total - collected);
			chunks.push(Buffer.from(overflow.subarray(4, 4 + take)));
			collected += take;
		}
		if (collected !== total || next !== 0) throw new Error('sqlite: incomplete overflow chain');

		return { payload: Buffer.concat(chunks), rowid };
	}

	/** Decode a record (the header of serial types followed by the values). */
	private static decodeRecord(payload: Buffer): SqliteValue[] {
		const reader = new ByteReader(payload);
		const headerSize = reader.varint();
		if (headerSize < reader.pos || headerSize > payload.length) throw new Error('sqlite: bad record header');
		const types: number[] = [];
		while (reader.pos < headerSize) types.push(reader.varint());
		if (reader.pos !== headerSize) throw new Error('sqlite: record header overflow');

		reader.pos = headerSize;
		const out: SqliteValue[] = [];
		for (const type of types) {
			if (type === 0) {
				out.push(null);
			} else if (type >= 1 && type <= 6) {
				const width = [0, 1, 2, 3, 4, 6, 8][type];
				const slice = reader.bytes(width);
				let value = 0;
				// Integers are big-endian two's complement.
				if (slice[0] & 0x80) value = -1;
				for (const byte of slice) value = value * 256 + byte;
				out.push(value);
			} else if (type === 7) {
				out.push(reader.bytes(8).readDoubleBE(0));
			} else if (type === 8) {
				out.push(0);
			} else if (type === 9) {
				out.push(1);
			} else if (type >= 12 && type % 2 === 0) {
				out.push(new Uint8Array(reader.bytes((type - 12) / 2)));
			} else if (type >= 13) {
				out.push(reader.bytes((type - 13) / 2).toString('utf8'));
			} else {
				throw new Error(`sqlite: reserved serial type ${type}`);
			}
		}
		return out;
	}

	/** Column names of a table, from its CREATE statement. */
	private static columnsFromSql(sql: string): string[] {
		const open = sql.indexOf('(');
		const close = sql.lastIndexOf(')');
		if (open === -1 || close <= open) return [];
		const body = sql.slice(open + 1, close);

		const parts: string[] = [];
		let depth = 0;
		let current = '';
		for (const ch of body) {
			if (ch === '(') depth += 1;
			if (ch === ')') depth -= 1;
			if (ch === ',' && depth === 0) {
				parts.push(current);
				current = '';
				continue;
			}
			current += ch;
		}
		parts.push(current);

		const columns: string[] = [];
		for (const part of parts) {
			const trimmed = part.trim();
			if (!trimmed) continue;
			const keyword = trimmed.split(/\s+/)[0].toUpperCase();
			if (['PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'CONSTRAINT'].includes(keyword)) continue;
			// A quoted identifier ends at its closing quote; a bare one ends at
			// the first space. Without the second form, `id text PRIMARY KEY`
			// would be taken whole as the column name - every row would then
			// carry that as its key, lookups by name would all miss, and the
			// table would read as empty rather than as broken.
			const quoted = /^[`"[]([^`"\]]+)[`"\]]/.exec(trimmed);
			const bare = /^([^\s]+)/.exec(trimmed);
			const name = quoted ? quoted[1] : bare ? bare[1] : '';
			if (name) columns.push(name);
		}
		return columns;
	}

	private async rootPageOf(table: string): Promise<{ root: number; sql: string } | null> {
		// Page 1 is the sqlite_master root; its cells describe every object.
		for await (const row of this.iterateTable(1, ['type', 'name', 'tbl_name', 'rootpage', 'sql'])) {
			if (row.type === 'table' && row.name === table && typeof row.rootpage === 'number') {
				return { root: row.rootpage, sql: typeof row.sql === 'string' ? row.sql : '' };
			}
		}
		return null;
	}

	private async *iterateTable(rootPage: number, columns: string[]): AsyncGenerator<SqliteRow> {
		const visited = new Set<number>();
		const queue: number[] = [rootPage];

		for (let position = 0; position < queue.length; position++) {
			if (queue.length > SQLITE_LIMITS.traversalPages) throw new Error('SQLite 页遍历超过内存预算，保留资产并跳过读取');
			const number = queue[position];
			if (visited.has(number)) throw new Error('sqlite: cyclic or shared b-tree page');
			visited.add(number);

			const page = await this.page(number);
			// Page 1 carries the 100-byte file header before its b-tree header.
			const header = number === 1 ? 100 : 0;
			const type = page.readUInt8(header);
			const cellCount = page.readUInt16BE(header + 3);
			const isLeaf = type === 0x0d;
			const isInterior = type === 0x05;
			if (!isLeaf && !isInterior) throw new Error(`sqlite: unsupported or corrupt table page type ${type}`);

			const pointerBase = header + (isLeaf ? 8 : 12);
			const pointerEnd = pointerBase + cellCount * 2;
			if (pointerEnd > this.usableSize) throw new Error('sqlite: cell pointers out of range');
			for (let i = 0; i < cellCount; i += 1) {
				const cellOffset = page.readUInt16BE(pointerBase + i * 2);
				if (cellOffset < pointerEnd || cellOffset >= this.usableSize) throw new Error('sqlite: bad cell offset');
				if (isInterior) {
					queue.push(page.readUInt32BE(cellOffset));
					continue;
				}
				const { payload } = await this.readPayload(page, cellOffset);
				const values = SqliteFile.decodeRecord(payload);
				const row: SqliteRow = {};
				columns.forEach((name, index) => {
					row[name] = values[index] ?? null;
				});
				yield row;
			}

			if (isInterior) {
				const rightMost = page.readUInt32BE(header + 8);
				if (rightMost === 0) throw new Error('sqlite: missing right-most child');
				queue.push(rightMost);
			}
		}

	}

	/** Stream decoded rows and yield every small batch so planning does not freeze the UI. */
	async *tableRowsBatched(table: string, required = false): AsyncGenerator<SqliteRow> {
		await this.assertUnchanged();
		const found = await this.rootPageOf(table);
		if (!found) {
			if (required) throw new Error(`sqlite: missing required table ${table}`);
			return;
		}
		const columns = SqliteFile.columnsFromSql(found.sql);
		if (!columns.length) throw new Error(`sqlite: unreadable table schema ${table}`);
		let count = 0;
		for await (const row of this.iterateTable(found.root, columns)) {
			yield row;
			if (++count % 128 === 0) await yieldToHost();
		}
		await this.assertUnchanged();
	}

	/** Compatibility convenience for small tables; production adapters stream batches. */
	async tableRows(table: string, required = false): Promise<SqliteRow[]> {
		const rows: SqliteRow[] = [];
		for await (const row of this.tableRowsBatched(table, required)) rows.push(row);
		return rows;
	}
}

/** Read a whole table, returning [] instead of throwing on any failure. */
export async function readTableSafe(file: string, table: string): Promise<SqliteRow[]> {
	try {
		const db = await SqliteFile.open(file);
		try { return await db.tableRows(table); }
		finally { await db.close(); }
	} catch {
		return [];
	}
}
