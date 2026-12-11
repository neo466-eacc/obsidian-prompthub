/** Minimal host boundary for deterministic plugin-shell tests, not a DOM simulator. */
export class App {}
export class FileSystemAdapter {}
export class TFile { constructor(public path: string) {} }
export class Notice {
	static messages: string[] = [];
	constructor(message: string, _duration?: number) { Notice.messages.push(message); }
	setMessage(message: string) { Notice.messages.push(message); }
	hide() {}
}
export class Plugin {
	constructor(public app: any, public manifest: any = {}) {}
	register() {}
	registerEvent() {}
	registerView() {}
	addRibbonIcon() {}
	addCommand() {}
	addSettingTab() {}
}
export class ItemView {}
export class MarkdownView {}
export class PluginSettingTab {}
export class Setting {
	static rows: Setting[] = [];
	name = ''; desc = ''; heading = false;
	controls: Array<{ kind: string; component: any }> = [];
	constructor(_container: any) { Setting.rows.push(this); }
	setName(value: string) { this.name = value; return this; }
	setDesc(value: string) { this.desc = value; return this; }
	setHeading() { this.heading = true; return this; }
	private add(kind: string, build: (control: any) => unknown) {
		const control: any = { value: null, options: {}, destructive: false, buttonEl: { addClass() {} },
			setValue(value: unknown) { this.value = value; return this; }, setPlaceholder() { return this; },
			addOption(key: string, value: string) { this.options[key] = value; return this; },
			onChange(fn: unknown) { this.change = fn; return this; }, onClick(fn: unknown) { this.click = fn; return this; },
			setButtonText() { return this; }, setCta() { return this; }, setDestructive() { this.destructive = true; return this; } };
		this.controls.push({ kind, component: control }); build(control); return this;
	}
	addToggle(build: (control: any) => unknown) { return this.add('toggle', build); }
	addText(build: (control: any) => unknown) { return this.add('text', build); }
	addTextArea(build: (control: any) => unknown) { return this.add('textarea', build); }
	addDropdown(build: (control: any) => unknown) { return this.add('dropdown', build); }
	addButton(build: (control: any) => unknown) { return this.add('button', build); }
}
export class Menu {
	static last: Menu;
	native = true;
	parent: unknown;
	position: unknown;
	document: unknown;
	hidden = false;
	private hideCallback: (() => void) | undefined;
	items: Array<{ title: string; callback: () => Promise<void> }> = [];
	constructor() { Menu.last = this; }
	setParentElement(value: unknown) { this.parent = value; return this; }
	setUseNativeMenu(value: boolean) { this.native = value; return this; }
	onHide(callback: () => void) { this.hideCallback = callback; }
	hide() { this.hidden = true; this.hideCallback?.(); return this; }
	addSeparator() {}
	addItem(build: (item: any) => void) {
		const entry = { title: '', callback: async () => {} };
		const item = {
			setTitle: (title: string) => { entry.title = title; return item; },
			setIcon: () => item,
			onClick: (callback: () => Promise<void>) => { entry.callback = callback; return item; },
		};
		build(item); this.items.push(entry);
	}
	showAtMouseEvent() {}
	showAtPosition(position: unknown, document?: unknown) { this.position = position; this.document = document; return this; }
}
export class Modal {
	constructor(public app: any) {}
	open() {}
	close() {}
}
export function setIcon() {}

/**
 * Language reported to the plugin. Chinese by default so the existing
 * assertions keep their wording; tests that check English call
 * `setLanguage('en')` from src/i18n instead of touching this.
 */
export function getLanguage(): string {
	return 'zh';
}

let apiVersion = '1.16.0';
export function setApiVersion(version: string) { apiVersion = version; }
export function requireApiVersion(version: string): boolean {
	const actual = apiVersion.split('.').map(Number), required = version.split('.').map(Number);
	for (let i = 0; i < 3; i++) { if (actual[i] !== required[i]) return actual[i] > required[i]; }
	return true;
}
