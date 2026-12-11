/** Preserve the current layout while giving custom controls native key activation. */
export function keyboardButton(element: HTMLElement, id: string, activate: () => void): void {
	element.setAttr('role', 'button');
	element.setAttr('tabindex', '0');
	element.setAttr('data-ph-control', id);
	element.addEventListener('click', activate);
	element.addEventListener('keydown', (event) => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		event.preventDefault();
		activate();
	});
}
