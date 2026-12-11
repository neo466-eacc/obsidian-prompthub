import { MarkdownView, type Workspace } from 'obsidian';

/**
 * The target is a mounted note view, not an arbitrary editor buffer.
 *
 * Clicking the sidebar clears activeEditor/changes the active leaf. The public
 * getMostRecentLeaf API explicitly tracks the main workspace and pop-out panes
 * while a sidedock is active. Never fall back to the first Markdown leaf: it
 * can be a hidden tab or a preview whose editMode buffer is no longer displayed.
 */
export function resolveNoteView(workspace: Pick<Workspace, 'getActiveViewOfType' | 'getMostRecentLeaf'>): MarkdownView | null {
	const active = workspace.getActiveViewOfType(MarkdownView);
	if (active) return active.file ? active : null;

	const recent = workspace.getMostRecentLeaf();
	return recent?.view instanceof MarkdownView && recent.view.file ? recent.view : null;
}

export type InsertResult =
	| { status: 'inserted'; path: string }
	| { status: 'no-note' | 'preview' | 'unchanged' | 'not-applied' };

/** Only report success after the live note view reflects the editor change. */
export function insertIntoCurrentNote(workspace: Workspace, text: string): InsertResult {
	const view = resolveNoteView(workspace);
	if (!view) return { status: 'no-note' };
	if (view.getMode() !== 'source') return { status: 'preview' };

	const editor = view.editor;
	const before = editor.getValue();
	// A detached/hidden editor must never receive text or trigger a fake success.
	if (view.getViewData() !== before) return { status: 'not-applied' };
	editor.replaceSelection(text);
	const after = editor.getValue();
	if (after === before) return { status: 'unchanged' };
	if (view.getViewData() !== after) return { status: 'not-applied' };

	// Focus is a convenience, not the condition for a successful content change.
	// A focus failure must not encourage the user to insert the same text twice.
	try {
		workspace.setActiveLeaf(view.leaf, { focus: false });
		editor.focus();
	} catch {
		/* The live note has already changed and remains undoable. */
	}
	return { status: 'inserted', path: view.file!.path };
}

/** Keep a mouse click on the insert action from stealing the note's caret. */
export function preserveEditorFocus(event: MouseEvent): void {
	if (event.button !== 0) return;
	event.preventDefault();
	event.stopPropagation();
}
