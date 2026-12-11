import type { SyncProgress } from '../core/sync';
import { t } from '../i18n';

/**
 * The status-bar item.
 *
 * The status bar is the only surface guaranteed to exist on a cold vault -
 * startup sync runs before the user has any reason to open the sidebar, and a
 * Notice that nobody is looking at is the same as no feedback at all. So the
 * progress bar lives here rather than in the view.
 */
export class StatusBar {
	private readonly el: HTMLElement;
	private readonly text: HTMLElement;

	constructor(container: HTMLElement) {
		this.el = container;
		this.el.addClass('ph-status');
		this.text = this.el.createSpan({ cls: 'ph-status-text' });
	}

	/** Resting state: how much is collected, no progress bar. */
	showIdle(prompts: number, sessions: number, warning = ''): void {
		this.el.addClass('is-idle');
		this.el.setCssProps({ '--ph-progress': '' });
		this.text.setText(`PromptHub ${prompts}${warning ? t(' · 需处理', ' · needs attention') : ''}`);
		const summary = warning || t(`${prompts} 条指令 / ${sessions} 个会话`, `${prompts} prompts / ${sessions} sessions`);
		this.el.setAttr('aria-label', summary);
		this.el.setAttr('title', summary);
	}

	showProgress(progress: SyncProgress): void {
		this.el.removeClass('is-idle');

		if (progress.total === 0) {
			// Planning phase: the denominator is not known yet.
			this.el.setCssProps({ '--ph-progress': '0%' });
			this.text.setText(progress.message);
		} else {
			const ratio = Math.max(0, Math.min(1, progress.done / progress.total));
			this.el.setCssProps({ '--ph-progress': `${Math.round(ratio * 100)}%` });
			this.text.setText(t(`同步 ${progress.done}/${progress.total}`, `Syncing ${progress.done}/${progress.total}`));
		}
		this.el.setAttr('aria-label', progress.message);
	}
}
