import { App, PluginSettingTab, Setting, requireApiVersion, type SettingDefinitionItem } from 'obsidian';

import type PromptHubPlugin from './main';

export class PromptHubSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: PromptHubPlugin) {
		super(app, plugin);
	}
	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.sections().map((section) => ({ type: 'group', heading: section.heading,
			items: section.rows.map((row) => ({ name: row.name, desc: row.desc, render: (setting: Setting) => row.render(setting) })) }));
	}

	display(): void {
		this.containerEl.empty();
		for (const section of this.sections()) {
			new Setting(this.containerEl).setName(section.heading).setHeading();
			for (const row of section.rows) {
				const setting = new Setting(this.containerEl).setName(row.name);
				if (row.desc) setting.setDesc(row.desc);
				row.render(setting);
			}
		}
	}

	private sections(): Array<{ heading: string; rows: Array<{ name: string; desc?: string; render: (setting: Setting) => void }> }> {
		return [
			{ heading: '指令收集', rows: [
				{ name: '采集范围', desc: '从本机 AI 编码工具读取你发出的指令，按平台 / 项目 / 会话整理。仅收录用户提问；读取会话元数据用于归组，数据库来源还需遍历其他记录。', render: () => {} }
			] },
			{ heading: '数据源', rows: [
				{ name: 'Codex', desc: '读取 ~/.codex/sessions 下的 rollout 文件（含 .jsonl.zst 压缩归档）', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableCodex).onChange(async (value) => {
					this.plugin.settings.enableCodex = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'Codex 数据目录', desc: '留空使用默认 ~/.codex', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.codex')
					.setValue(this.plugin.settings.codexRoot)
					.onChange(async (value) => {
						this.plugin.settings.codexRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } },
				{ name: 'Claude Code', desc: '读取 ~/.claude/projects 下的会话 JSONL', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableClaudeCode).onChange(async (value) => {
					this.plugin.settings.enableClaudeCode = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'Claude Code 数据目录', desc: '留空使用默认 ~/.claude', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.claude')
					.setValue(this.plugin.settings.claudeRoot)
					.onChange(async (value) => {
						this.plugin.settings.claudeRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } },
				{ name: 'Antigravity', desc: '读取 ~/.gemini/antigravity/brain 下的会话 transcript（只取用户输入，跳过模型回复与工具调用）', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableAntigravity).onChange(async (value) => {
					this.plugin.settings.enableAntigravity = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'Antigravity 数据目录', desc: '留空使用默认 ~/.gemini/antigravity。项目路径从该目录下的 conversation_summaries.db 读取。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.gemini/antigravity')
					.setValue(this.plugin.settings.antigravityRoot)
					.onChange(async (value) => {
						this.plugin.settings.antigravityRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } },
				{ name: 'Cursor', desc: '读取 ~/.cursor/projects 下的 agent-transcripts（只取用户提问，跳过助手回复与工具调用）', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableCursor).onChange(async (value) => {
					this.plugin.settings.enableCursor = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'Cursor 数据目录', desc: '留空使用默认 ~/.cursor。这个来源的会话记录多数没有时间戳，时间以文件修改时间为准；' +
					'项目名由目录名还原，项目已被删除时只还原名称。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.cursor')
					.setValue(this.plugin.settings.cursorRoot)
					.onChange(async (value) => {
						this.plugin.settings.cursorRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } },
				{ name: 'WorkBuddy', desc: '读取 ~/.workbuddy-ai/projects 下的会话记录（旧版 ~/.workbuddy 会一并读取）', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableWorkbuddy).onChange(async (value) => {
					this.plugin.settings.enableWorkbuddy = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'WorkBuddy 数据目录', desc: '留空使用默认 ~/.workbuddy-ai。应用从 WorkBuddy 改名为 WorkBuddy AI 时数据目录也跟着改了，' +
					'两个目录格式相同，所以会同时读取（结尾的 -ai 会自动配对）。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.workbuddy-ai')
					.setValue(this.plugin.settings.workbuddyRoot)
					.onChange(async (value) => {
						this.plugin.settings.workbuddyRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } },
				{ name: 'opencode', desc: '读取 ~/.local/share/opencode/opencode.db 里的会话（SQLite，只读）', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.enableOpencode).onChange(async (value) => {
					this.plugin.settings.enableOpencode = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: 'opencode 数据目录', desc: '留空使用默认 ~/.local/share/opencode。所有会话存在同一个 SQLite 文件里；' +
					'会读取已提交的 WAL 写入，无需等待 checkpoint；读取中持续变化或失败时保留资产并等待重试。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('~/.local/share/opencode')
					.setValue(this.plugin.settings.opencodeRoot)
					.onChange(async (value) => {
						this.plugin.settings.opencodeRoot = value.trim();
						await this.plugin.saveSettings();
						this.plugin.refreshWatcher();
					})); } }
			] },
			{ heading: 'Markdown 镜像（双写）', rows: [
				{ name: '写入 Markdown 笔记', desc: '每个会话生成一篇笔记，便于检索、链接与 Bases 视图。JSON 索引始终写入，不受此开关影响。', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.writeMarkdown).onChange(async (value) => {
					this.plugin.settings.writeMarkdown = value;
					await this.plugin.saveSettings();
				})); } },
				{ name: '输出目录', desc: '仓库内的目标文件夹', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('PromptHub')
					.setValue(this.plugin.settings.outputFolder)
					.onChange(async (value) => {
						this.plugin.settings.outputFolder = value.trim();
						await this.plugin.saveSettings();
					})); } }
			] },
			{ heading: '同步', rows: [
				{ name: '启动时自动同步', desc: 'Obsidian 打开后延迟数秒执行一次增量同步', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
					this.plugin.settings.syncOnStartup = value;
					await this.plugin.saveSettings();
				})); } },
				{ name: '实时同步', desc: '监听数据目录，在 Codex 或 Claude Code 里发出指令后约 2 秒自动刷新。空闲时不产生开销。', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.liveSync).onChange(async (value) => {
					this.plugin.settings.liveSync = value;
					await this.plugin.saveSettings();
					this.plugin.refreshWatcher();
				})); } },
				{ name: '立即同步', desc: '只重新解析体积或修改时间发生变化的源文件', render: (setting) => { setting.addButton((button) =>
				button.setButtonText('同步').setCta().onClick(async () => {
					await this.plugin.sync({ silent: false });
				})); } },
				{ name: '重建索引', desc: '保留已收集的会话、指令与笔记映射，只清除增量游标并完整重扫源文件', render: (setting) => { setting.addButton((button) => {
				if (requireApiVersion('1.13.0')) button.setDestructive();
				else button.buttonEl.addClass('mod-warning');
				button.setButtonText('重建').onClick(async () => {
					await this.plugin.rebuild();
				});
			}); } }
			] },
			{ heading: '笔记大纲', rows: [
				{ name: '在编辑区内显示大纲', desc: '在当前笔记的编辑区边缘显示一列刻度，每个标题对应一条；鼠标靠近展开为可滚动列表，点击跳转到对应位置。' +
					'也可用命令「打开 / 关闭笔记大纲」唤出。', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.hoverRail).onChange(async (value) => {
					this.plugin.settings.hoverRail = value;
					await this.plugin.saveSettings();
					this.plugin.refreshRail();
				})); } },
				{ name: '大纲位置', desc: '贴当前笔记编辑区的哪一侧。', render: (setting) => { setting.addDropdown((dropdown) =>
				dropdown
					.addOption('right', '右侧')
					.addOption('left', '左侧')
					.setValue(this.plugin.settings.hoverRailSide)
					.onChange(async (value) => {
						this.plugin.settings.hoverRailSide = value === 'left' ? 'left' : 'right';
						await this.plugin.saveSettings();
						this.plugin.refreshRail();
					})); } },
				{ name: '刻度数量上限', desc: '折叠状态下最多画多少条指示线。超过这个数量时按整篇均匀取样，而不是只取前几条。' +
					'展开列表的高度也按这个数量封顶，超出的部分滚动查看。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('15')
					.setValue(String(this.plugin.settings.outlineTickLimit))
					.onChange(async (value) => {
						const parsed = Number.parseInt(value, 10);
						if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 100) {
							this.plugin.settings.outlineTickLimit = parsed;
							await this.plugin.saveSettings();
							this.plugin.refreshRail();
						}
					})); } },
				{ name: '最近指令条数上限', desc: '侧边栏「最近」视图里最多列出多少条，超出部分用搜索查找。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('200')
					.setValue(String(this.plugin.settings.hoverRailLimit))
					.onChange(async (value) => {
						const parsed = Number.parseInt(value, 10);
						if (Number.isFinite(parsed) && parsed >= 20) {
							this.plugin.settings.hoverRailLimit = parsed;
							await this.plugin.saveSettings();
							this.plugin.refreshViews();
						}
					})); } }
			] },
			{ heading: '供应商', rows: [
				{ name: '供应商显示名', desc: '每行一条，格式 key=显示名。Codex 记录的原始值是 config.toml 里的 provider key，' +
					'多个中转站可能共用 custom，无法自动还原具体是哪一家，因此这里只能手动命名。' +
					'例如：custom=Example Gateway，example_ai=Example AI', render: (setting) => { setting.addTextArea((area) =>
				area
					.setPlaceholder('custom=Example Gateway\nexample_ai=Example AI')
					.setValue(this.plugin.settings.providerAliases)
					.onChange(async (value) => {
						this.plugin.settings.providerAliases = value;
						await this.plugin.saveSettings();
						// Aliases only affect rendering, so a re-render is enough -
						// no re-sync, and no notes rewritten (frontmatter keeps the
						// raw key on purpose).
						this.plugin.refreshViews();
					})); } }
			] },
			{ heading: '隐私与高级', rows: [
				{ name: '脱敏', desc: '屏蔽指令和展示标签中的常见凭据，包含已生成笔记和索引备份；索引中的源路径与会话 ID 保留原值用于定位，关闭后不会还原已脱敏内容', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.redactSecrets).onChange(async (value) => {
					await this.plugin.setRedaction(value);
				})); } },
				{ name: '短指令阈值', desc: '短于该字符数的指令会被保留但标记为短指令，便于在列表中弱化显示', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('4')
					.setValue(String(this.plugin.settings.minPromptChars))
					.onChange(async (value) => {
						const parsed = Number.parseInt(value, 10);
						if (Number.isFinite(parsed) && parsed >= 0) {
							this.plugin.settings.minPromptChars = parsed;
							await this.plugin.saveSettings();
						}
					})); } },
				{ name: '使用多线程解析', desc: '把源文件的解压与解析放到后台线程池。冷启动时这是十秒和四秒的区别；' +
					'关闭后解析会在主线程进行，同步期间界面会卡住。', render: (setting) => { setting.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.parseWorkers).onChange(async (value) => {
					this.plugin.settings.parseWorkers = value;
					await this.plugin.saveSettings();
					this.plugin.refreshPool();
				})); } },
				{ name: '单文件上限 (MB)', desc: '超过该体积的源文件会被跳过。JSONL 逐行读取；SQLite 按页只读，页缓存上限 8 MiB、单条记录上限 16 MiB。索引仍随收录内容增长。', render: (setting) => { setting.addText((text) =>
				text
					.setPlaceholder('1024')
					.setValue(String(this.plugin.settings.maxFileMb))
					.onChange(async (value) => {
						const parsed = Number.parseInt(value, 10);
						if (Number.isFinite(parsed) && parsed > 0) {
							this.plugin.settings.maxFileMb = parsed;
							await this.plugin.saveSettings();
						}
					})); } }
			] }
		];
	}
}
