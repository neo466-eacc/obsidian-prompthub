import { Menu } from 'obsidian';

/** Keep menus in the owning document and close them before their owner unloads. */
export class OwnedMenu {
	private current: Menu | null = null;

	create(): Menu {
		this.close();
		// Electron native menu callbacks can outlive the renderer during shutdown.
		const menu = new Menu().setUseNativeMenu(false);
		this.current = menu;
		menu.onHide(() => { if (this.current === menu) this.current = null; });
		return menu;
	}

	showAtMouseEvent(event: MouseEvent): void {
		// setParentElement is a visibility anchor, not a window selector. Body
		// has no offsetParent, so Obsidian considers it hidden and closes the
		// menu after 500 ms. Select the document through the positioning API.
		this.current?.showAtPosition({ x: event.clientX, y: event.clientY }, event.view?.document);
	}

	close(): void {
		const menu = this.current;
		this.current = null;
		menu?.hide();
	}
}
