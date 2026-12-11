import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { VaultAdapter } from './markdown';
import { vaultRelativePath } from './vault-path';

/** Follow existing ancestors, including junctions, without allowing a target outside the vault. */
export async function assertVaultTarget(root: string, relative: string): Promise<string> {
	const normalized = vaultRelativePath(relative);
	const base = await fs.realpath(root);
	let ancestor = path.join(base, ...normalized.split('/'));
	for (;;) {
		try {
			const resolved = await fs.realpath(ancestor);
			const delta = path.relative(base, resolved);
			if (path.isAbsolute(delta) || delta === '..' || delta.startsWith(`..${path.sep}`)) {
				throw new Error('拒绝符号链接指向仓库外的笔记路径');
			}
			return normalized;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
			// A dangling symlink is not a missing folder we may safely create.
			try {
				if ((await fs.lstat(ancestor)).isSymbolicLink()) throw new Error('拒绝失效的笔记符号链接');
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
			}
			const parent = path.dirname(ancestor);
			if (parent === ancestor) throw new Error('无法验证笔记路径');
			ancestor = parent;
		}
	}
}

/** Validate immediately before each host IO; legal links within the vault remain supported. */
export function checkedVaultAdapter(adapter: VaultAdapter, root: string): VaultAdapter {
	return {
		exists: async (file) => adapter.exists(await assertVaultTarget(root, file)),
		read: async (file) => adapter.read(await assertVaultTarget(root, file)),
		mkdir: async (file) => adapter.mkdir(await assertVaultTarget(root, file)),
		write: async (file, data) => adapter.write(await assertVaultTarget(root, file), data),
		rename: adapter.rename ? async (from, to) => {
			const source = await assertVaultTarget(root, from);
			const target = await assertVaultTarget(root, to);
			await adapter.rename!(source, target);
		} : undefined,
	};
}
