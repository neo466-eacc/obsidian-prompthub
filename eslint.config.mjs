import obsidianmd from 'eslint-plugin-obsidianmd';
import { fileURLToPath } from 'node:url';

export default [
	// Generated bundles and developer tooling are not plugin runtime source.
	{ ignores: ['node_modules/**', 'test/**', 'scripts/**', 'release/**', 'dist/**', 'reference/**',
		'main.js', 'parse-worker.js', 'esbuild.config.mjs', 'eslint.config.mjs'] },
	...obsidianmd.configs.recommended,
	{ files: ['src/**/*.ts'], languageOptions: { parserOptions: {
		project: './tsconfig.json', tsconfigRootDir: fileURLToPath(new URL('.', import.meta.url)),
	} } },
	{ files: ['manifest.json'], rules: { 'obsidianmd/validate-manifest': ['warn', { checkId: true }] } },
];
