import type { Plugin } from 'obsidian';

const HEADING_SELECTOR = [
	'.markdown-preview-view.prompthub-note h2',
	'.markdown-source-view.mod-cm6.is-live-preview.prompthub-note .cm-line.HyperMD-header-2',
].join(', ');

/** Native tooltip retains the whole DOM label, including text clipped by CSS. */
export function showNoteHeadingTooltip(event: MouseEvent): void {
	const node = event.targetNode;
	// nodeType works across popout windows without relying on a DOM constructor.
	const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
	const heading = element?.closest<HTMLElement>(HEADING_SELECTOR);
	if (!heading) return;
	const text = heading.textContent ?? '';
	heading.title = heading.matches('h2') ? text : text.replace(/^ {0,3}##\s+/, '');
}

/** One host-managed listener per document; no timers or observers to leak. */
export function installNoteHeadings(plugin: Plugin): void {
	const documents = new WeakSet<Document>();
	const attach = (doc: Document) => {
		if (documents.has(doc)) return;
		documents.add(doc);
		plugin.registerDomEvent(doc, 'mouseover', showNoteHeadingTooltip);
	};
	attach(plugin.app.workspace.containerEl.ownerDocument);
	plugin.app.workspace.iterateAllLeaves((leaf) => attach(leaf.view.containerEl.ownerDocument));
	plugin.registerEvent(plugin.app.workspace.on('window-open', (win) => attach(win.doc)));
}
