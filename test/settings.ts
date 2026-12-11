/** Both host rendering APIs use the same settings and the same side effects. */
import assert from 'node:assert/strict';
import { PromptHubSettingTab } from '../src/settings';
import { DEFAULT_SETTINGS } from '../src/types';
import { Setting, setApiVersion } from './obsidian-mock';

async function exercise(version: string) {
	setApiVersion(version); Setting.rows = [];
	const calls: string[] = [];
	const plugin = { settings: { ...DEFAULT_SETTINGS },
		saveSettings: async () => { calls.push('save'); }, refreshWatcher: () => calls.push('watch'),
		refreshRail: () => calls.push('rail'), refreshViews: () => calls.push('views'), refreshPool: () => calls.push('pool'),
		setRedaction: async (value: boolean) => { calls.push('redact'); plugin.settings.redactSecrets = value; },
		sync: async () => { calls.push('sync'); }, rebuild: async () => { calls.push('rebuild'); } };
	const tab = new PromptHubSettingTab({} as any, plugin as any);
	(tab as any).containerEl = { empty() {} };
	if (version === '1.7.2') tab.display();
	else {
		for (const group of tab.getSettingDefinitions() as any[]) {
			for (const row of group.items) {
				assert.ok(row.name); const setting = new Setting({}).setName(row.name);
				if (row.desc) setting.setDesc(row.desc); row.render(setting);
			}
		}
	}
	const controls = Setting.rows.filter((row) => row.controls.length);
	const snapshot = controls.map((row) => [row.name, row.desc, row.controls.map((c) => [c.kind, c.component.value])]);
	const control = (name: string) => controls.find((row) => row.name === name)!.controls[0].component;
	assert.equal(controls.length, 27);
	assert.match(controls.find((row) => row.name === 'opencode 数据目录')!.desc, /无需等待 checkpoint/);
	assert.match(controls.find((row) => row.name === '单文件上限 (MB)')!.desc, /按页只读/);
	assert.match(controls.find((row) => row.name === '脱敏')!.desc, /源路径与会话 ID 保留原值/);
	await control('Codex').change(false); await control('Codex 数据目录').change(' /custom/codex ');
	await control('脱敏').change(false); await control('使用多线程解析').change(false);
	await control('大纲位置').change('left'); await control('刻度数量上限').change('23');
	await control('刻度数量上限').change('0'); await control('供应商显示名').change('custom=Example');
	await control('单文件上限 (MB)').change('128'); await control('立即同步').click(); await control('重建索引').click();
	assert.equal(plugin.settings.codexRoot, '/custom/codex'); assert.equal(plugin.settings.outlineTickLimit, 23);
	assert.equal(plugin.settings.maxFileMb, 128); assert.ok(calls.includes('redact') && calls.includes('pool'));
	return { snapshot, settings: plugin.settings, calls };
}
async function main() {
	assert.deepEqual(await exercise('1.7.2'), await exercise('1.16.0'));
	console.log('PASS legacy and declarative settings expose all controls with identical persistence and side effects');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
