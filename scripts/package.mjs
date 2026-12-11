/**
 * Assembles a drop-in Obsidian plugin folder.
 *
 * Output:
 *   release/prompthub/            -> copy this into <vault>/.obsidian/plugins/
 *   release/prompthub-<version>.zip
 *
 * Obsidian only loads three files: main.js, manifest.json, styles.css.
 * parse-worker.js is an optional sidecar; community installs use the embedded worker.
 */
import { execFileSync, execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const releaseDir = path.join(root, 'release');
const pkgDir = path.join(releaseDir, 'prompthub');

const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = manifest.version;

if (!manifest.id) {
	console.error('manifest.json 缺少 id');
	process.exit(1);
}

console.log(`构建 PromptHub v${version} …`);
execSync('npm run build', { cwd: root, stdio: 'inherit' });

if (existsSync(releaseDir)) rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });

// parse-worker.js is not loaded by Obsidian, but ParsePool spawns it.
const files = ['main.js', 'parse-worker.js', 'manifest.json', 'styles.css', 'LICENSE', 'THIRD_PARTY_LICENSES.md'];
for (const file of files) {
	const from = path.join(root, file === 'parse-worker.js' ? 'dist' : '', file);
	if (!existsSync(from)) {
		console.error(`缺少构建产物：${file}`);
		process.exit(1);
	}
	copyFileSync(from, path.join(pkgDir, file));
}

const zipName = `prompthub-${version}.zip`;
const zipPath = path.join(releaseDir, zipName);
execFileSync('zip', ['-qr', zipName, 'prompthub'], { cwd: releaseDir, stdio: 'inherit' });
execSync('npm run test:package', { cwd: root, stdio: 'inherit' });

console.log('\n产物：');
for (const file of files) {
	const size = statSync(path.join(pkgDir, file)).size;
	console.log(`  release/prompthub/${file.padEnd(14)} ${(size / 1024).toFixed(1)} KB`);
}
console.log(`  release/${zipName}  ${(statSync(zipPath).size / 1024).toFixed(1)} KB`);
console.log(`\n安装：把 release/prompthub 整个文件夹复制到 <仓库>/.obsidian/plugins/ 下，`);
console.log('重启 Obsidian 后在「设置 → 第三方插件」中启用 PromptHub。');
