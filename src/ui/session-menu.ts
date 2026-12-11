import type { Menu } from 'obsidian';
import { OwnedMenu } from './owned-menu';
import type { PlatformId, PromptRecord, SessionRecord } from '../types';
import { t } from '../i18n';

export interface SessionMenuHost {
	copyPrompt(text: string, successMessage?: string): Promise<void>;
	openMirrorFor(platform: PlatformId, sessionId: string): Promise<void>;
	revealSourceFile(path: string): void;
}

type Action = 'copy-all' | 'open-mirror' | 'reveal-source' | 'copy-id';
export interface SessionMenuEntry { action: Action; title: string; icon: string; separator?: boolean; }

export function sessionMenuEntries(session: SessionRecord): SessionMenuEntry[] {
	const entries: SessionMenuEntry[] = [{ action: 'copy-all', title: '复制全部指令', icon: 'copy' }];
	if (session.mirrorPath) entries.push({ action: 'open-mirror', title: '打开镜像笔记', icon: 'file-text' });
	if (!session.orphaned) entries.push({ action: 'reveal-source', title: '在文件管理器中显示源文件', icon: 'folder-open' });
	entries.push({ action: 'copy-id', title: '复制会话 ID', icon: 'hash', separator: true });
	return entries;
}

export function showSessionMenu(
	event: MouseEvent,
	session: SessionRecord,
	prompts: PromptRecord[],
	host: SessionMenuHost,
	scope = new OwnedMenu(),
): Menu {
	const menu = scope.create(event);
	for (const entry of sessionMenuEntries(session)) {
		if (entry.separator) menu.addSeparator();
		menu.addItem((item) => item.setTitle(entry.title).setIcon(entry.icon).onClick(async () => {
			switch (entry.action) {
				case 'copy-all':
					await host.copyPrompt(prompts.map((p) => p.text).join('\n\n---\n\n'), t(`已复制 ${prompts.length} 条指令`, `Copied ${prompts.length} prompt(s)`));
					break;
				case 'copy-id': await host.copyPrompt(session.sessionId, t('已复制会话 ID', 'Copied the session ID')); break;
				case 'open-mirror': await host.openMirrorFor(session.platform, session.sessionId); break;
				case 'reveal-source': host.revealSourceFile(session.sourceFile); break;
			}
		}));
	}
	menu.showAtMouseEvent(event);
	return menu;
}
