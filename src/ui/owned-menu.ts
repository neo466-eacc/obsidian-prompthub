import { Menu } from 'obsidian';

/** Keep menus in the owning document and close them before their owner unloads. */
export class OwnedMenu {
	private current: Menu | null = null;

	create(event?: MouseEvent): Menu {
		this.close();
		// Electron native menu callbacks can outlive the renderer during shutdown.
		const menu = new Menu().setUseNativeMenu(false);
		if (event?.view) menu.setParentElement(event.view.document.body);
		this.current = menu;
		menu.onHide(() => { if (this.current === menu) this.current = null; });
		return menu;
	}

	close(): void {
		const menu = this.current;
		this.current = null;
		menu?.hide();
	}
}
