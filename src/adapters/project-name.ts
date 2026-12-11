/**
 * Shared rules for turning a directory name into something worth showing.
 *
 * Two adapters recover a project name from a directory name rather than from
 * recorded metadata, and both need the same answer to "is this name useful?".
 * Keeping it in one place means the two cannot drift apart.
 */

/** A directory name that carries no meaning for a user: a uuid or an epoch id. */
export const UNHELPFUL_NAME = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{6,})$/i;

/** Shown when the recovered name is one of the above. */
export const UNNAMED_PROJECT = '未命名工作区';

/** The display name for a path, or a placeholder when it is not meaningful. */
export function projectLabelOf(directoryName: string): string {
	return UNHELPFUL_NAME.test(directoryName) ? UNNAMED_PROJECT : directoryName;
}
